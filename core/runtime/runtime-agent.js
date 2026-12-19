import { ViceKitError, ERROR_CODES, assert, toErrorPayload } from '../errors.js';
import { deepClone, hasPermission, nowIso, shortId } from '../util.js';

/**
 * RuntimeAgent is the single gateway between AI workers / mod VMs and the
 * in-process game runtime. There is exactly one agent per game instance.
 *
 * Workers never touch kernel memory or handlers directly: reads and writes go
 * through CommandBus (permission, version, idempotency, audit, write window),
 * probes through ProbeRegistry, and patches through HotpatchManager.
 */
export class RuntimeAgent {
  constructor({ kernel, commandBus, orchestrator, hotpatchManager, probeRegistry, artifactStore, snapshotStore, eventBus, audit, clock = () => new Date(), vmFactory = null, sdkPrelude = null } = {}) {
    if (!kernel) throw new ViceKitError(ERROR_CODES.ARG, 'RuntimeAgent requires kernel');
    if (!commandBus) throw new ViceKitError(ERROR_CODES.ARG, 'RuntimeAgent requires commandBus');
    this.kernel = kernel;
    this.commandBus = commandBus;
    this.orchestrator = orchestrator;
    this.hotpatchManager = hotpatchManager;
    this.probeRegistry = probeRegistry;
    this.artifactStore = artifactStore;
    this.snapshotStore = snapshotStore;
    this.eventBus = eventBus;
    this.audit = audit;
    this.clock = clock;
    this.vmFactory = vmFactory;
    this.sdkPrelude = sdkPrelude;
    this.sessions = new Map();
    this.attachedInstanceId = kernel.runtimeId;
    this.scriptVms = new Map();
    this.registeredVms = new Set();
    this.attachedAt = null;
    this.detachedAt = null;
  }

  setVmFactory(vmFactory, sdkPrelude = null) {
    this.vmFactory = vmFactory;
    if (sdkPrelude !== null) this.sdkPrelude = sdkPrelude;
  }

  _audit(session, action, result = 'ok', details = {}, resource = 'runtime-agent', permission = null) {
    if (!this.audit) return;
    try {
      this.audit.append({
        who: session?.ai_id ?? 'system',
        ai_id: session?.ai_id ?? null,
        role: session?.role ?? 'runtime-agent',
        session_id: session?.session_id ?? null,
        task_id: session?.task_id ?? null,
        resource,
        action,
        permission,
        result,
        rollback_point: details.rollback_point ?? null,
        disk_bytes: details.disk_bytes ?? 0,
        trace_id: session?.trace_id ?? details.trace_id ?? null,
        details,
      });
    } catch {
      // audit must not break runtime calls
    }
  }

  _publish(topic, payload, resource = 'runtime-agent') {
    if (this.eventBus) this.eventBus.publish(topic, { resource, version: 1, payload, trace_id: payload?.trace_id ?? null });
  }

  // ---------------------------------------------------------------- sessions
  attach_session({ session_id = null, ai_id = 'unknown', role = 'observer', permissions = [], task_id = null, write_window_id = null, trace_id = null } = {}) {
    const sid = session_id ?? shortId('sess');
    if (this.sessions.has(sid)) throw new ViceKitError(ERROR_CODES.CONFLICT, `session already attached: ${sid}`);
    if (!Array.isArray(permissions)) throw new ViceKitError(ERROR_CODES.ARG, 'session permissions must be an array');
    const session = {
      session_id: sid,
      instance_id: this.attachedInstanceId,
      ai_id,
      role,
      permissions: [...new Set(permissions)],
      task_id,
      write_window_id,
      trace_id: trace_id ?? shortId('trc'),
      attached_at: this.clock().toISOString(),
    };
    this.sessions.set(sid, session);
    if (this.attachedAt === null) this.attachedAt = session.attached_at;
    this._audit(session, 'session.attach', 'ok', { permissions: session.permissions, task_id });
    this._publish('session.attached', { session_id: sid, ai_id, role, task_id, trace_id: session.trace_id });
    return deepClone(session);
  }

