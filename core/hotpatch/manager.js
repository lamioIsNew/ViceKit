import { ViceKitError, ERROR_CODES, assert, toErrorPayload } from '../errors.js';
import { canonicalJson, deepClone, getPath, hashObject, nowIso, sha256, shortId } from '../util.js';

export const PATCH_STATES = Object.freeze({
  DISCOVERED: 'DISCOVERED',
  ANALYZED: 'ANALYZED',
  PROPOSED: 'PROPOSED',
  APPROVED: 'APPROVED',
  SNAPSHOTTED: 'SNAPSHOTTED',
  APPLIED: 'APPLIED',
  VERIFYING: 'VERIFYING',
  SUCCEEDED: 'SUCCEEDED',
  ROLLED_BACK: 'ROLLED_BACK',
  FAILED: 'FAILED',
});

export const PATCH_TYPES = Object.freeze([
  'read_only_analysis',
  'function_hook',
  'memory_bytes',
  'vtable',
  'api_intercept',
  'script_inject',
  'config_hot',
]);

const ACTIVE_STATES = new Set([PATCH_STATES.APPLIED, PATCH_STATES.VERIFYING, PATCH_STATES.SUCCEEDED]);

function descriptorHashOf({ task_id, target, patch_type, original, patched, preconditions, verification_plan, rollback_plan, matrix_item_id, evidence_artifact_ids }) {
  return sha256(
    canonicalJson({ task_id, target, patch_type, original, patched, preconditions, verification_plan, rollback_plan, matrix_item_id, evidence_artifact_ids }),
  );
}

/**
 * HotpatchManager owns the patch lifecycle:
 * DISCOVERED -> ANALYZED -> PROPOSED -> APPROVED -> SNAPSHOTTED -> APPLIED ->
 * VERIFYING -> SUCCEEDED | ROLLED_BACK | FAILED.
 *
 * All changes target RuntimeKernel memory/state only. Nothing is written to
 * game files or launcher directories. Patches are idempotent, hot-unloadable
 * and never replayed across sessions.
 */
export class HotpatchManager {
  constructor({ kernel, snapshotStore, artifactStore = null, matrixRegistry = null, clock = () => new Date(), audit = null, eventBus = null, scriptInstaller = null, hooks = {}, diskGuard = null } = {}) {
    if (!kernel) throw new ViceKitError(ERROR_CODES.ARG, 'HotpatchManager requires kernel');
    if (!snapshotStore) throw new ViceKitError(ERROR_CODES.ARG, 'HotpatchManager requires snapshotStore');
    this.kernel = kernel;
    this.snapshotStore = snapshotStore;
    this.diskGuard = diskGuard;
    this.artifactStore = artifactStore;
    this.matrixRegistry = matrixRegistry;
    this.clock = clock;
    this.audit = audit;
    this.eventBus = eventBus;
    this.scriptInstaller = scriptInstaller;
    this.hooks = { ...hooks };
    this.records = new Map();
    this.sessionId = shortId('sess');
    this.maxRecords = 500;
  }

  registerHook(id, hook) {
    this.hooks[id] = hook;
  }

  _emit(topic, record, extra = {}) {
    if (this.eventBus) {
      this.eventBus.publish(topic, {
        resource: record?.target?.kit ?? 'hotpatch',
        version: this.kernel.resourceVersions()[record?.target?.kit] ?? 0,
        payload: { patch_id: record?.patch_id, state: record?.state, task_id: record?.task_id, ...extra },
        trace_id: extra.trace_id ?? null,
      });
    }
  }

  _audit(record, action, result = 'ok', details = {}) {
    if (!this.audit) return;
    try {
      this.audit.append({
        who: details.by ?? 'hotpatch-manager',
        role: 'hotpatcher',
        resource: record?.target?.kit ?? 'hotpatch',
        action: `hotpatch.${action}`,
        permission: 'hotpatch.apply',
        result,
        rollback_point: record?.snapshot_id ?? null,
        disk_bytes: details.disk_bytes ?? 0,
        trace_id: details.trace_id ?? null,
        task_id: record?.task_id ?? null,
        details: { patch_id: record?.patch_id, state: record?.state, ...details },
      });
    } catch {
      // audit must not break patch transitions
    }
  }

  _transition(record, next, details = {}) {
    record.state = next;
    record.updated_at = this.clock().toISOString();
    record.history.push({ state: next, at: record.updated_at, ...details });
    if (record.history.length > 64) record.history.shift();
  }

  _require(patchId) {
    const rec = this.records.get(patchId);
    if (!rec) throw new ViceKitError(ERROR_CODES.PATCH_NOT_FOUND, `patch not found: ${patchId}`);
    return rec;
  }

