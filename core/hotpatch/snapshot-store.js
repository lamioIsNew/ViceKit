import { ViceKitError, ERROR_CODES, assert } from '../errors.js';
import { canonicalJson, deepClone, nowIso, sha256, shortId } from '../util.js';

/**
 * SnapshotStore keeps minimal, resource-scoped rollback snapshots in memory by
 * default. Optional disk spill is compressed and strictly capped; full memory
 * dumps are refused by DiskGuard before anything is written.
 */
export class SnapshotStore {
  constructor({ clock = () => new Date(), maxSnapshots = 256 } = {}) {
    this.clock = clock;
    this.maxSnapshots = maxSnapshots;
    this.records = new Map();
  }

  create({
    task_id = null,
    patch_id = null,
    scope = [],
    resource_versions = {},
    reason = 'pre_write_snapshot',
    restore_semantics = 'restore_scoped_state_and_versions',
    payload,
    diskGuard = null,
    spill = false,
    maxBytes = 128 * 1024,
  } = {}) {
    assert(payload !== undefined, ERROR_CODES.SNAPSHOT_DENIED, 'snapshot requires a minimal payload');
    if (this.records.size >= this.maxSnapshots) {
      throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, `snapshot store is full (${this.maxSnapshots}); refusing to evict snapshots that active patches may still need`);
    }
    // Never allow a caller to raise the configured DiskGuard snapshot ceiling.
    const guardCap = diskGuard?.budget?.maxSnapshotBytes;
    const effectiveMax = Math.min(maxBytes, Number.isFinite(guardCap) ? guardCap : maxBytes);
    if (effectiveMax <= 0) throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, 'snapshot maxBytes must be positive');
    const snapshotId = shortId('snap');
    const json = canonicalJson(payload);
    const raw = Buffer.from(json, 'utf8');
    if (raw.length > effectiveMax * 8) {
      throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, `minimal snapshot exceeds hard memory cap (${raw.length} > ${effectiveMax * 8} bytes)`, {
        bytes: raw.length,
        maxBytes: effectiveMax,
      });
    }
    const metadata = {
      snapshot_id: snapshotId,
      task_id,
      patch_id,
      scope: Array.isArray(scope) ? [...scope] : [scope],
      resource_versions: deepClone(resource_versions),
      created_at: this.clock().toISOString(),
      reason,
      restore_semantics,
      persisted: false,
      size: raw.length,
      stored_size: raw.length,
      sha256: sha256(raw),
      storage_uri: null,
    };
    if (spill) {
      if (!diskGuard) throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, 'snapshot spill requested without a DiskGuard');
      if (raw.length > effectiveMax) {
        throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, `minimal snapshot exceeds spill limit (${raw.length} > ${effectiveMax} bytes); refusing unbounded dump`, {
          bytes: raw.length,
          maxBytes: effectiveMax,
        });
      }
      const stored = diskGuard.write('snapshots', `snap-${snapshotId}.json`, raw, {
        compress: 'gzip',
        meta: { scope: 'minimal-snapshot', fullDump: false },
      });
      if (stored.bytes > effectiveMax) {
        diskGuard.delete('snapshots', stored.name);
        throw new ViceKitError(ERROR_CODES.SNAPSHOT_DENIED, `compressed snapshot exceeds spill limit (${stored.bytes} > ${effectiveMax} bytes)`, {
          bytes: stored.bytes,
          maxBytes: effectiveMax,
        });
      }
      metadata.persisted = true;
      metadata.stored_size = stored.bytes;
      metadata.storage_uri = `snapshot://snapshots/${stored.name}`;
      metadata._storedName = stored.name;
    }
    this.records.set(snapshotId, { metadata, payload: deepClone(payload), diskGuard });
    return this.describe(snapshotId);
  }

  _require(snapshotId) {
    const rec = this.records.get(snapshotId);
    if (!rec) throw new ViceKitError(ERROR_CODES.ROLLBACK, `snapshot not found: ${snapshotId}`);
    return rec;
  }

  describe(snapshotId) {
    const rec = this._require(snapshotId);
    const { _storedName, ...pub } = rec.metadata;
    return deepClone(pub);
  }

  getPayload(snapshotId) {
    return deepClone(this._require(snapshotId).payload);
  }

  list() {
    return [...this.records.keys()].map((id) => this.describe(id));
  }

  remove(snapshotId) {
    const rec = this.records.get(snapshotId);
    if (!rec) return false;
    this.records.delete(snapshotId);
    if (rec.metadata.persisted && rec.metadata._storedName && rec.diskGuard) {
      try {
        rec.diskGuard.delete('snapshots', rec.metadata._storedName);
      } catch {
        // best-effort cleanup of spilled snapshot file
      }
    }
    return true;
  }

  get size() {
    return this.records.size;
  }
}

export { nowIso };
