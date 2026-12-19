import { ViceKitError, ERROR_CODES, assert, toErrorPayload } from '../errors.js';
import { deepClone, nowIso, shortId } from '../util.js';
import { PATCH_STATES } from '../hotpatch/manager.js';

export const TASK_STATUS = Object.freeze({
  BLOCKED: 'BLOCKED',
  READY: 'READY',
  RUNNING: 'RUNNING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
});

const TERMINAL = new Set([TASK_STATUS.SUCCEEDED, TASK_STATUS.FAILED, TASK_STATUS.CANCELLED, TASK_STATUS.TIMED_OUT]);

function toMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Central Orchestrator for the "single game process + single Runtime Agent +
 * many AI workers" model.
 *
 * Guarantees:
 *  - dependency-ordered tasks (SA-1 -> SA-2 -> SA-3 -> SA-4)
 *  - shared read locks, exclusive write locks and a globally serialised window
 *  - leases with heartbeats and expiry-driven rollback
 *  - deadlock detection (wait-for graph) with low-priority victim termination
 *  - patch approval, checkpoint commit, audit trail and event stream
 */
export class Orchestrator {
  constructor({
    kernel = null,
    commandBus = null,
    hotpatchManager = null,
    artifactStore = null,
    eventBus = null,
    audit = null,
    clock = () => new Date(),
    defaultLeaseTtlMs = 30000,
    defaultWriteWindowMs = 5000,
    defaultLockTimeoutMs = 2000,
  } = {}) {
    this.kernel = kernel;
    this.commandBus = commandBus;
    this.hotpatchManager = hotpatchManager;
    this.artifactStore = artifactStore;
    this.eventBus = eventBus;
    this.audit = audit;
    this.clock = clock;
    this.defaultLeaseTtlMs = defaultLeaseTtlMs;
    this.defaultWriteWindowMs = defaultWriteWindowMs;
    this.defaultLockTimeoutMs = defaultLockTimeoutMs;

    this.tasks = new Map();
    this.leases = new Map(); // lease_id -> lease
    this.readLocks = new Map(); // resource -> Set(task_id)
    this.writeLocks = new Map(); // resource -> task_id
    this.pendingWindows = []; // FIFO by priority
    this.activeWindow = null;
    this.checkpoints = new Map(); // task_id -> checkpoint
    this.auditSink = audit;
    this.counters = { submitted: 0, succeeded: 0, failed: 0, cancelled: 0, timedOut: 0, deadlocks: 0, windowsGranted: 0, leasesExpired: 0 };

    if (this.commandBus) this.commandBus.setWriteWindowValidator((req) => this._validateWriteWindow(req));
    if (this.hotpatchManager) {
      // Hotpatches go through the same window validator as ordinary writes, even when
      // HotpatchManager.apply() is called directly instead of via RuntimeAgent.
      this.hotpatchManager.windowValidator = (record, opts = {}) => this._validateHotpatchWindow(record, opts);
    }
    if (this.eventBus) {
      this.eventBus.subscribe('resource.updated', (evt) => this._onResourceUpdated(evt));
    }
  }

  now() {
    return this.clock().getTime();
  }

  _audit(entry) {
    if (!this.auditSink) return;
    try {
      this.auditSink.append(entry);
    } catch {
      // audit must never break orchestration
    }
  }

  _publish(topic, payload = {}, { resource = 'orchestrator', version = 0, trace_id = null } = {}) {
    if (!this.eventBus) return;
    this.eventBus.publish(topic, { resource, version, payload, trace_id });
  }

