import { ViceKitError, ERROR_CODES, assert } from '../errors.js';
import { deepClone, nowIso, shortId } from '../util.js';

/**
 * ProbeRegistry registers read-only runtime probes. A probe subscribes to a
 * probe point emitted by the kernel/kits and stores a bounded ring of samples
 * tagged with event cursor and resource versions so downstream analysis can
 * prove whether state drifted between tasks.
 */
export class ProbeRegistry {
  constructor({ kernel, eventBus = null, clock = () => new Date(), maxProbes = 64, maxSamplesPerProbe = 2000 } = {}) {
    if (!kernel) throw new ViceKitError(ERROR_CODES.ARG, 'ProbeRegistry requires kernel');
    this.kernel = kernel;
    this.eventBus = eventBus;
    this.clock = clock;
    this.maxProbes = maxProbes;
    this.maxSamplesPerProbe = maxSamplesPerProbe;
    this.probes = new Map();
    this.totalSamples = 0;
    this.kernel.setProbeSink((point, data) => this._onProbe(point, data));
  }

  _onProbe(point, data) {
    for (const probe of this.probes.values()) {
      if (!this._matchesPoint(probe.point, point)) continue;
      if (probe.filter && !Object.entries(probe.filter).every(([k, v]) => data?.[k] === v)) continue;
      probe.samples.push({
        seq: ++probe.seq,
        point,
        tick: data?._tick ?? null,
        data: deepClone(data),
        timestamp: this.clock().toISOString(),
        cursor: this.eventBus ? this.eventBus.getCursor() : 0,
        versions: this.kernel.resourceVersions(),
      });
      if (probe.samples.length > probe.sample_limit) {
        const overflow = probe.samples.length - probe.sample_limit;
        probe.samples.splice(0, overflow);
        probe.dropped += overflow;
      }
      this.totalSamples += 1;
    }
  }

  _matchesPoint(pattern, point) {
    if (pattern === '*' || pattern === point) return true;
    if (pattern.endsWith('.*')) return point.startsWith(pattern.slice(0, -1));
    if (pattern.endsWith('*')) return point.startsWith(pattern.slice(0, -1));
    return false;
  }

  registerProbe({ probe_id = null, task_id = null, kit = null, point, filter = null, sample_limit = 500, trace_id = null, registered_by = 'system' } = {}) {
    assert(typeof point === 'string' && point.length > 0, ERROR_CODES.PROBE, 'probe point must be a non-empty string');
    if (this.probes.size >= this.maxProbes) throw new ViceKitError(ERROR_CODES.LIMIT, `probe limit reached (${this.maxProbes})`);
    const id = probe_id ?? shortId('probe');
    if (this.probes.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `probe already registered: ${id}`);
    const limit = Math.max(1, Math.min(Number(sample_limit) || 500, this.maxSamplesPerProbe));
    const probe = {
      probe_id: id,
      task_id,
      kit,
      point,
      filter: filter && typeof filter === 'object' ? deepClone(filter) : null,
      sample_limit: limit,
      trace_id,
      registered_by,
      cursor_at_register: this.eventBus ? this.eventBus.getCursor() : 0,
      versions_at_register: this.kernel.resourceVersions(),
      created_at: this.clock().toISOString(),
      seq: 0,
      samples: [],
      dropped: 0,
    };
    this.probes.set(id, probe);
    return this.describe(id);
  }

  unregisterProbe(probeId) {
    const probe = this.probes.get(probeId);
    if (!probe) throw new ViceKitError(ERROR_CODES.PROBE_NOT_FOUND, `probe not found: ${probeId}`);
    this.probes.delete(probeId);
    return { probe_id: probeId, sample_count: probe.samples.length, dropped: probe.dropped };
  }

  hasProbe(probeId) {
    return this.probes.has(probeId);
  }

  _require(probeId) {
    const probe = this.probes.get(probeId);
    if (!probe) throw new ViceKitError(ERROR_CODES.PROBE_NOT_FOUND, `probe not found: ${probeId}`);
    return probe;
  }

  describe(probeId) {
    const p = this._require(probeId);
    return {
      probe_id: p.probe_id,
      task_id: p.task_id,
      kit: p.kit,
      point: p.point,
      filter: p.filter,
      sample_limit: p.sample_limit,
      trace_id: p.trace_id,
      registered_by: p.registered_by,
      cursor_at_register: p.cursor_at_register,
      versions_at_register: p.versions_at_register,
      created_at: p.created_at,
      sample_count: p.samples.length,
      dropped: p.dropped,
    };
  }

  listProbes({ task_id = null } = {}) {
    return [...this.probes.keys()].filter((id) => task_id === null || this.probes.get(id).task_id === task_id).map((id) => this.describe(id));
  }

  getSamples(probeId, { fromCursor = null } = {}) {
    const p = this._require(probeId);
    return p.samples.filter((s) => fromCursor === null || s.cursor >= fromCursor).map((s) => deepClone(s));
  }

  /**
   * Extract a numeric series from probe samples. `extract` is either a data
   * field name or a dotted path.
   */
  series(probeId, extract = null) {
    const p = this._require(probeId);
    const values = [];
    for (const s of p.samples) {
      let v;
      if (extract === null) v = typeof s.data?.value === 'number' ? s.data.value : undefined;
      else if (extract === '_tick') v = s.tick;
      else v = String(extract).split('.').reduce((acc, k) => (acc === undefined || acc === null ? undefined : acc[k]), s.data);
      if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
    }
    return values;
  }

  clearSamples(probeId) {
    const p = this._require(probeId);
    p.samples = [];
    p.dropped = 0;
    return true;
  }

  /** Aggregate samples for hot-path analysis. */
  summarizeTask(taskId = null) {
    const probes = [...this.probes.values()].filter((p) => taskId === null || p.task_id === taskId);
    return {
      task_id: taskId,
      probes: probes.map((p) => {
        const numeric = {};
        for (const s of p.samples) {
          for (const [k, v] of Object.entries(s.data ?? {})) {
            if (typeof v === 'number' && Number.isFinite(v)) {
              numeric[k] ??= { count: 0, sum: 0, min: Infinity, max: -Infinity };
              const agg = numeric[k];
              agg.count += 1;
              agg.sum += v;
              agg.min = Math.min(agg.min, v);
              agg.max = Math.max(agg.max, v);
            }
          }
        }
        const metrics = Object.fromEntries(
          Object.entries(numeric).map(([k, a]) => [k, { count: a.count, avg: a.sum / a.count, min: a.min, max: a.max }]),
        );
        return { probe_id: p.probe_id, point: p.point, sample_count: p.samples.length, dropped: p.dropped, metrics };
      }),
    };
  }
}

export { nowIso };