  /**
   * Bound record history without ever evicting a record that still owns kernel
   * state (snapshot/override/interceptor/vtable/tick hook). Terminal records are
   * removed oldest-first; if the history is full of protected records, reject
   * the new discovery instead of silently orphaning a live patch.
   */
  _pruneRecordsForNew() {
    const protectedStates = new Set([PATCH_STATES.APPROVED, PATCH_STATES.SNAPSHOTTED, PATCH_STATES.APPLIED, PATCH_STATES.VERIFYING, PATCH_STATES.SUCCEEDED]);
    while (this.records.size >= this.maxRecords) {
      let victim = null;
      for (const [id, rec] of this.records.entries()) {
        if (!protectedStates.has(rec.state)) {
          victim = id;
          break;
        }
      }
      if (victim === null) {
        throw new ViceKitError(ERROR_CODES.LIMIT, `hotpatch record limit reached (${this.maxRecords}) with active patches; roll back completed patches before discovering new ones`);
      }
      this.records.delete(victim);
    }
  }

  _stateError(record, expected, action) {
    return new ViceKitError(ERROR_CODES.PATCH_STATE, `cannot ${action} patch ${record.patch_id} in state ${record.state}; expected ${expected}`, {
      patch_id: record.patch_id,
      state: record.state,
      expected,
    });
  }

  publicRecord(record) {
    const { history, _applyResult, ...rest } = record;
    return deepClone({ ...rest, history: deepClone(history) });
  }