  detach_session(session_id) {
    const session = this._requireSession(session_id);
    this.sessions.delete(session_id);
    this.detachedAt = this.clock().toISOString();
    this._audit(session, 'session.detach', 'ok', {});
    this._publish('session.detached', { session_id, ai_id: session.ai_id });
    return { session_id, detached: true };
  }

  getSession(session_id) {
    return deepClone(this._requireSession(session_id));
  }

  listSessions() {
    return [...this.sessions.values()].map((s) => deepClone(s));
  }

  _requireSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new ViceKitError(ERROR_CODES.NOT_ATTACHED, `session not attached: ${sessionId}`);
    return session;
  }

  _requirePermission(session, permission, action) {
    if (!hasPermission(session.permissions, permission)) {
      this._audit(session, action, 'denied', { required: permission }, 'runtime-agent', permission);
      throw new ViceKitError(ERROR_CODES.PERMISSION, `${action} requires permission '${permission}'`, { required: permission, granted: session.permissions });
    }
  }

  // ----------------------------------------------------------------- probes
  register_probe({ session_id = null, probe_id = null, task_id = null, kit = null, point, filter = null, sample_limit = 500, trace_id = null } = {}) {
    const session = session_id ? this._requireSession(session_id) : null;
    if (session) this._requirePermission(session, 'analysis.probe', 'probe.register');
    const probe = this.probeRegistry.registerProbe({
      probe_id,
      task_id: task_id ?? session?.task_id ?? null,
      kit,
      point,
      filter,
      sample_limit,
      trace_id: trace_id ?? session?.trace_id ?? null,
      registered_by: session?.ai_id ?? 'system',
    });
    this._audit(session, 'probe.register', 'ok', { probe_id: probe.probe_id, point, kit, sample_limit }, 'analysis', 'analysis.probe');
    this._publish('probe.registered', { probe_id: probe.probe_id, point, task_id: probe.task_id });
    return probe;
  }

  unregister_probe({ session_id = null, probe_id } = {}) {
    const session = session_id ? this._requireSession(session_id) : null;
    if (session) this._requirePermission(session, 'analysis.probe', 'probe.unregister');
    const res = this.probeRegistry.unregisterProbe(probe_id);
    this._audit(session, 'probe.unregister', 'ok', res, 'analysis', 'analysis.probe');
    this._publish('probe.unregistered', res);
    return res;
  }

  // ------------------------------------------------------------ state access
  read_state(session_id, kit) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, `${kit}.read`, 'state.read');
    if (!this.kernel.hasResource(kit)) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `resource not found: ${kit}`);
    const res = this.kernel.getResource(kit);
    const out = {
      kit,
      state: deepClone(res.state),
      version: res.version,
      cursor: this.eventBus ? this.eventBus.getCursor() : 0,
      read_at: this.clock().toISOString(),
    };
    this._audit(session, 'state.read', 'ok', { kit, version: res.version }, kit, `${kit}.read`);
    return out;
  }

  _envelopeFromSession(session, { method, args, read_version = null, idempotency_key = null, timeout_ms = null, priority = 5, write_intent = false, write_window_id = undefined, command_id = null, patch_type = null, disk_budget = null }) {
    return {
      session_id: session.session_id,
      task_id: session.task_id,
      ai_id: session.ai_id,
      role: session.role,
      command_id: command_id ?? shortId('cmd'),
      idempotency_key: idempotency_key ?? undefined,
      method,
      args: args ?? {},
      read_version,
      write_intent,
      patch_type,
      timeout_ms: timeout_ms ?? undefined,
      priority,
      permissions: session.permissions,
      trace_id: session.trace_id,
      disk_budget,
      write_window: write_window_id === undefined ? session.write_window_id ?? null : write_window_id,
    };
  }

  async execute_read({ session_id, method, args = {}, read_version = null, idempotency_key = null, timeout_ms = null, priority = 5 } = {}) {
    const session = this._requireSession(session_id);
    const env = this._envelopeFromSession(session, { method, args, read_version, idempotency_key, timeout_ms, priority, write_intent: false });
    const res = await this.commandBus.dispatch(env);
    this._audit(session, 'execute_read', 'ok', { command_id: res.command_id, method, version: res.resource_version }, res.kit, `command.read`);
    return res;
  }

  async execute_write({ session_id, method, args = {}, idempotency_key = null, timeout_ms = null, priority = 5, write_intent = true, write_window_id = undefined, command_id = null, resource_set = null } = {}) {
    const session = this._requireSession(session_id);
    // Auto-bind the currently active window when it belongs to this session's task/ai.
    let winId = write_window_id;
    if (winId === undefined) {
      winId = session.write_window_id;
      const active = this.orchestrator?.activeWindow;
      if (!winId && active && active.task_id === session.task_id && active.ai_id === session.ai_id) winId = active.window_id;
    }
    const env = this._envelopeFromSession(session, { method, args, idempotency_key, timeout_ms, priority, write_intent, write_window_id: winId, command_id, patch_type: 'state_write' });
    if (Array.isArray(resource_set)) env.resource_set = resource_set;
    const res = await this.commandBus.dispatch(env);
    this._audit(session, 'execute_write', 'ok', { command_id: res.command_id, method, version: res.resource_version, write_window: winId }, res.kit, 'command.write');
    return res;
  }

  // --------------------------------------------------------------- hotpatch
  async apply_hotpatch({ session_id, patch_id, write_window_id = undefined, task_id = null } = {}) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, 'hotpatch.apply', 'hotpatch.apply');
    if (!this.hotpatchManager) throw new ViceKitError(ERROR_CODES.PATCH_NOT_FOUND, 'hotpatch manager not attached');
    if (!this.orchestrator) throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, 'apply_hotpatch requires an attached orchestrator write-window validator');
    const rec = this.hotpatchManager.getPatch(patch_id);
    if (rec.task_id !== null && session.task_id !== rec.task_id) {
      throw new ViceKitError(ERROR_CODES.PATCH_STATE, `patch ${patch_id} belongs to task ${rec.task_id}; session task is ${session.task_id}`, { patch_id, task_id: rec.task_id, session_task_id: session.task_id });
    }
    if (task_id !== null && task_id !== session.task_id) {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `task_id ${task_id} does not match the session task ${session.task_id}`);
    }
    if (session.task_id === null || session.task_id === undefined) {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, 'apply_hotpatch requires a session bound to the task that owns the write window');
    }
    const active = this.orchestrator.activeWindow;
    const explicit = write_window_id !== undefined ? write_window_id : session.write_window_id;
    const winId = explicit ?? (active && active.task_id === session.task_id && active.ai_id === session.ai_id ? active.window_id : null);
    const verdict = this.orchestrator.validateWriteWindow({
      windowId: winId,
      taskId: session.task_id,
      aiId: session.ai_id,
      kit: rec.target?.kit,
      method: 'hotpatch.apply',
    });
    if (!verdict.ok) {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `apply_hotpatch write window rejected: ${verdict.reason}`, { patch_id, window_id: winId, reason: verdict.reason });
    }
    const result = await this.hotpatchManager.apply(patch_id, { windowId: winId, taskId: session.task_id });
    this._audit(session, 'hotpatch.apply', result.ok ? 'ok' : 'error', { patch_id, window_id: winId, idempotent: result.idempotent, snapshot_id: result.snapshot?.snapshot_id ?? null }, rec.target.kit, 'hotpatch.apply');
    return result;
  }

  _assertPatchOwnership(rec, session, action) {
    if (rec.task_id !== null && rec.task_id !== undefined && session.task_id !== rec.task_id) {
      throw new ViceKitError(ERROR_CODES.PATCH_STATE, `${action} denied: patch ${rec.patch_id} belongs to task ${rec.task_id}, session task is ${session.task_id}`, {
        patch_id: rec.patch_id,
        task_id: rec.task_id,
        session_task_id: session.task_id,
      });
    }
  }

  async verify_hotpatch({ session_id, patch_id, passed = null, metrics = {}, checks = {}, errors = [] } = {}) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, 'hotpatch.verify', 'hotpatch.verify');
    const rec = this.hotpatchManager.getPatch(patch_id);
    this._assertPatchOwnership(rec, session, 'verify_hotpatch');
    const result = await this.hotpatchManager.verify(patch_id, { passed, metrics, checks, errors, verify_task_id: session.task_id });
    this._audit(session, 'hotpatch.verify', result.ok ? 'ok' : 'error', { patch_id, state: result.state, rolled_back: Boolean(result.rolledBack) }, rec.target.kit, 'hotpatch.verify');
    return result;
  }

  async revert_hotpatch({ session_id, patch_id, reason = 'manual_revert' } = {}) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, 'hotpatch.rollback', 'hotpatch.revert');
    const rec = this.hotpatchManager.getPatch(patch_id);
    this._assertPatchOwnership(rec, session, 'revert_hotpatch');
    const result = await this.hotpatchManager.rollback(patch_id, reason, { by: session.ai_id });
    this._audit(session, 'hotpatch.revert', 'ok', { patch_id, reason, restored_versions: result.restored_versions ?? null }, rec.target.kit, 'hotpatch.rollback');
    return result;
  }

  // --------------------------------------------------------------- snapshots
  _snapshotMaxBytes() {
    return this.hotpatchManager?.diskGuard?.budget?.maxSnapshotBytes ?? 128 * 1024;
  }

  async snapshot_memory({ session_id = null, kits = [], memory_regions = [], reason = 'manual_snapshot', task_id = null, spill = false, full_memory = false, full_dump = false, max_bytes = null } = {}) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, 'runtime.snapshot', 'snapshot.create');
    if (full_memory || full_dump) {
      throw new ViceKitError(ERROR_CODES.FULL_DUMP_DENIED, 'full-memory snapshot/dump is forbidden; request explicit kits and memory regions only');
    }
    if (task_id !== null && task_id !== session.task_id) {
      throw new ViceKitError(ERROR_CODES.PERMISSION, `snapshot task_id ${task_id} does not match the session task ${session.task_id}`);
    }
    const selectedKits = [...new Set(kits)];
    if (selectedKits.length === 0) {
      // Default: only the kit scoped by the session task; never all kits implicitly.
      if (session.task_id && this.orchestrator) {
        const task = this.orchestrator.tasks.get(session.task_id);
        if (task) selectedKits.push(...new Set(task.write_resources.map((r) => String(r).split(':')[0])));
      }
    }
    if (selectedKits.length === 0) {
      throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, 'snapshot_memory requires an explicit minimal scope (kits or memory_regions); implicit full-memory snapshots are denied');
    }
    if (selectedKits.length > 8 || memory_regions.length > 8) {
      throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, 'snapshot scope is limited to at most 8 kits and 8 memory regions');
    }
    const regions = [...new Set(memory_regions)];
    const payload = { resources: {}, memory: {}, created_at: nowIso() };
    for (const kit of selectedKits) {
      const res = this.kernel.getResource(kit);
      payload.resources[kit] = { state: deepClone(res.state), version: res.version };
    }
    for (const region of regions) payload.memory[region] = this.kernel.readMemory(region).toString('hex');
    // Server-side ceiling: a caller can only lower (never raise) the DiskGuard maxSnapshotBytes.
    const serverMax = this._snapshotMaxBytes();
    const requested = typeof max_bytes === 'number' && Number.isFinite(max_bytes) && max_bytes > 0 ? max_bytes : serverMax;
    const limit = Math.min(requested, serverMax);
    const snapshot = this.snapshotStore.create({
      task_id: session.task_id,
      patch_id: null,
      scope: [...selectedKits, ...regions.map((r) => `memory:${r}`)],
      resource_versions: Object.fromEntries(selectedKits.map((k) => [k, this.kernel.getVersion(k)])),
      reason,
      restore_semantics: 'restore_scoped_resources_and_memory_regions',
      payload,
      diskGuard: this.hotpatchManager?.diskGuard ?? null,
      spill,
      maxBytes: limit,
    });
    this._audit(session, 'snapshot.create', 'ok', { snapshot_id: snapshot.snapshot_id, scope: snapshot.scope, persisted: snapshot.persisted, disk_bytes: snapshot.persisted ? snapshot.stored_size : 0 }, 'snapshots', 'runtime.snapshot');
    this._publish('snapshot.created', { snapshot_id: snapshot.snapshot_id, scope: snapshot.scope, persisted: snapshot.persisted });
    return snapshot;
  }

  async restore_memory({ session_id = null, snapshot_id } = {}) {
    const session = this._requireSession(session_id);
    this._requirePermission(session, 'hotpatch.rollback', 'snapshot.restore');
    const meta = this.snapshotStore.describe(snapshot_id);
    if (meta.task_id !== null && meta.task_id !== undefined && session.task_id !== meta.task_id) {
      throw new ViceKitError(ERROR_CODES.ROLLBACK, `snapshot ${snapshot_id} belongs to task ${meta.task_id}; session task is ${session.task_id}`);
    }
    if (meta.patch_id) {
      throw new ViceKitError(ERROR_CODES.ROLLBACK, `snapshot ${snapshot_id} belongs to hotpatch ${meta.patch_id}; use the hotpatch rollback path`);
    }
    // Serialise restore with ordinary writes so it cannot interleave with a write window.
    return this.commandBus.runExclusive(async () => {
      const payload = this.snapshotStore.getPayload(snapshot_id);
      for (const [kit, snap] of Object.entries(payload.resources ?? {})) this.kernel._restoreResource(kit, snap);
      for (const [region, hex] of Object.entries(payload.memory ?? {})) {
        this.kernel.writeMemory(region, 0, Buffer.from(hex, 'hex'), { patchId: null });
      }
      const result = { restored: true, snapshot_id, scope: meta.scope, restored_versions: meta.resource_versions };
      this._audit(session, 'snapshot.restore', 'ok', result, 'snapshots', 'hotpatch.rollback');
      this._publish('snapshot.restored', result);
      return result;
    }, { timeoutMs: 5000 });
  }

  // ------------------------------------------------------------- VM host calls
  /**
   * Entry point used by LuauProcessVm's host router. Never throws: always
   * returns a JSON-serialisable envelope for the script.
   */
  async invokeFromVm(vmContext, method, args = []) {
    const session = this.sessions.get(vmContext.session_id);
    if (!session) {
      return { ok: false, error: { code: ERROR_CODES.NOT_ATTACHED, message: `session not attached: ${vmContext.session_id}`, details: {} } };
    }
    try {
      if (typeof method !== 'string' || !/^[a-z][a-z0-9_]*\.[A-Za-z0-9_]+$/.test(method)) {
        throw new ViceKitError(ERROR_CODES.ARG, `invalid API method name: ${String(method)}`);
      }
      const def = this.kernel.getHandler(method);
      if (!def) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `API method not found: ${method}`);
      // Host call args arrive as a JSON array; the SDK always sends [argsTable].
      const arg = Array.isArray(args) ? args[0] ?? {} : args ?? {};
      if (arg === null || typeof arg !== 'object' || Array.isArray(arg)) {
        throw new ViceKitError(ERROR_CODES.ARG, `API method ${method} expects a table/object argument`);
      }
      if (def.kind === 'write') {
        const writeOpts = { session_id: session.session_id, method, args: arg, write_intent: true };
        if (vmContext.write_window_id !== null && vmContext.write_window_id !== undefined) writeOpts.write_window_id = vmContext.write_window_id;
        const res = await this.execute_write(writeOpts);
        return { ok: true, value: res.value };
      }
      const res = await this.execute_read({ session_id: session.session_id, method, args: arg });
      return { ok: true, value: res.value };
    } catch (err) {
      return { ok: false, error: toErrorPayload(err) };
    }
  }

  // ---------------------------------------------- script_inject compatibility
  /**
   * Trusted installer used only by the hotpatch engine for `script_inject`.
   * A dedicated sandboxed Luau VM runs the injected on_tick script; removal is
   * deterministic on rollback. Requires configureScriptVm({vmFactory, sdkPrelude}).
   */
  configureScriptVm({ vmFactory, sdkPrelude = '' }) {
    this.vmFactory = vmFactory;
    this.sdkPrelude = sdkPrelude;
  }

  install({ patchId, target, patched, record }) {
    if (typeof this.vmFactory !== 'function') throw new ViceKitError(ERROR_CODES.PATCH_TARGET, 'script_inject unavailable: no VM factory configured');
    if (typeof patched?.script !== 'string' || patched.script.length === 0) throw new ViceKitError(ERROR_CODES.ARG, 'script_inject requires patched.script (Luau source)');
    const source = `${this.sdkPrelude ?? ''}\n${patched.script}`;
    const session = this.attach_session({
      ai_id: `hotpatch:${patchId}`,
      role: 'script_inject',
      permissions: Array.isArray(record?.permissions) ? record.permissions : [],
      task_id: record?.task_id ?? null,
      trace_id: record?.trace_id ?? null,
    });
    let vm = null;
    try {
      vm = this.vmFactory({ modId: `inject:${patchId}`, session_id: session.session_id, hostRouter: (method, args) => this.invokeFromVm({ session_id: session.session_id }, method, args) });
      if (!vm || typeof vm.init !== 'function' || typeof vm.destroy !== 'function') {
        throw new Error('vmFactory did not return a LuauProcessVm-like instance');
      }
    } catch (err) {
      try {
        if (vm && typeof vm.destroy === 'function') Promise.resolve(vm.destroy()).catch(() => {});
      } catch {
        // ignore cleanup failure
      }
      if (this.sessions.has(session.session_id)) {
        try {
          this.detach_session(session.session_id);
        } catch {
          // ignore
        }
      }
      throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `script_inject VM creation failed: ${err.message}`);
    }
    this.registeredVms.add(vm);
    const kernel = this.kernel;
    // Load asynchronously inside the synchronous apply hook; HotpatchManager.apply awaits
    // this promise before reporting APPLIED, and the tick hook awaits it before every call.
    const ready = (async () => {
      const init = await vm.init();
      if (!init.ok) throw new Error(`script_inject VM init failed: ${init.error?.message ?? 'unknown'}`);
      const load = await vm.load(source, `inject-${patchId}.vck`, { budget: 50000 });
      if (!load.ok) throw new Error(`script_inject load failed: ${load.error?.message ?? 'unknown'}`);
    })();
    ready.catch(() => {});
    this.scriptVms.set(patchId, { vm, session_id: session.session_id, ready });
    kernel.registerTickHook(`patch:${patchId}`, async (tickCtx) => {
      const entry = this.scriptVms.get(patchId);
      if (!entry) return;
      try {
        await entry.ready;
      } catch (err) {
        throw new ViceKitError(ERROR_CODES.PATCH_FAILED, `script_inject failed to initialise: ${err.message}`);
      }
      const res = await entry.vm.call('on_tick', [{ dtMs: tickCtx.dtMs, tick: tickCtx.tick }], { budget: 5000 });
      if (!res.ok) throw new ViceKitError(ERROR_CODES.PATCH_FAILED, `script_inject on_tick failed: ${res.error?.message ?? 'unknown'}`);
    });
    return { patchId, session_id: session.session_id, vm, ready };
  }

  uninstall(patchId) {
    const entry = this.scriptVms.get(patchId);
    this.kernel.removeTickHook(`patch:${patchId}`);
    if (entry) {
      this.scriptVms.delete(patchId);
      this.registeredVms.delete(entry.vm);
      try {
        Promise.resolve(entry.vm.destroy?.()).catch(() => {});
      } catch {
        // ignore destroy failure (best effort on rollback)
      }
      if (this.sessions.has(entry.session_id)) {
        try {
          this.detach_session(entry.session_id);
        } catch {
          // ignore detach failure
        }
      }
    }
  }
}
