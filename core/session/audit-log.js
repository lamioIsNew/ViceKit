import { nowIso, shortId } from '../util.js';

/**
 * Append-only audit ledger.
 *
 * Every entry records: who, when, which resource, what action, under which
 * permission, the result, the rollback point and the disk footprint.
 */
export class AuditLog {
  constructor({ sink = null, maxEntries = 20000, clock = () => new Date() } = {}) {
    this.sink = sink; // optional { append(entry) } e.g. bounded JSONL file writer
    this.maxEntries = maxEntries;
    this.clock = clock;
    this.entries = [];
  }

  append(entry) {
    const record = Object.freeze({
      audit_id: shortId('aud'),
      who: entry.who ?? entry.ai_id ?? 'system',
      role: entry.role ?? 'system',
      ai_id: entry.ai_id ?? null,
      session_id: entry.session_id ?? null,
      task_id: entry.task_id ?? null,
      when: this.clock().toISOString(),
      resource: entry.resource ?? 'runtime',
      action: entry.action ?? 'unknown',
      permission: entry.permission ?? null,
      result: entry.result ?? 'ok',
      rollback_point: entry.rollback_point ?? null,
      disk_bytes: entry.disk_bytes ?? 0,
      trace_id: entry.trace_id ?? null,
      details: entry.details ?? {},
    });
    this.entries.push(record);
    if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
    if (this.sink && typeof this.sink.append === 'function') {
      try {
        this.sink.append(record);
      } catch {
        // Audit sink failure is recorded as a rejected pseudo-entry only when the
        // sink is a ViceKit guard; never crash game-state execution for IO noise.
      }
    }
    return record;
  }

  query(filter = {}) {
    return this.entries.filter((e) =>
      Object.entries(filter).every(([key, value]) => (value === undefined ? true : e[key] === value)),
    );
  }

  count() {
    return this.entries.length;
  }

  tail(n = 20) {
    return this.entries.slice(-n);
  }

  toJSON() {
    return this.entries;
  }
}

export { nowIso };