  // ------------------------------------------------------------- lifecycle
  discover({ task_id = null, target, patch_type, matrix_item_id, evidence_artifact_ids = [], patch_id = null, trace_id = null, permissions = [] } = {}) {
    assert(target && typeof target === 'object', ERROR_CODES.ARG, 'patch target is required');
    assert(typeof target.kit === 'string' && target.kit.length > 0, ERROR_CODES.ARG, 'patch target.kit is required');
    if (!PATCH_TYPES.includes(patch_type) || patch_type === 'read_only_analysis') {
      throw new ViceKitError(ERROR_CODES.ARG, `patch_type must be a writable patch type: ${PATCH_TYPES.filter((t) => t !== 'read_only_analysis').join(', ')}`);
    }
    if (typeof matrix_item_id !== 'string' || matrix_item_id.length === 0) {
      throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, 'patch candidates must declare matrix_item_id (no matrix-free speculative patches)');
    }
    const expectedPrefix = `${String(target.kit).toUpperCase()}-`;
    if (!new RegExp(`^${expectedPrefix}[A-Z]+-[0-9]{3}$`).test(matrix_item_id)) {
      throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `matrix_item_id '${matrix_item_id}' is not a valid matrix item id for kit ${target.kit}`);
    }
    if (this.matrixRegistry) {
      if (typeof this.matrixRegistry.has === 'function' && !this.matrixRegistry.has(matrix_item_id)) {
        throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `matrix item not found: ${matrix_item_id}`);
      }
      const item = this.matrixRegistry.get(matrix_item_id);
      if (!item) throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `matrix item not found: ${matrix_item_id}`);
      if (item.kit !== target.kit) throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `matrix item ${matrix_item_id} belongs to kit ${item.kit}, target kit is ${target.kit}`);
    }
    if (!Array.isArray(evidence_artifact_ids) || evidence_artifact_ids.length === 0) {
      throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, 'patch candidates require at least one dynamic-analysis evidence artifact');
    }
    if (!this.artifactStore) throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, 'artifact store is required to verify patch evidence');
    const evidenceTypes = new Set(['trace', 'baseline', 'performance_metrics', 'diff_report', 'hot_paths', 'hotpatch_evidence', 'call_graph', 'event_sequence', 'state_machine']);
    for (const id of evidence_artifact_ids) {
      if (!this.artifactStore.hasArtifact(id)) throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `evidence artifact not found: ${id}`);
      const art = this.artifactStore.getArtifact(id);
      if (!evidenceTypes.has(art.type)) {
        throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `artifact ${id} has type '${art.type}' which is not dynamic-analysis evidence`, { artifact_id: id, type: art.type });
      }
      const integrity = this.artifactStore.verifyArtifact(id);
      if (!integrity.valid) {
        throw new ViceKitError(ERROR_CODES.PATCH_EVIDENCE, `evidence artifact ${id} failed integrity verification: ${integrity.reason ?? 'hash mismatch'}`, { artifact_id: id, integrity });
      }
    }

    const id = patch_id ?? shortId('pat');
    if (this.records.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `patch already exists: ${id}`);
    const now = this.clock().toISOString();
    const record = {
      patch_id: id,
      task_id,
      target: deepClone(target),
      patch_type,
      matrix_item_id,
      evidence_artifact_ids: [...evidence_artifact_ids],
      permissions: Array.isArray(permissions) ? [...new Set(permissions)] : [],
      state: PATCH_STATES.DISCOVERED,
      created_at: now,
      updated_at: now,
      trace_id,
      description: '',
      original: null,
      patched: null,
      original_bytes: null,
      patched_bytes: null,
      original_pointer: null,
      patched_pointer: null,
      preconditions: [],
      verification_plan: [],
      rollback_plan: null,
      resource_versions: this.kernel.resourceVersions(),
      hash: null,
      idempotency_key: null,
      disk_budget: {},
      approved_by: null,
      approved_at: null,
      snapshot_id: null,
      applied_at: null,
      applied_hash: null,
      verified_at: null,
      rolled_back_at: null,
      rollback_reason: null,
      failure: null,
      verification: null,
      idempotent_replays: 0,
      history: [],
    };
    this._transition(record, PATCH_STATES.DISCOVERED, { trace_id });
    this._pruneRecordsForNew();
    this.records.set(id, record);
    this._audit(record, 'discover', 'ok', { trace_id, matrix_item_id, evidence_artifact_ids });
    this._emit('hotpatch.discovered', record, { trace_id });
    return this.publicRecord(record);
  }

  analyze(
    patchId,
    {
      original = {},
      patched = {},
      preconditions = [],
      verification_plan = [],
      rollback_plan = null,
      description = '',
      disk_budget = {},
      idempotency_key = null,
    } = {},
  ) {
    const record = this._require(patchId);
    if (record.state !== PATCH_STATES.DISCOVERED) throw this._stateError(record, PATCH_STATES.DISCOVERED, 'analyze');
    if (!Array.isArray(verification_plan) || verification_plan.length === 0) {
      throw new ViceKitError(ERROR_CODES.ARG, 'verification_plan must contain at least one check');
    }
    if (!rollback_plan || typeof rollback_plan !== 'object') {
      throw new ViceKitError(ERROR_CODES.ARG, 'rollback_plan is required');
    }
    if (!Array.isArray(preconditions)) throw new ViceKitError(ERROR_CODES.ARG, 'preconditions must be an array');
    record.original = deepClone(original);
    record.patched = deepClone(patched);
    record.preconditions = deepClone(preconditions);
    record.verification_plan = deepClone(verification_plan);
    record.rollback_plan = deepClone(rollback_plan);
    record.description = description;
    record.disk_budget = deepClone(disk_budget);
    record.idempotency_key = idempotency_key ?? `${record.target.kit}:${record.patch_type}:${record.matrix_item_id}`;
    record.resource_versions = this.kernel.resourceVersions();
    record.hash = descriptorHashOf(record);
    this._transition(record, PATCH_STATES.ANALYZED, { hash: record.hash });
    this._audit(record, 'analyze', 'ok');
    this._emit('hotpatch.analyzed', record);
    return this.publicRecord(record);
  }

  propose(patchId, { proposed_by = null } = {}) {
    const record = this._require(patchId);
    if (record.state !== PATCH_STATES.ANALYZED) throw this._stateError(record, PATCH_STATES.ANALYZED, 'propose');
    record.proposed_by = proposed_by;
    record.proposed_at = this.clock().toISOString();
    this._transition(record, PATCH_STATES.PROPOSED, { proposed_by });
    this._audit(record, 'propose', 'ok', { by: proposed_by });
    this._emit('hotpatch.proposed', record);
    return this.publicRecord(record);
  }

  approve(patchId, { approver = 'orchestrator', approval_note = '' } = {}) {
    const record = this._require(patchId);
    if (record.state !== PATCH_STATES.PROPOSED) throw this._stateError(record, PATCH_STATES.PROPOSED, 'approve');
    record.approved_by = approver;
    record.approved_at = this.clock().toISOString();
    record.approval_note = approval_note;
    this._transition(record, PATCH_STATES.APPROVED, { approver });
    this._audit(record, 'approve', 'ok', { by: approver });
    this._emit('hotpatch.approved', record);
    return this.publicRecord(record);
  }

  reject(patchId, { reason = 'rejected by approver', by = 'orchestrator' } = {}) {
    const record = this._require(patchId);
    if (record.state !== PATCH_STATES.PROPOSED) throw this._stateError(record, PATCH_STATES.PROPOSED, 'reject');
    record.failure = { code: ERROR_CODES.APPROVAL_REQUIRED, message: reason, rejected_by: by };
    this._transition(record, PATCH_STATES.FAILED, { reason, by });
    this._audit(record, 'reject', 'denied', { by, reason });
    this._emit('hotpatch.rejected', record, { reason });
    return this.publicRecord(record);
  }

  // ------------------------------------------------------------- snapshots
  _snapshotScope(record) {
    const scope = record.rollback_plan?.snapshot_scope;
    if (Array.isArray(scope) && scope.length > 0) return scope;
    return [record.target.kit];
  }

  _captureKernel(record) {
    const scopedKits = this._snapshotScope(record);
    const resources = {};
    for (const kit of scopedKits) {
      if (!this.kernel.hasResource(kit)) continue;
      const res = this.kernel.getResource(kit);
      resources[kit] = { state: deepClone(res.state), version: res.version };
    }
    if (Object.keys(resources).length === 0) {
      const res = this.kernel.getResource(record.target.kit);
      resources[record.target.kit] = { state: deepClone(res.state), version: res.version };
    }
    const memory = {};
    if (record.patch_type === 'memory_bytes' && record.target.region) {
      memory[record.target.region] = this.kernel.readMemory(record.target.region).toString('hex');
    }
    // Only capture the pieces this patch type can touch so rolling back one patch
    // never clobbers config/vtable/memory changes owned by another active patch.
    let config_patch = null;
    if (record.patch_type === 'config_hot' && record.target.key) {
      const key = `${record.target.kit}.${record.target.key}`;
      const existing = this.kernel.configOverrides.get(key);
      config_patch = { kit: record.target.kit, key: record.target.key, previous: existing ? { value: deepClone(existing.value), patchId: existing.patchId } : null };
    }
    const vtables = {};
    if (record.patch_type === 'vtable' && record.target.slot) {
      const v = this.kernel.vtableSlots.get(record.target.slot);
      if (v) vtables[record.target.slot] = { pointer: v.pointer, patchId: v.patchId };
    }
    return {
      resources,
      config_patch,
      memory,
      vtables,
      handler_override: record.patch_type === 'function_hook' && record.target.method ? { method: record.target.method, existed: this.kernel.overrides.has(record.target.method) } : null,
      created_at: this.clock().toISOString(),
    };
  }

  _restoreKernel(payload, patchId) {
    for (const [kit, snap] of Object.entries(payload.resources ?? {})) {
      this.kernel._restoreResource(kit, snap);
    }
    // Restore only the config key this patch could have overridden, and only when the
    // current override still belongs to this patch (never clobber a newer patch's override).
    if (payload.config_patch) {
      const { kit, key, previous } = payload.config_patch;
      const fullKey = `${kit}.${key}`;
      const current = this.kernel.configOverrides.get(fullKey);
      if (!current || current.patchId === patchId) {
        // If the override we would restore belonged to an earlier patch that has since been
        // rolled back, it is stale: fall back to the config default instead of resurrecting it.
        let target = previous;
        if (target && target.patchId && this.records?.get(target.patchId)?.state === PATCH_STATES.ROLLED_BACK) target = null;
        if (target === null) this.kernel.clearConfigOverride(kit, key);
        else this.kernel.setConfigOverride(kit, key, target.value, { patchId: target.patchId ?? null });
      }
    }
    for (const [region, hex] of Object.entries(payload.memory ?? {})) {
      const info = this.kernel.getMemoryInfo(region);
      if (Buffer.from(hex, 'hex').length !== info.bytes) {
        throw new ViceKitError(ERROR_CODES.ROLLBACK, `snapshot memory size mismatch for region ${region}`);
      }
      this.kernel.writeMemory(region, 0, Buffer.from(hex, 'hex'), { patchId: null });
      this.kernel.memoryRegions.get(region).patchId = null;
    }
    for (const [slot, v] of Object.entries(payload.vtables ?? {})) {
      const cur = this.kernel.vtableSlots.get(slot);
      if (cur) {
        cur.pointer = v.pointer;
        cur.patchId = v.patchId;
      }
    }
    this.kernel.removeInterceptorsByPatch(patchId);
    if (payload.handler_override?.existed === false) {
      const method = payload.handler_override.method;
      if (this.kernel.overrides.get(method)?.patchId === patchId) this.kernel.removeHandlerOverride(method, { patchId });
    }
    if (this.scriptInstaller?.uninstall) {
      try {
        this.scriptInstaller.uninstall(patchId);
      } catch {
        // best-effort removal; kernel tick hook removal is covered below
      }
    }
    this.kernel.removeTickHook(`patch:${patchId}`);
  }

  // --------------------------------------------------------------- applying
  _applyToKernel(record) {
    const { kernel } = this;
    const target = record.target ?? {};
    const type = record.patch_type;
    const original = record.original ?? {};
    const patched = record.patched ?? {};
    const patchId = record.patch_id;

    if (type === 'config_hot') {
      const key = target.key;
      const current = kernel.getConfig(target.kit, key);
      if (original.value !== undefined && canonicalJson(current) !== canonicalJson(original.value)) {
        throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, `config ${target.kit}.${key} is ${JSON.stringify(current)}, expected ${JSON.stringify(original.value)}`);
      }
      kernel.setConfigOverride(target.kit, key, patched.value, { patchId });
      return { target: 'config', kit: target.kit, key, original: original.value ?? current, patched: patched.value };
    }

    if (type === 'memory_bytes') {
      const region = target.region;
      const offset = target.offset ?? 0;
      const expected = Buffer.from(original.hex, 'hex');
      const data = Buffer.from(patched.hex, 'hex');
      if (expected.length === 0 || expected.length !== data.length) {
        throw new ViceKitError(ERROR_CODES.ARG, 'memory_bytes patch requires original.hex and patched.hex of equal non-zero length');
      }
      kernel.writeMemory(region, offset, data, { patchId, expect: expected });
      return { target: 'memory', region, offset, baseAddress: kernel.getMemoryInfo(region).baseAddress, length: data.length, original_bytes: original.hex, patched_bytes: patched.hex };
    }

    if (type === 'vtable') {
      const slot = target.slot;
      const cur = kernel.getVtable(slot);
      if (original.pointer !== undefined && cur.pointer !== original.pointer) {
        throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, `vtable slot ${slot} pointer is ${cur.pointer}, expected ${original.pointer}`);
      }
      if (typeof patched.pointer !== 'number') throw new ViceKitError(ERROR_CODES.ARG, 'vtable patch requires numeric patched.pointer');
      kernel.setVtable(slot, patched.pointer, { patchId });
      return { target: 'vtable', slot, original_pointer: cur.pointer, patched_pointer: patched.pointer, original: cur.pointer };
    }

    if (type === 'function_hook') {
      const method = target.method;
      const hook = this.hooks[target.hook ?? patched.hook];
      if (!hook || typeof hook.handler !== 'function') throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown function hook: ${target.hook ?? patched.hook}`);
      if (hook.target && hook.target !== method) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `hook ${target.hook} targets ${hook.target}, not ${method}`);
      const params = patched.params ?? {};
      kernel.createHandlerOverride(
        method,
        async (ctx, args) => hook.handler(ctx, args ?? {}, params, { kernel, patchId }),
        { patchId },
      );
      return { target: 'function_hook', method, hook: target.hook ?? patched.hook, params: deepClone(params) };
    }

    if (type === 'api_intercept') {
      const kit = target.kit;
      const method = target.method ?? '*';
      const mode = patched.mode ?? 'tag';
      const value = patched.value;
      const field = patched.field ?? null;
      if (!['set', 'scale', 'tag', 'override'].includes(mode)) throw new ViceKitError(ERROR_CODES.ARG, `unknown api_intercept mode: ${mode}`);
      if (mode === 'scale' && typeof patched.scale !== 'number') throw new ViceKitError(ERROR_CODES.ARG, 'api_intercept scale mode requires numeric scale');
      const ic = kernel.addInterceptor({
        kit,
        method,
        patchId,
        fn: async (result) => {
          if (mode === 'override') return value;
          if (mode === 'scale') {
            if (field && result && typeof result === 'object' && typeof result[field] === 'number') return { ...result, [field]: result[field] * patched.scale };
            if (typeof result === 'number') return result * patched.scale;
            return result;
          }
          if (result && typeof result === 'object' && !Array.isArray(result)) {
            return field ? { ...result, [field]: value } : { ...result, intercepted: value ?? true };
          }
          return result;
        },
      });
      return { target: 'api_intercept', kit, method, interceptor_id: ic.id, mode, field, value };
    }

    if (type === 'script_inject') {
      if (!this.scriptInstaller || typeof this.scriptInstaller.install !== 'function') {
        throw new ViceKitError(ERROR_CODES.PATCH_TARGET, 'script_inject requires a runtime script installer');
      }
      const handle = this.scriptInstaller.install({ patchId, target: deepClone(target), patched: deepClone(patched), record: this.publicRecord(record) });
      return { target: 'script_inject', handle };
    }

    throw new ViceKitError(ERROR_CODES.ARG, `unsupported patch_type: ${type}`);
  }

  _assertApplyWindow(record, { windowId = null, taskId = null } = {}) {
    if (typeof this.windowValidator !== 'function') {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, 'hotpatch apply requires an attached orchestrator write-window validator (fail closed)');
    }
    const verdict = this.windowValidator(record, { windowId, taskId });
    if (!verdict || verdict.ok !== true) {
      throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `write window rejected for patch ${record.patch_id}: ${verdict?.reason ?? 'not authorized'}`, {
        patch_id: record.patch_id,
        window_id: windowId,
        reason: verdict?.reason ?? 'not authorized',
      });
    }
  }

  async apply(patchId, { windowId = null, taskId = null } = {}) {
    const record = this._require(patchId);
    if (taskId !== null && record.task_id !== null && taskId !== record.task_id) {
      throw new ViceKitError(ERROR_CODES.PATCH_STATE, `patch ${patchId} belongs to task ${record.task_id}, not ${taskId}`);
    }

    // Idempotent: re-applying the identical descriptor to an active patch is a no-op,
    // but it still requires a currently valid write window.
    if (ACTIVE_STATES.has(record.state) && record.applied_hash === record.hash) {
      this._assertApplyWindow(record, { windowId, taskId });
      record.idempotent_replays += 1;
      this._audit(record, 'apply', 'idempotent', { by: 'hotpatch-manager', window_id: windowId });
      this._emit('hotpatch.apply_idempotent', record, { replays: record.idempotent_replays });
      return { ok: true, idempotent: true, state: record.state, patch: this.publicRecord(record) };
    }
    if (record.state !== PATCH_STATES.APPROVED) throw this._stateError(record, PATCH_STATES.APPROVED, 'apply');
    if (!record.approved_at) throw new ViceKitError(ERROR_CODES.APPROVAL_REQUIRED, `patch ${patchId} has no approval record`);
    this._assertApplyWindow(record, { windowId, taskId });

    // Preconditions.
    const pre = this.kernel.checkPreconditions(record.preconditions);
    if (!pre.ok) {
      record.failure = { code: ERROR_CODES.PATCH_PRECONDITION, message: 'preconditions failed', failures: pre.failures };
      this._transition(record, PATCH_STATES.FAILED, { reason: 'precondition_failed' });
      this._audit(record, 'apply', 'error', { by: 'hotpatch-manager', window_id: windowId, error: ERROR_CODES.PATCH_PRECONDITION });
      this._emit('hotpatch.failed', record, { error: ERROR_CODES.PATCH_PRECONDITION });
      throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, `patch ${patchId} preconditions failed`, { failures: pre.failures });
    }

    // Snapshot minimal scope (default in-memory; optional bounded spill).
    const scope = this._snapshotScope(record);
    const resourceVersions = Object.fromEntries(scope.filter((k) => this.kernel.hasResource(k)).map((k) => [k, this.kernel.getVersion(k)]));
    const payload = this._captureKernel(record);
    const spill = record.disk_budget?.spill_snapshot === true;
    const maxBytes = record.disk_budget?.max_snapshot_bytes ?? 128 * 1024;
    let snapshot;
    try {
      snapshot = this.snapshotStore.create({
        task_id: record.task_id,
        patch_id: record.patch_id,
        scope,
        resource_versions: resourceVersions,
        reason: `pre_apply:${record.patch_type}:${record.matrix_item_id}`,
        restore_semantics: 'restore_scoped_resources_versions_config_memory_vtable_and_unload_patch',
        payload,
        diskGuard: this.diskGuard ?? null,
        spill,
        maxBytes,
      });
      record.snapshot_id = snapshot.snapshot_id;
      this._transition(record, PATCH_STATES.SNAPSHOTTED, { snapshot_id: snapshot.snapshot_id, persisted: snapshot.persisted, size: snapshot.size });
    } catch (err) {
      record.failure = { code: err.code ?? ERROR_CODES.SNAPSHOT_DENIED, message: err.message };
      this._transition(record, PATCH_STATES.FAILED, { reason: 'snapshot_failed' });
      this._audit(record, 'snapshot', 'error', { error: record.failure.code, by: 'hotpatch-manager' });
      this._emit('hotpatch.failed', record, { error: record.failure.code });
      throw err;
    }

    try {
      const applied = this._applyToKernel(record);
      // script_inject installs its sandbox VM asynchronously; wait for init+load to succeed
      // before reporting the patch as APPLIED (a bad script fails the apply and rolls back).
      if (applied.handle && applied.handle.ready) await applied.handle.ready;
      record._applyResult = applied;
      if (applied.original_bytes !== undefined) {
        record.original_bytes = applied.original_bytes;
        record.patched_bytes = applied.patched_bytes;
      }
      if (applied.original_pointer !== undefined) {
        record.original_pointer = applied.original_pointer;
        record.patched_pointer = applied.patched_pointer;
      }
      record.applied_at = this.clock().toISOString();
      record.applied_hash = record.hash;
      record.resource_versions_after = this.kernel.resourceVersions();
      this._transition(record, PATCH_STATES.APPLIED, { window_id: windowId });
      this._audit(record, 'apply', 'ok', { by: 'hotpatch-manager', window_id: windowId, disk_bytes: snapshot.persisted ? snapshot.stored_size : 0 });
      this._emit('hotpatch.applied', record, { window_id: windowId, snapshot_id: snapshot.snapshot_id });
      return { ok: true, idempotent: false, state: record.state, patch: this.publicRecord(record), snapshot };
    } catch (err) {
      // Restore immediately on failed application so no partial patch survives, then
      // discard the snapshot handle so a FAILED patch can never replay this stale
      // snapshot over later legitimate state changes.
      const code = err.code ?? ERROR_CODES.PATCH_FAILED;
      let restored = false;
      try {
        this._restoreKernel(payload, record.patch_id);
        restored = true;
        record.rollback_reason = `apply_failed:${code}`;
        record.rolled_back_at = this.clock().toISOString();
        this.snapshotStore.remove(snapshot.snapshot_id);
      } catch (restoreErr) {
        record.rollback_reason = `apply_failed_and_restore_failed:${restoreErr.message}`;
      }
      // Only keep snapshot_id if restoration itself failed (allows manual recovery attempt).
      if (restored) record.snapshot_id = null;
      record.failure = { code, message: err.message, details: err.details ?? {}, restored, restore_failed: !restored };
      this._transition(record, PATCH_STATES.FAILED, { reason: 'apply_failed', error: code, restored });
      this._audit(record, 'apply', 'error', { by: 'hotpatch-manager', window_id: windowId, error: code });
      this._emit('hotpatch.failed', record, { error: code, restored });
      if (err instanceof ViceKitError) throw err;
      throw new ViceKitError(code, err?.message ?? 'hotpatch apply failed', { patch_id: patchId, cause: err?.message ?? String(err), restored });
    }
  }

  // ------------------------------------------------------------ verification
  _evalVerification(record, { passed = null, metrics = {}, checks = {}, errors = [] } = {}) {
    const failures = [];
    if (passed === false) failures.push({ check: 'explicit_passed', message: 'caller reported verification failure' });
    if (Array.isArray(errors) && errors.length > 0) failures.push({ check: 'errors', message: 'runtime errors observed', count: errors.length });
    for (const item of record.verification_plan ?? []) {
      const type = item.type ?? 'custom';
      if (type === 'no_errors') {
        if (Array.isArray(errors) && errors.length > 0) failures.push({ check: item, actual: errors.length });
      } else if (type === 'custom') {
        const name = item.name ?? 'custom';
        if (checks[name] !== true) failures.push({ check: item, actual: checks[name] });
      } else if (type === 'passed') {
        if (passed !== true) failures.push({ check: item, actual: passed });
      } else if (type === 'metric_lte' || type === 'metric_gte' || type === 'metric_lt' || type === 'metric_gt') {
        const actual = getPath(metrics, item.metric);
        if (typeof actual !== 'number') {
          failures.push({ check: item, error: `metric missing: ${item.metric}` });
        } else {
          const ok = type === 'metric_lte' ? actual <= item.value : type === 'metric_gte' ? actual >= item.value : type === 'metric_lt' ? actual < item.value : actual > item.value;
          if (!ok) failures.push({ check: item, metric: item.metric, actual, expected: item.value });
        }
      } else if (type === 'state_equals') {
        const actual = getPath(this.kernel.getResource(item.resource).state, item.path);
        if (canonicalJson(actual) !== canonicalJson(item.value)) failures.push({ check: item, actual, expected: item.value });
      } else if (type === 'resource_version_gte') {
        const actual = this.kernel.getVersion(item.resource);
        if (actual < item.value) failures.push({ check: item, actual, expected: item.value });
      } else {
        failures.push({ check: item, error: `unknown verification check type: ${type}` });
      }
    }
    return failures;
  }

  async verify(patchId, { passed = null, metrics = {}, checks = {}, errors = [], verify_task_id = null } = {}) {
    const record = this._require(patchId);
    if (record.state !== PATCH_STATES.APPLIED) throw this._stateError(record, PATCH_STATES.APPLIED, 'verify');
    if (verify_task_id !== null && record.task_id !== null && verify_task_id !== record.task_id) {
      throw new ViceKitError(ERROR_CODES.PATCH_STATE, `patch ${patchId} belongs to task ${record.task_id}, not ${verify_task_id}`);
    }
    this._transition(record, PATCH_STATES.VERIFYING, {});
    let failures;
    try {
      failures = this._evalVerification(record, { passed, metrics, checks, errors });
    } catch (err) {
      // Malformed verification input must not strand the patch in VERIFYING.
      this._transition(record, PATCH_STATES.APPLIED, { reason: 'verification_error' });
      throw err;
    }
    record.verification = { at: this.clock().toISOString(), passed: failures.length === 0, failures, metrics: deepClone(metrics), checks: deepClone(checks) };
    if (failures.length === 0) {
      record.verified_at = this.clock().toISOString();
      this._transition(record, PATCH_STATES.SUCCEEDED, { verification: 'passed' });
      this._audit(record, 'verify', 'ok');
      this._emit('hotpatch.succeeded', record, { snapshot_id: record.snapshot_id });
      return { ok: true, state: record.state, failures: [], patch: this.publicRecord(record) };
    }
    // Verification failed -> automatic rollback using the pre-apply snapshot.
    await this.rollback(patchId, `verification_failed:${failures.length}`, { by: 'verifier' });
    record.failure = { code: ERROR_CODES.PATCH_VERIFY, message: 'verification failed', failures };
    this._audit(record, 'verify', 'error', { error: ERROR_CODES.PATCH_VERIFY });
    return { ok: false, state: record.state, rolledBack: true, failures, patch: this.publicRecord(record) };
  }

  // ---------------------------------------------------------------- rollback
  async rollback(patchId, reason = 'manual_rollback', { by = 'system' } = {}) {
    const record = this._require(patchId);
    if (record.state === PATCH_STATES.ROLLED_BACK) {
      return { ok: true, idempotent: true, state: record.state, patch: this.publicRecord(record) };
    }
    const rollbackable = ACTIVE_STATES.has(record.state) || (record.state === PATCH_STATES.FAILED && record.failure?.restore_failed === true);
    if (!rollbackable || !record.snapshot_id) {
      throw this._stateError(record, [PATCH_STATES.APPLIED, PATCH_STATES.VERIFYING, PATCH_STATES.SUCCEEDED], 'rollback');
    }
    const snapshot = this.snapshotStore.describe(record.snapshot_id);
    const payload = this.snapshotStore.getPayload(record.snapshot_id);
    this._restoreKernel(payload, record.patch_id);
    record.rollback_reason = reason;
    record.rolled_back_at = this.clock().toISOString();
    record.resource_versions_after = this.kernel.resourceVersions();
    this._transition(record, PATCH_STATES.ROLLED_BACK, { reason, by });
    this._audit(record, 'rollback', 'ok', { by, reason, rollback_point: record.snapshot_id, disk_bytes: 0 });
    this._emit('hotpatch.rolled_back', record, { reason, snapshot_id: snapshot.snapshot_id, restored_versions: snapshot.resource_versions });
    return { ok: true, idempotent: false, state: record.state, restored_versions: snapshot.resource_versions, patch: this.publicRecord(record) };
  }

  /** Hot-unload is an alias of rollback for an applied/verified patch. */
  async hotUnload(patchId, reason = 'hot_unload') {
    return this.rollback(patchId, reason, { by: 'hot-unloader' });
  }

  /**
   * Simulates crash/session recovery. Memory patches vanish with the process;
   * if the kernel is still alive (same-process fault isolation) restore every
   * active patch in reverse application order. Never replays patches.
   */
  async recoverAfterCrash(reason = 'crash_recovery') {
    const active = [...this.records.values()].filter((r) => ACTIVE_STATES.has(r.state) && r.snapshot_id);
    const results = [];
    for (const record of active.reverse()) {
      try {
        await this.rollback(record.patch_id, reason, { by: 'crash-recovery' });
        results.push({ patch_id: record.patch_id, state: record.state, ok: true });
      } catch (err) {
        results.push({ patch_id: record.patch_id, state: record.state, ok: false, error: toErrorPayload(err) });
      }
    }
    return { reason, rolledBack: results.length, results };
  }

  /** End the current hotpatch session: active patches are rolled back and never replayed. */
  async endSession(reason = 'session_end') {
    const summary = await this.recoverAfterCrash(reason);
    this.sessionId = shortId('sess');
    return summary;
  }

  /** Export only descriptors + terminal states. No active memory patch is persisted. */
  exportLedger() {
    return {
      schema_version: '1.0',
      session_id: this.sessionId,
      exported_at: this.clock().toISOString(),
      patches: [...this.records.values()].map((r) => {
        const p = this.publicRecord(r);
        return { ...p, state: PATCH_STATES.ROLLED_BACK, active: false, replay_blocked: true };
      }),
    };
  }

  /**
   * Import a previous session ledger for audit/review. Imported patches are
   * terminal (ROLLED_BACK) and can never be applied without a new
   * discover -> analyze -> propose -> approve cycle.
   */
  importLedger(ledger) {
    assert(ledger && Array.isArray(ledger.patches), ERROR_CODES.ARG, 'invalid patch ledger');
    // Validate the whole ledger first so a conflicting/malformed entry cannot partially
    // overwrite live records or orphan kernel patches.
    const seenIncoming = new Set();
    for (const p of ledger.patches) {
      if (!p || typeof p !== 'object' || typeof p.patch_id !== 'string' || !p.target || typeof p.target !== 'object' || typeof p.patch_type !== 'string') {
        throw new ViceKitError(ERROR_CODES.ARG, 'invalid patch ledger entry: patch_id, target and patch_type are required');
      }
      if (seenIncoming.has(p.patch_id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `duplicate patch_id in ledger: ${p.patch_id}`);
      seenIncoming.add(p.patch_id);
      const existing = this.records.get(p.patch_id);
      if (existing) {
        throw new ViceKitError(ERROR_CODES.CONFLICT, `cannot import ledger: patch_id '${p.patch_id}' already exists in state ${existing.state}; refusing to overwrite live/known patch`, {
          patch_id: p.patch_id,
          existing_state: existing.state,
        });
      }
    }
    let imported = 0;
    for (const p of ledger.patches) {
      this._pruneRecordsForNew();
      const record = {
        ...deepClone(p),
        state: PATCH_STATES.ROLLED_BACK,
        active: false,
        replay_blocked: true,
        imported_from_session: ledger.session_id ?? null,
        snapshot_id: null,
        applied_at: null,
        applied_hash: null,
        rolled_back_at: this.clock().toISOString(),
        rollback_reason: 'imported_from_previous_session_no_replay',
        failure: null,
        history: [...(p.history ?? []), { state: PATCH_STATES.ROLLED_BACK, at: this.clock().toISOString(), reason: 'imported_no_replay' }],
      };
      this.records.set(record.patch_id, record);
      imported++;
    }
    return { imported, replayed: 0 };
  }

  listPatches({ state = null, task_id = null } = {}) {
    return [...this.records.values()]
      .filter((r) => (state === null || r.state === state) && (task_id === null || r.task_id === task_id))
      .map((r) => this.publicRecord(r));
  }

  getPatch(patchId) {
    return this.publicRecord(this._require(patchId));
  }

  get activePatches() {
    return [...this.records.values()].filter((r) => ACTIVE_STATES.has(r.state)).map((r) => this.publicRecord(r));
  }
}
