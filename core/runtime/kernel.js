import { EventEmitter } from 'node:events';
import { ViceKitError, ERROR_CODES, assert } from '../errors.js';
import { canonicalJson, deepClone, getPath, hashObject, nowIso, shortId } from '../util.js';

/**
 * RuntimeKernel is the single in-process game/compat-layer state holder.
 *
 * It is deliberately independent from the transport: the same kernel backs the
 * deterministic Vodaka-semantics runtime used by tests and would be driven by
 * the live Runtime Agent bridge when attached to a real compatibility layer.
 *
 * Responsibilities:
 *  - per-kit resource state with monotonically increasing versions
 *  - API handler registry with read/write classification and permission names
 *  - config overrides, simulated memory regions, vtable slots, result
 *    interceptors and handler overrides used by the hotpatch engine
 *  - probe points and bounded metric samples for dynamic analysis
 */
export class RuntimeKernel extends EventEmitter {
  constructor({ runtimeId = shortId('rt'), launcher = 'Harness', profile = 'vodaka-series-s', clock = () => new Date() } = {}) {
    super();
    this.runtimeId = runtimeId;
    this.launcher = launcher;
    this.profile = profile;
    this.clock = clock;
    this.resources = new Map();
    this.handlers = new Map();
    this.overrides = new Map();
    this.interceptors = [];
    this.configDefaults = new Map();
    this.configOverrides = new Map();
    this.memoryRegions = new Map();
    this.vtableSlots = new Map();
    this.tickHooks = new Map();
    this.tickCount = 0;
    this.timeMs = 0;
    this.probeSink = null;
    this.callCounts = new Map();
    this.metricSamples = [];
    this.maxMetricSamples = 4000;
    this.callHistory = [];
    this.maxCallHistory = 2000;
  }

  // ---------------------------------------------------------------- resources
  registerResource(kit, initialState, { version = 1 } = {}) {
    assert(typeof kit === 'string' && kit.length > 0, ERROR_CODES.ARG, 'resource kit must be a non-empty string');
    if (this.resources.has(kit)) throw new ViceKitError(ERROR_CODES.CONFLICT, `resource already registered: ${kit}`);
    this.resources.set(kit, { state: initialState, version });
    return this.resources.get(kit);
  }

  hasResource(kit) {
    return this.resources.has(kit);
  }