  // --------------------------------------------------------------- task DAG
  submit_task(declaration = {}) {
    assert(declaration && typeof declaration === 'object', ERROR_CODES.ARG, 'task declaration must be an object');
    const task_id = declaration.task_id ?? shortId('task');
    if (this.tasks.has(task_id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `task already exists: ${task_id}`);
    const now = this.now();
    const priority = Number.isFinite(declaration.priority) ? declaration.priority : 5;
    const dependencies = Array.isArray(declaration.dependencies) ? [...new Set(declaration.dependencies)] : [];
    if (dependencies.includes(task_id)) throw new ViceKitError(ERROR_CODES.DEPENDENCY, 'task cannot depend on itself');
    const read_resources = Array.isArray(declaration.read_resources) ? [...new Set(declaration.read_resources)] : [];
    const write_resources = Array.isArray(declaration.write_resources) ? [...new Set(declaration.write_resources)] : [];
    const deadlineMs = toMs(declaration.deadline);
    if (declaration.deadline !== undefined && declaration.deadline !== null && deadlineMs === null) {
      throw new ViceKitError(ERROR_CODES.ARG, 'deadline must be an ISO timestamp, epoch ms, or null');
    }
    const task = {
      task_id,
      ai_id: declaration.ai_id ?? 'unassigned',
      role: declaration.role ?? 'observer',
      priority,
      deadline: deadlineMs,
      read_resources,
      write_resources,
      dependencies,
      permissions: Array.isArray(declaration.permissions) ? [...declaration.permissions] : [],
      patch_type: declaration.patch_type ?? 'read_only_analysis',
      expected_artifacts: Array.isArray(declaration.expected_artifacts) ? [...declaration.expected_artifacts] : [],
      success_criteria: deepClone(declaration.success_criteria ?? []),
      failure_criteria: deepClone(declaration.failure_criteria ?? []),
      rollback_strategy: declaration.rollback_strategy ?? 'none',
      snapshot_scope: Array.isArray(declaration.snapshot_scope) ? [...declaration.snapshot_scope] : [],
      allow_state_change: declaration.allow_state_change === true,
      disk_budget: deepClone(declaration.disk_budget ?? { max_artifact_bytes: 512 * 1024, max_total_bytes: 2 * 1024 * 1024 }),
      trace_id: declaration.trace_id ?? shortId('trc'),
      status: TASK_STATUS.BLOCKED,
      status_reason: null,
      failure: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
      lease_id: null,
      lease_expires_at: null,
      write_window_id: null,
      read_versions: {},
      context_cursor: null,
      input_artifacts: [],
      consumed_artifacts: [],
      upstream_checkpoint_ids: [],
      checkpoint_id: null,
      verification: null,
      summary: null,
      priority_order: 0,
      _locksHeld: false,
    };
    this.tasks.set(task_id, task);
    this.counters.submitted += 1;
    this._recomputeTask(task);
    this._audit({
      who: task.ai_id,
      role: task.role,
      ai_id: task.ai_id,
      task_id,
      resource: 'orchestrator',
      action: 'task.submit',
      permission: 'orchestrator.submit',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { status: task.status, dependencies, patch_type: task.patch_type, allow_state_change: task.allow_state_change },
    });
    this._publish('task.submitted', { task_id, status: task.status, status_reason: task.status_reason, dependencies }, { trace_id: task.trace_id });
    return this._taskView(task);
  }

  getTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `task not found: ${taskId}`);
    return task;
  }

  _artifactOk(artifactId) {
    if (!this.artifactStore) return true;
    try {
      const v = this.artifactStore.verifyArtifact(artifactId);
      return v.valid === true;
    } catch {
      return false;
    }
  }

  _resourceKit(resource) {
    return String(resource).split(':')[0];
  }

  /** Recompute BLOCKED readiness, validating upstream checkpoints, artifacts and versions. */
  _recomputeTask(task) {
    if (TERMINAL.has(task.status) || task.status === TASK_STATUS.RUNNING) return false;
    const previous = task.status;
    const reasons = [];
    if (task.dependencies.length === 0) {
      if (task.status === TASK_STATUS.BLOCKED) {
        task.status = TASK_STATUS.READY;
        task.status_reason = null;
      }
    } else {
      let allSucceeded = true;
      let failedDep = null;
      for (const depId of task.dependencies) {
        const dep = this.tasks.get(depId);
        if (!dep) {
          allSucceeded = false;
          reasons.push(`missing_dependency:${depId}`);
          continue;
        }
        if (dep.status !== TASK_STATUS.SUCCEEDED) {
          allSucceeded = false;
          if (TERMINAL.has(dep.status)) failedDep = depId;
          reasons.push(`${dep.status === TASK_STATUS.FAILED ? 'dependency_failed' : dep.status === TASK_STATUS.CANCELLED ? 'dependency_cancelled' : dep.status === TASK_STATUS.TIMED_OUT ? 'dependency_timed_out' : 'waiting_dependency'}:${depId}`);
          continue;
        }
        const cp = this.checkpoints.get(depId);
        if (!cp) {
          allSucceeded = false;
          reasons.push(`missing_checkpoint:${depId}`);
          continue;
        }
        for (const aid of cp.artifact_ids) {
          if (!this._artifactOk(aid)) {
            allSucceeded = false;
            reasons.push(`artifact_unavailable:${aid}`);
          }
        }
        // Version consistency: if this task reads a resource that the upstream checkpoint
        // captured, that resource must not have drifted since the checkpoint.
        for (const res of task.read_resources) {
          const kit = this._resourceKit(res);
          if (cp.resource_versions && Object.prototype.hasOwnProperty.call(cp.resource_versions, kit)) {
            const current = this.kernel ? this.kernel.getVersion(kit) : cp.resource_versions[kit];
            if (current !== cp.resource_versions[kit]) {
              allSucceeded = false;
              reasons.push(`upstream_version_drift:${kit}:${cp.resource_versions[kit]}->${current}`);
            }
          }
        }
      }
      if (allSucceeded) {
        task.status = TASK_STATUS.READY;
        task.status_reason = null;
      } else {
        task.status = TASK_STATUS.BLOCKED;
        task.status_reason = failedDep ? reasons.find((r) => r.includes(failedDep)) ?? reasons[0] : reasons[0] ?? 'blocked';
        task.blocked_reasons = reasons;
      }
    }
    if (task.status !== previous) {
      task.updated_at = this.now();
      this._publish('task.status', { task_id: task.task_id, from: previous, to: task.status, reason: task.status_reason }, { trace_id: task.trace_id });
    }
    return task.status === TASK_STATUS.READY;
  }

  _recomputeAll() {
    for (const task of this.tasks.values()) this._recomputeTask(task);
  }

  _taskView(task) {
    const { _locksHeld, priority_order, ...rest } = task;
    return deepClone({ ...rest, checkpoint: this.checkpoints.get(task.task_id) ?? null });
  }

  // ------------------------------------------------------------- leases/locks
  _leaseValid(lease, now = this.now()) {
    return lease && lease.released_at === null && lease.expires_at > now;
  }

  acquire_lease(ai_id, task_id, { ttl_ms = this.defaultLeaseTtlMs } = {}) {
    const task = this.getTask(task_id);
    if (TERMINAL.has(task.status)) throw new ViceKitError(ERROR_CODES.TASK_STATE, `cannot lease terminal task ${task_id} (${task.status})`);
    if (task.status !== TASK_STATUS.READY && task.status !== TASK_STATUS.RUNNING) {
      throw new ViceKitError(ERROR_CODES.TASK_BLOCKED, `task ${task_id} is ${task.status}: ${task.status_reason}`);
    }
    this._sweepLeases();
    if (task.lease_id) {
      const existing = this.leases.get(task.lease_id);
      if (this._leaseValid(existing)) {
        if (existing.ai_id !== ai_id) throw new ViceKitError(ERROR_CODES.CONFLICT, `task ${task_id} lease held by ${existing.ai_id}`);
        return this._leaseView(existing);
      }
    }
    const now = this.now();
    const ttl = Math.max(1, Number(ttl_ms) || this.defaultLeaseTtlMs);
    const lease = {
      lease_id: shortId('lease'),
      ai_id,
      task_id,
      acquired_at: now,
      expires_at: now + ttl,
      ttl_ms: ttl,
      released_at: null,
      last_heartbeat_at: now,
      heartbeats: 1,
    };
    this.leases.set(lease.lease_id, lease);
    task.lease_id = lease.lease_id;
    task.lease_expires_at = lease.expires_at;
    return this._leaseView(lease);
  }

  _leaseView(lease) {
    return { ...lease };
  }

  heartbeat(lease_id, { ai_id = null, ttl_ms = null } = {}) {
    const lease = this.leases.get(lease_id);
    if (!lease) throw new ViceKitError(ERROR_CODES.LEASE_INVALID, `lease not found: ${lease_id}`);
    if (lease.released_at !== null) throw new ViceKitError(ERROR_CODES.LEASE_EXPIRED, `lease already released: ${lease_id}`);
    const now = this.now();
    if (lease.expires_at <= now) {
      this._sweepLeases(now);
      throw new ViceKitError(ERROR_CODES.LEASE_EXPIRED, `lease expired: ${lease_id}`);
    }
    if (ai_id !== null && lease.ai_id !== ai_id) throw new ViceKitError(ERROR_CODES.LEASE_INVALID, `lease ${lease_id} belongs to ${lease.ai_id}`);
    const ttl = ttl_ms === null ? lease.ttl_ms : Math.max(1, Number(ttl_ms));
    lease.ttl_ms = ttl;
    lease.expires_at = now + ttl;
    lease.last_heartbeat_at = now;
    lease.heartbeats += 1;
    this._audit({
      who: lease.ai_id,
      ai_id: lease.ai_id,
      task_id: lease.task_id,
      resource: 'orchestrator',
      action: 'lease.heartbeat',
      permission: 'orchestrator.lease',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      details: { lease_id, expires_at: lease.expires_at },
    });
    return this._leaseView(lease);
  }

  release_lease(lease_id, { reason = 'released' } = {}) {
    const lease = this.leases.get(lease_id);
    if (!lease) throw new ViceKitError(ERROR_CODES.LEASE_INVALID, `lease not found: ${lease_id}`);
    if (lease.released_at !== null) return { ...lease, already_released: true };
    const task = this.tasks.get(lease.task_id);
    if (task && task.status === TASK_STATUS.RUNNING && task.lease_id === lease_id) {
      // Releasing the lease of a running task is an abort: reclaim locks and roll back.
      this._abortTask(task, { status: TASK_STATUS.FAILED, code: ERROR_CODES.LEASE_EXPIRED, reason: `lease_released:${reason}`, rollbackPatches: true });
    }
    lease.released_at = this.now();
    this.leases.delete(lease_id);
    return { ...lease };
  }

  _sweepLeases(now = this.now()) {
    const expired = [];
    for (const lease of [...this.leases.values()]) {
      if (lease.released_at === null && lease.expires_at <= now) {
        const task = this.tasks.get(lease.task_id);
        this.leases.delete(lease.lease_id);
        lease.released_at = now;
        this.counters.leasesExpired += 1;
        expired.push(lease.lease_id);
        this._audit({
          who: lease.ai_id,
          ai_id: lease.ai_id,
          task_id: lease.task_id,
          resource: 'orchestrator',
          action: 'lease.expired',
          permission: 'orchestrator.lease',
          result: 'expired',
          rollback_point: task?.write_window_id ?? null,
          disk_bytes: 0,
          details: { lease_id: lease.lease_id },
        });
        this._publish('lease.expired', { lease_id: lease.lease_id, task_id: lease.task_id, ai_id: lease.ai_id }, { trace_id: task?.trace_id ?? null });
        if (task && task.status === TASK_STATUS.RUNNING && task.lease_id === lease.lease_id) {
          this._abortTask(task, { status: TASK_STATUS.TIMED_OUT, code: ERROR_CODES.LEASE_EXPIRED, reason: 'lease_expired', rollbackPatches: true });
        }
      }
    }
    return expired;
  }

  _canReadLock(taskId, resources) {
    for (const res of resources) {
      const writer = this.writeLocks.get(res);
      if (writer && writer !== taskId) return false;
    }
    return true;
  }

  _acquireReadLocks(task, resources) {
    if (!this._canReadLock(task.task_id, resources)) {
      throw new ViceKitError(ERROR_CODES.LOCK_TIMEOUT, `read lock unavailable for task ${task.task_id}`, { resources });
    }
    for (const res of resources) {
      if (!this.readLocks.has(res)) this.readLocks.set(res, new Set());
      this.readLocks.get(res).add(task.task_id);
    }
    task._locksHeld = true;
  }

  _releaseTaskLocks(taskId) {
    for (const [res, holders] of [...this.readLocks.entries()]) {
      holders.delete(taskId);
      if (holders.size === 0) this.readLocks.delete(res);
    }
    for (const [res, holder] of [...this.writeLocks.entries()]) {
      if (holder === taskId) this.writeLocks.delete(res);
    }
  }

  _canWriteLocks(taskId, resources) {
    for (const res of resources) {
      const writer = this.writeLocks.get(res);
      if (writer && writer !== taskId) return false;
      const readers = this.readLocks.get(res);
      if (readers) {
        for (const holder of readers) {
          if (holder !== taskId) return false;
        }
      }
    }
    return true;
  }

  _acquireWriteLocks(taskId, resources) {
    for (const res of resources) this.writeLocks.set(res, taskId);
  }

  // -------------------------------------------------------------- task start
  async start_task(task_id, { ai_id = null, lease_ttl_ms = this.defaultLeaseTtlMs, lease_id = null } = {}) {
    this._sweep(undefined, { pump: false });
    const task = this.getTask(task_id);
    if (task.status === TASK_STATUS.BLOCKED) {
      this._recomputeTask(task);
      if (task.status === TASK_STATUS.BLOCKED) {
        throw new ViceKitError(ERROR_CODES.TASK_BLOCKED, `task ${task_id} is BLOCKED: ${task.status_reason}`, { status_reason: task.status_reason, reasons: task.blocked_reasons ?? [] });
      }
    }
    if (task.status !== TASK_STATUS.READY) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is ${task.status}, expected READY`);

    if (ai_id !== null && task.ai_id !== 'unassigned' && task.ai_id !== ai_id) {
      throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is assigned to ${task.ai_id}, not ${ai_id}`);
    }
    const effectiveAi = ai_id ?? task.ai_id;

    // Validate upstream checkpoints/artifacts and version consistency one more time.
    this._recomputeTask(task);
    if (task.status !== TASK_STATUS.READY) throw new ViceKitError(ERROR_CODES.TASK_BLOCKED, `task ${task_id} is no longer READY: ${task.status_reason}`, { status_reason: task.status_reason });

    if (!this._canReadLock(task_id, task.read_resources)) {
      throw new ViceKitError(ERROR_CODES.LOCK_TIMEOUT, `read resources are write-locked by another task`, { resources: task.read_resources });
    }

    let lease;
    if (lease_id) {
      lease = this.leases.get(lease_id);
      if (!this._leaseValid(lease) || lease.task_id !== task_id || lease.ai_id !== effectiveAi) {
        throw new ViceKitError(ERROR_CODES.LEASE_INVALID, `lease ${lease_id} is not valid for task ${task_id}`);
      }
    } else {
      lease = this.acquire_lease(effectiveAi, task_id, { ttl_ms: lease_ttl_ms });
    }

    // Bind upstream artifacts from dependency checkpoints.
    const inputArtifacts = [];
    const upstreamCheckpoints = [];
    for (const depId of task.dependencies) {
      const cp = this.checkpoints.get(depId);
      if (!cp) throw new ViceKitError(ERROR_CODES.DEPENDENCY, `dependency ${depId} has no committed checkpoint`);
      upstreamCheckpoints.push(cp.checkpoint_id);
      for (const aid of cp.artifact_ids) {
        const art = this.artifactStore ? this.artifactStore.getArtifact(aid) : { artifact_id: aid, type: 'unknown', hash: null };
        inputArtifacts.push({ artifact_id: aid, from_task: depId, type: art.type, hash: art.hash });
      }
    }

    task.ai_id = effectiveAi;
    task.status = TASK_STATUS.RUNNING;
    task.status_reason = null;
    task.started_at = this.now();
    task.updated_at = task.started_at;
    task.lease_id = lease.lease_id;
    task.lease_expires_at = lease.expires_at;
    task.context_cursor = this.eventBus ? this.eventBus.getCursor() : 0;
    task.input_artifacts = inputArtifacts;
    task.upstream_checkpoint_ids = upstreamCheckpoints;
    task.read_versions = Object.fromEntries(
      task.read_resources.map((r) => {
        const kit = this._resourceKit(r);
        return [r, this.kernel && this.kernel.hasResource(kit) ? this.kernel.getVersion(kit) : null];
      }),
    );
    task._locksHeld = true;
    this._acquireReadLocks(task, task.read_resources);
    task.priority_order = ++this.counters.submitted;

    this._audit({
      who: effectiveAi,
      ai_id: effectiveAi,
      role: task.role,
      task_id,
      resource: 'orchestrator',
      action: 'task.start',
      permission: 'orchestrator.start',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { lease_id: lease.lease_id, input_artifacts: inputArtifacts.map((a) => a.artifact_id), context_cursor: task.context_cursor },
    });
    this._publish('task.started', { task_id, ai_id: effectiveAi, lease_id: lease.lease_id, input_artifacts: inputArtifacts.map((a) => a.artifact_id) }, { trace_id: task.trace_id });
    return this._taskView(task);
  }

  // ----------------------------------------------------------- write windows
  async request_write_window(task_id, resources = null, { timeout_ms = this.defaultLockTimeoutMs, lease_id = null, ttl_ms = this.defaultWriteWindowMs } = {}) {
    this._sweep(undefined, { pump: false });
    const task = this.getTask(task_id);
    if (task.status !== TASK_STATUS.RUNNING) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is ${task.status}, expected RUNNING`);
    if (!task.allow_state_change) {
      throw new ViceKitError(ERROR_CODES.APPROVAL_REQUIRED, `task ${task_id} is read-only; approval (allow_state_change) is required for a write window`);
    }
    if (lease_id !== null && lease_id !== task.lease_id) throw new ViceKitError(ERROR_CODES.LEASE_INVALID, `lease ${lease_id} is not the task lease`);
    if (task.lease_id) {
      const lease = this.leases.get(task.lease_id);
      if (!this._leaseValid(lease)) throw new ViceKitError(ERROR_CODES.LEASE_EXPIRED, `task ${task_id} lease has expired`);
    }

    // Patch tasks must have an approved patch before a window can be granted.
    if (task.patch_type !== 'read_only_analysis') {
      const patches = this.hotpatchManager ? this.hotpatchManager.listPatches({ task_id }) : [];
      const approved = patches.some((p) => [PATCH_STATES.APPROVED, PATCH_STATES.SNAPSHOTTED, PATCH_STATES.APPLIED, PATCH_STATES.VERIFYING, PATCH_STATES.SUCCEEDED].includes(p.state));
      if (!approved) {
        throw new ViceKitError(ERROR_CODES.APPROVAL_REQUIRED, `task ${task_id} has patch_type ${task.patch_type} but no APPROVED patch`);
      }
    }

    const res = Array.isArray(resources) && resources.length > 0 ? [...new Set(resources)] : [...task.write_resources];
    if (res.length === 0) throw new ViceKitError(ERROR_CODES.ARG, `task ${task_id} has no write_resources to lock`);
    // A window can never expand the task's declared write scope.
    const undeclared = res.filter((r) => !task.write_resources.includes(r));
    if (undeclared.length > 0) {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `requested write resources are not declared in task.write_resources: ${undeclared.join(', ')}`, {
        undeclared,
        declared: [...task.write_resources],
      });
    }

    this._sweepWindows();
    const request = {
      request_id: shortId('winreq'),
      task_id,
      ai_id: task.ai_id,
      resources: res,
      timeout_ms: Math.max(1, Number(timeout_ms) || this.defaultLockTimeoutMs),
      ttl_ms: Math.max(1, Number(ttl_ms) || this.defaultWriteWindowMs),
      requested_at: this.now(),
      timer: null,
      promise: null,
      resolve: null,
      reject: null,
      settled: false,
    };
    const promise = new Promise((resolve, reject) => {
      request.resolve = resolve;
      request.reject = reject;
    });
    request.promise = promise;
    request.timer = setTimeout(() => {
      if (request.settled) return;
      const idx = this.pendingWindows.indexOf(request);
      if (idx !== -1) this.pendingWindows.splice(idx, 1);
      request.settled = true;
      this._audit({
        who: task.ai_id,
        ai_id: task.ai_id,
        task_id,
        resource: 'orchestrator',
        action: 'write_window.timeout',
        permission: 'write.window',
        result: 'denied',
        rollback_point: null,
        disk_bytes: 0,
        trace_id: task.trace_id,
        details: { resources: res, timeout_ms: request.timeout_ms },
      });
      request.reject(new ViceKitError(ERROR_CODES.LOCK_TIMEOUT, `write window request for task ${task_id} timed out after ${request.timeout_ms}ms`, { resources: res }));
    }, request.timeout_ms);
    if (typeof request.timer.unref === 'function') request.timer.unref();

    this.pendingWindows.push(request);
    this.pendingWindows.sort((a, b) => {
      const ta = this.tasks.get(a.task_id);
      const tb = this.tasks.get(b.task_id);
      return ta.priority - tb.priority || ta.priority_order - tb.priority_order;
    });
    this._pumpWindows();
    if (!this.pendingWindows.includes(request) && !request.settled && this.activeWindow && this.activeWindow.task_id === task_id) {
      return this._windowView(this.activeWindow);
    }
    return promise;
  }

  _windowView(win) {
    if (!win) return null;
    return {
      window_id: win.window_id,
      task_id: win.task_id,
      ai_id: win.ai_id,
      resources: [...win.resources],
      opened_at: win.opened_at,
      expires_at: win.expires_at,
      ttl_ms: win.ttl_ms,
    };
  }

  _pumpWindows() {
    this._sweepWindows();
    if (this.activeWindow) return;
    for (const request of [...this.pendingWindows]) {
      if (this.activeWindow) return;
      if (request.settled) {
        this.pendingWindows.splice(this.pendingWindows.indexOf(request), 1);
        continue;
      }
      const task = this.tasks.get(request.task_id);
      if (!task || task.status !== TASK_STATUS.RUNNING) {
        this._removePending(request, new ViceKitError(ERROR_CODES.TASK_STATE, `task ${request.task_id} is no longer RUNNING`));
        continue;
      }
      const lease = this.leases.get(task.lease_id);
      if (task.lease_id && !this._leaseValid(lease)) {
        this._removePending(request, new ViceKitError(ERROR_CODES.LEASE_EXPIRED, `task ${request.task_id} lease expired`));
        continue;
      }
      if (!this._canWriteLocks(request.task_id, request.resources)) {
        // Before waiting further, check whether the wait graph contains a cycle.
        const deadlock = this.detect_deadlock();
        if (deadlock) this._resolveDeadlock(deadlock);
        continue;
      }
      // Grant: acquire exclusive locks and activate the single global window.
      this._acquireWriteLocks(request.task_id, request.resources);
      const now = this.now();
      const win = {
        window_id: shortId('win'),
        task_id: request.task_id,
        ai_id: request.ai_id,
        resources: [...request.resources],
        opened_at: now,
        expires_at: now + request.ttl_ms,
        ttl_ms: request.ttl_ms,
        request_id: request.request_id,
      };
      this.activeWindow = win;
      task.write_window_id = win.window_id;
      this.pendingWindows.splice(this.pendingWindows.indexOf(request), 1);
      request.settled = true;
      clearTimeout(request.timer);
      this.counters.windowsGranted += 1;
      this._audit({
        who: request.ai_id,
        ai_id: request.ai_id,
        task_id: request.task_id,
        resource: 'orchestrator',
        action: 'write_window.grant',
        permission: 'write.window',
        result: 'ok',
        rollback_point: null,
        disk_bytes: 0,
        trace_id: task.trace_id,
        details: { window_id: win.window_id, resources: win.resources, expires_at: win.expires_at },
      });
      this._publish('write_window.granted', { window_id: win.window_id, task_id: task.task_id, resources: win.resources, expires_at: win.expires_at }, { trace_id: task.trace_id });
      request.resolve(this._windowView(win));
      return;
    }
  }

  _removePending(request, error) {
    const idx = this.pendingWindows.indexOf(request);
    if (idx !== -1) this.pendingWindows.splice(idx, 1);
    if (!request.settled) {
      request.settled = true;
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  /** Public validator used by RuntimeAgent/HotpatchManager; always sweeps expiry first. */
  validateWriteWindow(req) {
    return this._validateWriteWindow(req);
  }

  _validateHotpatchWindow(record, { windowId = null, taskId = null } = {}) {
    this._sweepWindows();
    const win = this.activeWindow;
    if (!win) return { ok: false, reason: 'no active write window' };
    if (!windowId || windowId !== win.window_id) return { ok: false, reason: 'window_id does not match the active write window' };
    const ownerTask = record?.task_id ?? null;
    if (ownerTask !== null && win.task_id !== ownerTask) return { ok: false, reason: `write window belongs to task ${win.task_id}, patch belongs to task ${ownerTask}` };
    if (taskId !== null && taskId !== undefined && win.task_id !== taskId) return { ok: false, reason: `write window belongs to task ${win.task_id}` };
    const kit = record?.target?.kit;
    if (!kit || !win.resources.includes(kit)) return { ok: false, reason: `resource ${kit} is not covered by window ${win.window_id}`, resources: win.resources };
    return this._validateWriteWindow({ windowId, taskId: win.task_id, aiId: win.ai_id, kit, method: 'hotpatch.apply' });
  }

  _validateWriteWindow({ windowId, taskId, aiId, kit, method, resourceSet = [] }) {
    this._sweepWindows();
    const win = this.activeWindow;
    if (!win) return { ok: false, reason: 'no active write window' };
    if (!windowId || windowId !== win.window_id) return { ok: false, reason: 'window_id does not match the active write window' };
    if (taskId !== win.task_id) return { ok: false, reason: `write window belongs to task ${win.task_id}` };
    if (aiId !== win.ai_id) return { ok: false, reason: `write window belongs to ai ${win.ai_id}` };
    if (!win.resources.includes(kit)) return { ok: false, reason: `resource ${kit} is not covered by window ${win.window_id}`, resources: win.resources };
    const task = this.tasks.get(win.task_id);
    if (!task || task.status !== TASK_STATUS.RUNNING) return { ok: false, reason: 'task is not RUNNING' };
    const lease = this.leases.get(task.lease_id);
    if (task.lease_id && !this._leaseValid(lease)) return { ok: false, reason: 'task lease expired' };
    return { ok: true };
  }

  release_write_window(window_id, { reason = 'released' } = {}) {
    const win = this.activeWindow;
    if (!win || win.window_id !== window_id) return { released: false };
    const task = this.tasks.get(win.task_id);
    // Remove write locks, but keep the task's shared read locks until task end.
    for (const res of win.resources) {
      if (this.writeLocks.get(res) === win.task_id) this.writeLocks.delete(res);
    }
    this.activeWindow = null;
    if (task) task.write_window_id = null;
    this._audit({
      who: win.ai_id,
      ai_id: win.ai_id,
      task_id: win.task_id,
      resource: 'orchestrator',
      action: 'write_window.release',
      permission: 'write.window',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: task?.trace_id ?? null,
      details: { window_id, reason, resources: win.resources },
    });
    this._publish('write_window.released', { window_id, task_id: win.task_id, reason });
    this._pumpWindows();
    return { released: true, window_id };
  }

  _sweepWindows(now = this.now()) {
    if (!this.activeWindow) return;
    const win = this.activeWindow;
    const task = this.tasks.get(win.task_id);
    const lease = task ? this.leases.get(task.lease_id) : null;
    if (now >= win.expires_at || !task || task.status !== TASK_STATUS.RUNNING || (task.lease_id && !this._leaseValid(lease, now))) {
      const reason = now >= win.expires_at ? 'write_window_expired' : 'task_or_lease_invalid';
      for (const res of win.resources) {
        if (this.writeLocks.get(res) === win.task_id) this.writeLocks.delete(res);
      }
      this.activeWindow = null;
      if (task) task.write_window_id = null;
      this._audit({
        who: win.ai_id,
        ai_id: win.ai_id,
        task_id: win.task_id,
        resource: 'orchestrator',
        action: 'write_window.expire',
        permission: 'write.window',
        result: 'expired',
        rollback_point: null,
        disk_bytes: 0,
        trace_id: task?.trace_id ?? null,
        details: { window_id: win.window_id, reason },
      });
      this._publish('write_window.expired', { window_id: win.window_id, task_id: win.task_id, reason });
    }
  }

  // ------------------------------------------------------------ deadlock logic
  get_wait_graph() {
    const edges = new Map(); // task -> Set(task it waits for)
    const addEdge = (from, to) => {
      if (from === to) return;
      if (!edges.has(from)) edges.set(from, new Set());
      edges.get(from).add(to);
    };
    for (const req of this.pendingWindows) {
      if (req.settled) continue;
      for (const res of req.resources) {
        const w = this.writeLocks.get(res);
        if (w && w !== req.task_id) addEdge(req.task_id, w);
        const readers = this.readLocks.get(res);
        if (readers) for (const r of readers) if (r !== req.task_id) addEdge(req.task_id, r);
      }
    }
    for (const [res, holder] of this.writeLocks.entries()) {
      // tasks holding read locks on res wait for the writer
      const readers = this.readLocks.get(res);
      if (readers) for (const r of readers) if (r !== holder) addEdge(r, holder);
    }
    return Object.fromEntries([...edges.entries()].map(([k, v]) => [k, [...v]]));
  }

  /** Returns a cycle as an array of task ids, or null when no cycle exists. */
  detect_deadlock() {
    const graph = this.get_wait_graph();
    const color = new Map(); // 0 unvisited, 1 visiting, 2 done
    const stack = [];
    const dfs = (node) => {
      color.set(node, 1);
      stack.push(node);
      for (const next of graph[node] ?? []) {
        if (!color.has(next)) {
          const found = dfs(next);
          if (found) return found;
        } else if (color.get(next) === 1) {
          const idx = stack.indexOf(next);
          return stack.slice(idx).concat(next);
        }
      }
      stack.pop();
      color.set(node, 2);
      return null;
    };
    for (const node of Object.keys(graph)) {
      if (!color.has(node)) {
        const cycle = dfs(node);
        if (cycle) return cycle;
      }
    }
    return null;
  }

  _resolveDeadlock(cycle) {
    const unique = [...new Set(cycle)];
    // Lowest priority = highest numeric priority; tie-break by newest submission.
    unique.sort((a, b) => {
      const ta = this.tasks.get(a);
      const tb = this.tasks.get(b);
      return tb.priority - ta.priority || (tb.priority_order ?? 0) - (ta.priority_order ?? 0) || String(b).localeCompare(String(a));
    });
    const victimId = unique[0];
    const victim = this.tasks.get(victimId);
    this.counters.deadlocks += 1;
    this._publish('orchestrator.deadlock', { cycle, victim: victimId }, { trace_id: victim?.trace_id ?? null });
    this._audit({
      who: victim?.ai_id ?? 'orchestrator',
      ai_id: victim?.ai_id ?? null,
      task_id: victimId,
      resource: 'orchestrator',
      action: 'deadlock.detected',
      permission: 'orchestrator.arbitrate',
      result: 'victim_selected',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: victim?.trace_id ?? null,
      details: { cycle, victim: victimId },
    });
    if (victim) {
      this._abortTask(victim, {
        status: TASK_STATUS.CANCELLED,
        code: ERROR_CODES.DEADLOCK_VICTIM,
        reason: `deadlock_victim:${cycle.join('->')}`,
        rollbackPatches: true,
        cancelDownstream: false,
      });
    }
    return victimId;
  }

  // --------------------------------------------------- failure/cancel/abort
  async _rollbackPatchesForTask(taskId, reason) {
    if (!this.hotpatchManager) return [];
    const rollbacks = [];
    const patches = this.hotpatchManager.listPatches({ task_id: taskId });
    for (const p of patches.reverse()) {
      if ([PATCH_STATES.APPLIED, PATCH_STATES.VERIFYING, PATCH_STATES.SUCCEEDED, PATCH_STATES.FAILED].includes(p.state) && p.snapshot_id) {
        try {
          await this.hotpatchManager.rollback(p.patch_id, reason, { by: 'orchestrator' });
          rollbacks.push({ patch_id: p.patch_id, ok: true });
        } catch (err) {
          rollbacks.push({ patch_id: p.patch_id, ok: false, error: toErrorPayload(err) });
        }
      }
    }
    return rollbacks;
  }

  _releaseTaskResources(task) {
    for (const req of [...this.pendingWindows]) {
      if (req.task_id === task.task_id) {
        this._removePending(req, new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task.task_id} is no longer RUNNING`));
      }
    }
    if (this.activeWindow && this.activeWindow.task_id === task.task_id) {
      const win = this.activeWindow;
      for (const res of win.resources) if (this.writeLocks.get(res) === task.task_id) this.writeLocks.delete(res);
      this.activeWindow = null;
      task.write_window_id = null;
      this._publish('write_window.closed', { window_id: win.window_id, task_id: task.task_id });
    }
    this._releaseTaskLocks(task.task_id);
    if (task.lease_id) {
      const lease = this.leases.get(task.lease_id);
      if (lease && lease.released_at === null) lease.released_at = this.now();
      this.leases.delete(task.lease_id);
      task.lease_id = null;
    }
    task.write_window_id = null;
  }

  _abortTask(task, { status, code, reason, rollbackPatches = true, cancelDownstream = false }) {
    if (TERMINAL.has(task.status)) return;
    const rollbacks = rollbackPatches ? this._rollbackPatchesForTask(task.task_id, reason) : Promise.resolve([]);
    const patchTasks = [];
    this._releaseTaskResources(task);
    const now = this.now();
    task.status = status;
    task.status_reason = reason;
    task.finished_at = now;
    task.updated_at = now;
    task.failure = { code, message: reason };
    if (status === TASK_STATUS.FAILED) this.counters.failed += 1;
    else if (status === TASK_STATUS.CANCELLED) this.counters.cancelled += 1;
    else if (status === TASK_STATUS.TIMED_OUT) this.counters.timedOut += 1;
    this._audit({
      who: task.ai_id,
      ai_id: task.ai_id,
      role: task.role,
      task_id: task.task_id,
      resource: 'orchestrator',
      action: status === TASK_STATUS.CANCELLED ? 'task.cancel' : status === TASK_STATUS.TIMED_OUT ? 'task.timeout' : 'task.fail',
      permission: 'orchestrator.control',
      result: 'error',
      rollback_point: task.checkpoint_id,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { code, reason },
    });
    this._publish(status === TASK_STATUS.CANCELLED ? 'task.cancelled' : status === TASK_STATUS.TIMED_OUT ? 'task.timed_out' : 'task.failed', { task_id: task.task_id, code, reason }, { trace_id: task.trace_id });
    if (cancelDownstream) {
      for (const other of this.tasks.values()) {
        if (other.dependencies.includes(task.task_id) && !TERMINAL.has(other.status) && other.status !== TASK_STATUS.RUNNING) {
          this._abortTask(other, { status: TASK_STATUS.CANCELLED, code: ERROR_CODES.DEPENDENCY, reason: `upstream_${status.toLowerCase()}:${task.task_id}`, rollbackPatches: true });
        }
      }
    }
    this._recomputeAll();
    this._pumpWindows();
    // _rollbackPatchesForTask is async; callers that need completion must await the returned promise.
    return rollbacks;
  }

  async fail_task(task_id, { reason = 'failed', code = ERROR_CODES.TASK_STATE, cancel_downstream = false } = {}) {
    const task = this.getTask(task_id);
    if (TERMINAL.has(task.status)) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is already ${task.status}`);
    const rollbacks = this._abortTask(task, { status: TASK_STATUS.FAILED, code, reason, rollbackPatches: true, cancelDownstream: cancel_downstream });
    await rollbacks;
    return this._taskView(task);
  }

  async cancel_task(task_id, { reason = 'cancelled', cancel_downstream = true, code = ERROR_CODES.TASK_STATE } = {}) {
    const task = this.getTask(task_id);
    if (TERMINAL.has(task.status)) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is already ${task.status}`);
    const rollbacks = this._abortTask(task, { status: TASK_STATUS.CANCELLED, code, reason, rollbackPatches: true, cancelDownstream: cancel_downstream });
    await rollbacks;
    return this._taskView(task);
  }

  // ----------------------------------------------------- checkpoints/complete
  consume_artifact(task_id, artifact_id) {
    const task = this.getTask(task_id);
    if (task.status !== TASK_STATUS.RUNNING) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is ${task.status}, expected RUNNING`);
    const input = task.input_artifacts.find((a) => a.artifact_id === artifact_id);
    if (!input) throw new ViceKitError(ERROR_CODES.DEPENDENCY_CONSUME, `artifact ${artifact_id} is not an upstream input of task ${task_id}`);
    if (!this._artifactOk(artifact_id)) throw new ViceKitError(ERROR_CODES.ARTIFACT_HASH, `upstream artifact ${artifact_id} failed integrity verification`);
    if (this.artifactStore) this.artifactStore.readArtifact(artifact_id); // prove readable now
    if (!task.consumed_artifacts.includes(artifact_id)) task.consumed_artifacts.push(artifact_id);
    task.updated_at = this.now();
    this._audit({
      who: task.ai_id,
      ai_id: task.ai_id,
      task_id,
      resource: 'artifacts',
      action: 'artifact.consume',
      permission: 'artifact.read',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { artifact_id, from_task: input.from_task, hash: input.hash },
    });
    this._publish('artifact.consumed', { task_id, artifact_id, from_task: input.from_task, hash: input.hash }, { trace_id: task.trace_id });
    return { task_id, artifact_id, consumed_artifacts: [...task.consumed_artifacts] };
  }

  commit_checkpoint(task_id, { artifact_ids = [], cursor = null, resource_versions = null, summary = null } = {}) {
    const task = this.getTask(task_id);
    if (task.status !== TASK_STATUS.RUNNING) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is ${task.status}, expected RUNNING`);
    const ids = [...new Set(artifact_ids)];
    for (const aid of ids) {
      if (this.artifactStore && !this.artifactStore.hasArtifact(aid)) throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `artifact not found: ${aid}`);
      if (!this._artifactOk(aid)) throw new ViceKitError(ERROR_CODES.ARTIFACT_HASH, `artifact hash verification failed: ${aid}`);
    }
    // Expected artifact types declared by the planner must be present.
    if (this.artifactStore && task.expected_artifacts.length > 0) {
      const types = new Set(ids.map((id) => this.artifactStore.getArtifact(id).type));
      const missing = task.expected_artifacts.filter((t) => !types.has(t));
      if (missing.length > 0) {
        throw new ViceKitError(ERROR_CODES.CHECKPOINT, `checkpoint missing expected artifact types: ${missing.join(', ')}`, { missing });
      }
    }
    if (!task._locksHeld) throw new ViceKitError(ERROR_CODES.CHECKPOINT, `task ${task_id} does not hold its read locks`);
    // Checkpoints must record the kernel's authoritative resource versions, not caller claims.
    const versions = this.kernel ? this.kernel.resourceVersions() : resource_versions ? deepClone(resource_versions) : {};
    const checkpoint = {
      checkpoint_id: shortId('cp'),
      task_id,
      ai_id: task.ai_id,
      artifact_ids: ids,
      cursor: cursor === null ? (this.eventBus ? this.eventBus.getCursor() : 0) : cursor,
      resource_versions: versions,
      read_versions: deepClone(task.read_versions),
      summary,
      verified: false,
      created_at: this.now(),
    };
    this.checkpoints.set(task_id, checkpoint);
    task.checkpoint_id = checkpoint.checkpoint_id;
    task.updated_at = checkpoint.created_at;
    this._audit({
      who: task.ai_id,
      ai_id: task.ai_id,
      task_id,
      resource: 'artifacts',
      action: 'checkpoint.commit',
      permission: 'checkpoint.commit',
      result: 'ok',
      rollback_point: checkpoint.checkpoint_id,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { checkpoint_id: checkpoint.checkpoint_id, artifact_ids: ids, cursor: checkpoint.cursor, resource_versions: versions },
    });
    this._publish('checkpoint.committed', { task_id, checkpoint_id: checkpoint.checkpoint_id, artifact_ids: ids, cursor: checkpoint.cursor, resource_versions: versions }, { trace_id: task.trace_id });
    return deepClone(checkpoint);
  }

  async complete_task(task_id, { artifact_ids = null, verification = null, summary = null } = {}) {
    this._sweep(undefined, { pump: false });
    const task = this.getTask(task_id);
    if (task.status !== TASK_STATUS.RUNNING) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${task_id} is ${task.status}, expected RUNNING`);
    if (task.lease_id) {
      const lease = this.leases.get(task.lease_id);
      if (!this._leaseValid(lease)) {
        this._sweepLeases();
        throw new ViceKitError(ERROR_CODES.LEASE_EXPIRED, `task ${task_id} lease expired before completion`);
      }
    }

    // Downstream tasks must prove they consumed upstream artifacts.
    const requiredInputs = task.input_artifacts.map((a) => a.artifact_id);
    const unconsumed = requiredInputs.filter((id) => !task.consumed_artifacts.includes(id));
    if (unconsumed.length > 0) {
      throw new ViceKitError(ERROR_CODES.DEPENDENCY_CONSUME, `task ${task_id} must consume upstream artifact(s) before completion: ${unconsumed.join(', ')}`, {
        unconsumed,
      });
    }

    if (!verification || typeof verification !== 'object' || verification.passed !== true) {
      throw new ViceKitError(ERROR_CODES.CHECKPOINT, `task ${task_id} completion requires an explicit verification object with passed=true`, { verification: verification ?? null });
    }
    const ver = verification;

    let checkpoint = this.checkpoints.get(task_id);
    const ids = artifact_ids ?? checkpoint?.artifact_ids ?? [];
    if (!checkpoint) checkpoint = this.commit_checkpoint(task_id, { artifact_ids: ids, summary });
    checkpoint.verified = true;
    checkpoint.verification = deepClone(ver);
    checkpoint.verified_at = this.now();
    task.verification = deepClone(ver);
    task.summary = summary;

    this._releaseTaskResources(task);
    task.status = TASK_STATUS.SUCCEEDED;
    task.status_reason = null;
    task.finished_at = this.now();
    task.updated_at = task.finished_at;
    this.counters.succeeded += 1;
    this._audit({
      who: task.ai_id,
      ai_id: task.ai_id,
      role: task.role,
      task_id,
      resource: 'orchestrator',
      action: 'task.complete',
      permission: 'orchestrator.complete',
      result: 'ok',
      rollback_point: checkpoint.checkpoint_id,
      disk_bytes: 0,
      trace_id: task.trace_id,
      details: { checkpoint_id: checkpoint.checkpoint_id, artifact_ids: checkpoint.artifact_ids, verification: ver },
    });
    this._publish('task.succeeded', { task_id, checkpoint_id: checkpoint.checkpoint_id, artifact_ids: checkpoint.artifact_ids, cursor: checkpoint.cursor }, { trace_id: task.trace_id });
    this._recomputeAll();
    this._pumpWindows();
    return this._taskView(task);
  }

  // ---------------------------------------------------------------- rollback
  async rollback(id, { reason = 'rollback' } = {}) {
    const patch = this.hotpatchManager ? this.hotpatchManager.listPatches().find((p) => p.patch_id === id) : null;
    if (patch) {
      const res = await this.hotpatchManager.rollback(id, reason, { by: 'orchestrator' });
      this._audit({
        who: 'orchestrator',
        resource: patch.target?.kit ?? 'hotpatch',
        action: 'orchestrator.rollback',
        permission: 'hotpatch.rollback',
        result: 'ok',
        rollback_point: patch.snapshot_id,
        disk_bytes: 0,
        task_id: patch.task_id,
        details: { patch_id: id, reason, restored_versions: res.restored_versions ?? null },
      });
      return { target: 'patch', ...res };
    }
    const task = this.getTask(id);
    const rollbacks = await this._rollbackPatchesForTask(task.task_id, reason);
    return { target: 'task', task_id: task.task_id, rollbacks };
  }

  // ------------------------------------------------------------ patch gateway
  approve_patch(patch_id, { approver = 'orchestrator', note = '' } = {}) {
    if (!this.hotpatchManager) throw new ViceKitError(ERROR_CODES.PATCH_NOT_FOUND, 'hotpatch manager not attached');
    const rec = this.hotpatchManager.getPatch(patch_id);
    if (rec.task_id) {
      const task = this.tasks.get(rec.task_id);
      if (!task) throw new ViceKitError(ERROR_CODES.PATCH_STATE, `patch ${patch_id} references unknown task ${rec.task_id}`);
      if (task.status !== TASK_STATUS.RUNNING) throw new ViceKitError(ERROR_CODES.TASK_STATE, `task ${rec.task_id} must be RUNNING to approve its patch (is ${task.status})`);
    }
    const approved = this.hotpatchManager.approve(patch_id, { approver, approval_note: note });
    this._audit({
      who: approver,
      resource: rec.target?.kit ?? 'hotpatch',
      action: 'patch.approve',
      permission: 'hotpatch.approve',
      result: 'ok',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: rec.trace_id,
      task_id: rec.task_id,
      details: { patch_id, matrix_item_id: rec.matrix_item_id, evidence_artifact_ids: rec.evidence_artifact_ids },
    });
    this._publish('patch.approved', { patch_id, task_id: rec.task_id, approver }, { trace_id: rec.trace_id });
    return approved;
  }

  reject_patch(patch_id, { approver = 'orchestrator', reason = 'rejected' } = {}) {
    if (!this.hotpatchManager) throw new ViceKitError(ERROR_CODES.PATCH_NOT_FOUND, 'hotpatch manager not attached');
    const rejected = this.hotpatchManager.reject(patch_id, { reason, by: approver });
    this._audit({
      who: approver,
      resource: rejected.target?.kit ?? 'hotpatch',
      action: 'patch.reject',
      permission: 'hotpatch.approve',
      result: 'denied',
      rollback_point: null,
      disk_bytes: 0,
      trace_id: rejected.trace_id,
      task_id: rejected.task_id,
      details: { patch_id, reason },
    });
    this._publish('patch.rejected', { patch_id, task_id: rejected.task_id, reason }, { trace_id: rejected.trace_id });
    return rejected;
  }

  // ------------------------------------------------------------------- sweep
  _sweep(now = this.now(), { pump = true } = {}) {
    this._sweepLeases(now);
    this._sweepWindows(now);
    // Per-task deadlines.
    for (const task of this.tasks.values()) {
      if (!TERMINAL.has(task.status) && task.status !== TASK_STATUS.BLOCKED && task.deadline !== null && now >= task.deadline) {
        this._abortTask(task, { status: TASK_STATUS.TIMED_OUT, code: ERROR_CODES.TIMEOUT, reason: 'deadline_exceeded', rollbackPatches: true, cancelDownstream: false });
      }
    }
    // Deadlock resolution can release resources and unblock others.
    let cycle = this.detect_deadlock();
    let guard = 0;
    while (cycle && guard < 32) {
      this._resolveDeadlock(cycle);
      cycle = this.detect_deadlock();
      guard++;
    }
    if (pump) this._pumpWindows();
    this._recomputeAll();
    return this.get_status();
  }

  tick(now = this.now()) {
    return this._sweep(now, { pump: true });
  }

  _onResourceUpdated(evt) {
    // Nothing eager: readiness is recomputed on demand and on orchestration events.
    // Kept as a hook for observability/tests.
    this._lastResourceEvent = { resource: evt.resource, version: evt.version, cursor: evt.cursor };
  }

  // ---------------------------------------------------------------- queries
  subscribe_events(topicOrFn, maybeFn, options = {}) {
    if (!this.eventBus) throw new ViceKitError(ERROR_CODES.ARG, 'event bus not attached');
    return this.eventBus.subscribe(topicOrFn, maybeFn, options);
  }

  get_status(task_id = undefined) {
    if (task_id !== undefined) {
      const task = this.getTask(task_id);
      return {
        task: this._taskView(task),
        checkpoint: task.checkpoint_id ? deepClone(this.checkpoints.get(task_id)) : null,
        patches: this.hotpatchManager ? this.hotpatchManager.listPatches({ task_id }) : [],
        lease: task.lease_id ? this._leaseView(this.leases.get(task.lease_id)) : null,
        write_window: task.write_window_id ? this._windowView(this.activeWindow) : null,
      };
    }
    const tasks = [...this.tasks.values()];
    const byStatus = {};
    for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    return {
      tasks: tasks.map((t) => this._taskView(t)),
      counts: byStatus,
      counters: { ...this.counters },
      active_window: this._windowView(this.activeWindow),
      pending_windows: this.pendingWindows.map((r) => ({ request_id: r.request_id, task_id: r.task_id, resources: r.resources, requested_at: r.requested_at, timeout_ms: r.timeout_ms })),
      locks: {
        read: Object.fromEntries([...this.readLocks.entries()].map(([k, v]) => [k, [...v]])),
        write: Object.fromEntries(this.writeLocks.entries()),
      },
      leases: [...this.leases.values()].map((l) => this._leaseView(l)),
      checkpoints: Object.fromEntries([...this.checkpoints.entries()].map(([k, v]) => [k, deepClone(v)])),
      wait_graph: this.get_wait_graph(),
      cursor: this.eventBus ? this.eventBus.getCursor() : 0,
    };
  }
}

// snake_case aliases matching the protocol/API names.
for (const [alias, method] of Object.entries({
  submitTask: 'submit_task',
  startTask: 'start_task',
  completeTask: 'complete_task',
  failTask: 'fail_task',
  cancelTask: 'cancel_task',
  getStatus: 'get_status',
  subscribeEvents: 'subscribe_events',
  acquireLease: 'acquire_lease',
  releaseLease: 'release_lease',
  heartbeatLease: 'heartbeat',
  requestWriteWindow: 'request_write_window',
  releaseWriteWindow: 'release_write_window',
  commitCheckpoint: 'commit_checkpoint',
  consumeArtifact: 'consume_artifact',
  approvePatch: 'approve_patch',
  rejectPatch: 'reject_patch',
})) {
  Orchestrator.prototype[alias] = Orchestrator.prototype[method];
}

export { TERMINAL as TERMINAL_TASK_STATUSES, nowIso };