  getResource(kit) {
    const res = this.resources.get(kit);
    if (!res) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `resource not found: ${kit}`);
    return res;
  }

  getState(kit) {
    return this.getResource(kit).state;
  }

  getVersion(kit) {
    return this.getResource(kit).version;
  }

  resourceVersions() {
    return Object.fromEntries([...this.resources.entries()].map(([kit, r]) => [kit, r.version]));
  }

  /** Atomically mutate a kit resource, bump its version and emit a change event. */
  mutate(kit, mutator, meta = {}) {
    const res = this.getResource(kit);
    const beforeVersion = res.version;
    const working = deepClone(res.state);
    const returned = mutator(working, res.version);
    const nextState = returned === undefined ? working : returned;
    res.state = nextState;
    res.version = beforeVersion + 1;
    const change = { kit, beforeVersion, version: res.version, meta, at: this.clock().toISOString() };
    this.emit('resource.changed', change);
    return { state: res.state, version: res.version, change };
  }

  /** Replace state without bumping version (used only by snapshot restore/hotpatch). */
  _restoreResource(kit, snapshot) {
    this.resources.set(kit, { state: deepClone(snapshot.state), version: snapshot.version });
  }

  // ----------------------------------------------------------------- handlers
  registerHandler(method, def) {
    assert(typeof method === 'string' && method.includes('.'), ERROR_CODES.ARG, `invalid method name: ${method}`);
    if (!def || typeof def.fn !== 'function') throw new ViceKitError(ERROR_CODES.ARG, `handler ${method} requires fn`);
    if (!['read', 'write'].includes(def.kind)) throw new ViceKitError(ERROR_CODES.ARG, `handler ${method} kind must be read|write`);
    if (this.handlers.has(method)) throw new ViceKitError(ERROR_CODES.CONFLICT, `handler already registered: ${method}`);
    const record = Object.freeze({
      method,
      kit: def.kit,
      kind: def.kind,
      permission: def.permission ?? `${def.kit}.${def.kind === 'read' ? 'read' : 'write'}`,
      fn: def.fn,
      description: def.description ?? '',
      args: def.args ?? [],
      timeout_ms: def.timeout_ms ?? 2000,
    });
    this.handlers.set(method, record);
    return record;
  }

  getHandler(method) {
    return this.handlers.get(method) ?? null;
  }

  listHandlers({ kit = null, kind = null } = {}) {
    return [...this.handlers.values()].filter((h) => (kit === null || h.kit === kit) && (kind === null || h.kind === kind));
  }

  /** Build the execution context passed to kit handlers. */
  _handlerContext(method, def, baseCtx = {}) {
    const kernel = this;
    const kit = def.kit;
    const traceId = baseCtx.trace_id ?? null;
    return {
      ...baseCtx,
      kernel,
      method,
      kit,
      trace_id: traceId,
      get state() {
        return kernel.getState(kit);
      },
      get version() {
        return kernel.getVersion(kit);
      },
      cfg(key) {
        return kernel.getConfig(kit, key);
      },
      mutate(mutator) {
        return kernel.mutate(kit, mutator, { source: method, trace_id: traceId, task_id: baseCtx.task_id ?? null }).state;
      },
      emit(point, data = {}) {
        kernel.emitProbe(`${kit}.${point}`, data, { method, trace_id: traceId });
      },
      metric(name, value, tags = {}) {
        kernel.recordMetric(`${kit}.${name}`, value, { method, trace_id: traceId, ...tags });
      },
    };
  }

  async _invokeHandler(method, args, baseCtx) {
    const def = this.handlers.get(method);
    if (!def) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `API method not found: ${method}`);
    const override = this.overrides.get(method);
    const fn = override ? override.fn : def.fn;
    const ctx = this._handlerContext(method, def, baseCtx);
    let result = await fn(ctx, args ?? {});
    for (const ic of [...this.interceptors]) {
      if (ic.kit !== def.kit) continue;
      if (ic.method !== method && ic.method !== '*') continue;
      result = await ic.fn(result, args ?? {}, ctx);
    }
    return result;
  }

  async call(method, args = {}, baseCtx = {}) {
    const started = Date.now();
    const result = await this._invokeHandler(method, args, baseCtx);
    const elapsedMs = Date.now() - started;
    this.callCounts.set(method, (this.callCounts.get(method) ?? 0) + 1);
    this.callHistory.push({ method, at: nowIso(), elapsedMs, trace_id: baseCtx.trace_id ?? null });
    if (this.callHistory.length > this.maxCallHistory) this.callHistory.splice(0, this.callHistory.length - this.maxCallHistory);
    this.emitProbe('runtime.call', { method, elapsedMs }, { method, trace_id: baseCtx.trace_id ?? null });
    return result;
  }

  // ------------------------------------------------------------------- config
  registerConfig(kit, defaults) {
    const current = this.configDefaults.get(kit) ?? {};
    this.configDefaults.set(kit, { ...current, ...deepClone(defaults) });
  }

  getConfigDefault(kit, key) {
    return getPath(this.configDefaults.get(kit), key);
  }

  getConfig(kit, key) {
    const overrideKey = `${kit}.${key}`;
    if (this.configOverrides.has(overrideKey)) return this.configOverrides.get(overrideKey).value;
    return getPath(this.configDefaults.get(kit), key);
  }

  setConfigOverride(kit, key, value, { patchId = null } = {}) {
    if (this.getConfigDefault(kit, key) === undefined) {
      throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown config key: ${kit}.${key}`);
    }
    const overrideKey = `${kit}.${key}`;
    const previous = this.configOverrides.get(overrideKey) ?? null;
    this.configOverrides.set(overrideKey, { value: deepClone(value), patchId });
    return { previous, applied: deepClone(value) };
  }

  clearConfigOverride(kit, key, { restore = undefined } = {}) {
    const overrideKey = `${kit}.${key}`;
    const had = this.configOverrides.has(overrideKey);
    this.configOverrides.delete(overrideKey);
    if (restore !== undefined && restore !== null) {
      this.configOverrides.set(overrideKey, { value: deepClone(restore.value ?? restore), patchId: restore.patchId ?? null });
    }
    return { had };
  }

  listConfigOverrides() {
    return [...this.configOverrides.entries()].map(([key, v]) => ({ key, value: deepClone(v.value), patchId: v.patchId }));
  }

  // ------------------------------------------------------------ handler hooks
  createHandlerOverride(method, fn, { patchId = null } = {}) {
    if (!this.handlers.has(method)) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown API method: ${method}`);
    if (this.overrides.has(method)) {
      throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, `handler ${method} already overridden by ${this.overrides.get(method).patchId}`);
    }
    this.overrides.set(method, { fn, patchId });
    return { previous: null };
  }

  removeHandlerOverride(method, { patchId = null } = {}) {
    const cur = this.overrides.get(method);
    if (!cur) return { had: false };
    if (patchId !== null && cur.patchId !== patchId) {
      throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, `override for ${method} belongs to ${cur.patchId}, not ${patchId}`);
    }
    this.overrides.delete(method);
    return { had: true };
  }

  addInterceptor({ kit, method = '*', fn, patchId = null }) {
    const item = { id: shortId('int'), kit, method, fn, patchId };
    this.interceptors.push(item);
    return item;
  }

  removeInterceptorsByPatch(patchId) {
    const before = this.interceptors.length;
    this.interceptors = this.interceptors.filter((ic) => ic.patchId !== patchId);
    return before - this.interceptors.length;
  }

  // ------------------------------------------------------------ memory/vtable
  registerMemoryRegion(id, { baseAddress = 0x10000000, bytes = 64, hex = null, name = id } = {}) {
    if (this.memoryRegions.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `memory region already registered: ${id}`);
    let buffer;
    if (hex) {
      buffer = Buffer.from(hex, 'hex');
    } else {
      buffer = Buffer.alloc(bytes);
      buffer.writeUInt32LE(baseAddress >>> 0, 0);
      if (bytes >= 8) buffer.writeUInt32LE(0, 4);
    }
    this.memoryRegions.set(id, { id, name, baseAddress, buffer, patchId: null });
    return this.getMemoryInfo(id);
  }

  getMemoryInfo(id) {
    const r = this.memoryRegions.get(id);
    if (!r) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown memory region: ${id}`);
    return { id: r.id, name: r.name, baseAddress: r.baseAddress, bytes: r.buffer.length, hex: r.buffer.toString('hex'), patchId: r.patchId };
  }

  readMemory(id, offset = 0, length = undefined) {
    const r = this.memoryRegions.get(id);
    if (!r) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown memory region: ${id}`);
    const len = length ?? r.buffer.length - offset;
    if (!Number.isInteger(offset) || offset < 0 || len < 0 || offset + len > r.buffer.length) {
      throw new ViceKitError(ERROR_CODES.PATCH_TARGET, 'memory read out of bounds', { id, offset, length: len });
    }
    return Buffer.from(r.buffer.subarray(offset, offset + len));
  }

  writeMemory(id, offset, bytes, { patchId = null, expect = null } = {}) {
    const r = this.memoryRegions.get(id);
    if (!r) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown memory region: ${id}`);
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!Number.isInteger(offset) || offset < 0 || offset + data.length > r.buffer.length) {
      throw new ViceKitError(ERROR_CODES.PATCH_TARGET, 'memory write out of bounds', { id, offset, length: data.length, size: r.buffer.length });
    }
    if (expect !== null) {
      const expected = Buffer.isBuffer(expect) ? expect : Buffer.from(expect);
      const current = r.buffer.subarray(offset, offset + expected.length);
      if (!current.equals(expected)) {
        throw new ViceKitError(ERROR_CODES.PATCH_PRECONDITION, 'memory bytes do not match expected original bytes', {
          id,
          offset,
          expected: expected.toString('hex'),
          actual: current.toString('hex'),
        });
      }
    }
    r.buffer.set(data, offset);
    r.patchId = patchId;
    return { id, offset, length: data.length };
  }

  registerVtable(slot, pointer) {
    if (this.vtableSlots.has(slot)) throw new ViceKitError(ERROR_CODES.CONFLICT, `vtable slot already registered: ${slot}`);
    this.vtableSlots.set(slot, { slot, pointer, patchId: null });
  }

  getVtable(slot) {
    const v = this.vtableSlots.get(slot);
    if (!v) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown vtable slot: ${slot}`);
    return { ...v };
  }

  setVtable(slot, pointer, { patchId = null } = {}) {
    const v = this.vtableSlots.get(slot);
    if (!v) throw new ViceKitError(ERROR_CODES.PATCH_TARGET, `unknown vtable slot: ${slot}`);
    const previous = v.pointer;
    v.pointer = pointer;
    v.patchId = patchId;
    return { previous };
  }

  // --------------------------------------------------------------- tick hooks
  registerTickHook(id, fn) {
    if (typeof fn !== 'function') throw new ViceKitError(ERROR_CODES.ARG, 'tick hook must be a function');
    this.tickHooks.set(id, fn);
  }

  removeTickHook(id) {
    return this.tickHooks.delete(id);
  }

  async tick(dtMs = 16.6667) {
    this.tickCount += 1;
    this.timeMs += dtMs;
    for (const [id, fn] of [...this.tickHooks.entries()]) {
      await fn({ dtMs, tick: this.tickCount, timeMs: this.timeMs, id });
    }
    this.emitProbe('runtime.tick', { tick: this.tickCount, timeMs: this.timeMs, dtMs });
    return { tick: this.tickCount, timeMs: this.timeMs, dtMs };
  }

  // ---------------------------------------------------------- probes & metrics
  setProbeSink(sink) {
    this.probeSink = typeof sink === 'function' ? sink : null;
  }

  emitProbe(point, data = {}, meta = {}) {
    if (this.probeSink) {
      try {
        this.probeSink(point, { ...data, _tick: this.tickCount, _meta: meta });
      } catch {
        // probes must never destabilise the game runtime
      }
    }
  }

  recordMetric(name, value, tags = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    this.metricSamples.push({ name, value, tags, tick: this.tickCount, at: nowIso() });
    if (this.metricSamples.length > this.maxMetricSamples) {
      this.metricSamples.splice(0, this.metricSamples.length - this.maxMetricSamples);
    }
  }

  getMetricSamples(name = null) {
    return name === null ? this.metricSamples.slice() : this.metricSamples.filter((s) => s.name === name);
  }

  getCallStats() {
    return Object.fromEntries([...this.callCounts.entries()].sort((a, b) => b[1] - a[1]));
  }

  // ------------------------------------------------------------ preconditions
  /**
   * Evaluate a declarative precondition such as:
   *   {resource:'phone', path:'ui.state', op:'eq', value:'home'}
   *   {config:'phone.renderBudgetMs', op:'lte', value:16}
   *   {path:'kit:phone.state.locked', op:'eq', value:false}
   */
  evalPrecondition(cond) {
    if (!cond || typeof cond !== 'object') throw new ViceKitError(ERROR_CODES.ARG, 'precondition must be an object');
    let actual;
    if (cond.resource !== undefined) {
      const res = this.getResource(cond.resource);
      actual = cond.path === 'version' ? res.version : getPath(res.state, cond.path);
    } else if (cond.config !== undefined) {
      const [kit, ...rest] = cond.config.split('.');
      actual = this.getConfig(kit, rest.join('.'));
    } else if (typeof cond.path === 'string' && cond.path.startsWith('kit:')) {
      const rest = cond.path.slice(4);
      const dot = rest.indexOf('.');
      const kit = dot === -1 ? rest : rest.slice(0, dot);
      const sub = dot === -1 ? '' : rest.slice(dot + 1);
      const res = this.getResource(kit);
      if (sub === 'version') actual = res.version;
      else actual = getPath(res.state, sub.startsWith('state.') ? sub.slice(6) : sub);
    } else if (typeof cond.path === 'string' && cond.path.startsWith('config:')) {
      const rest = cond.path.slice(7);
      const dot = rest.indexOf('.');
      actual = dot === -1 ? undefined : this.getConfig(rest.slice(0, dot), rest.slice(dot + 1));
    } else {
      actual = cond.actual;
    }

    const op = cond.op ?? 'eq';
    const expected = cond.value;
    switch (op) {
      case 'eq':
        return actual === expected;
      case 'ne':
        return actual !== expected;
      case 'gt':
        return actual > expected;
      case 'gte':
        return actual >= expected;
      case 'lt':
        return actual < expected;
      case 'lte':
        return actual <= expected;
      case 'truthy':
        return Boolean(actual);
      case 'falsy':
        return !actual;
      case 'exists':
        return actual !== undefined && actual !== null;
      case 'includes':
        return Array.isArray(actual) ? actual.includes(expected) : typeof actual === 'string' ? actual.includes(expected) : false;
      case 'deepEqual':
        return canonicalJson(actual) === canonicalJson(expected);
      default:
        throw new ViceKitError(ERROR_CODES.ARG, `unknown precondition op: ${op}`);
    }
  }

  checkPreconditions(preconditions = []) {
    const failures = [];
    for (const cond of preconditions) {
      let ok = false;
      let actual;
      try {
        ok = this.evalPrecondition(cond);
        actual = cond.actual ?? (cond.resource ? getPath(this.getResource(cond.resource).state, cond.path) : cond.path);
      } catch (err) {
        failures.push({ condition: cond, error: err.message });
        continue;
      }
      if (!ok) failures.push({ condition: cond, actual });
    }
    return { ok: failures.length === 0, failures };
  }

  hashState(kits = null) {
    const selected = kits ?? [...this.resources.keys()];
    const payload = {};
    for (const kit of selected) {
      const res = this.getResource(kit);
      payload[kit] = { version: res.version, state: res.state };
    }
    return hashObject(payload);
  }
}
