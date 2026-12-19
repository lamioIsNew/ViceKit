import { ViceKitError, ERROR_CODES, assert } from '../errors.js';
import { canonicalJson, deepClone, nowIso, sha256, shortId } from '../util.js';

const ARTIFACT_TYPES = new Set([
  'call_graph',
  'hot_paths',
  'state_machine',
  'event_sequence',
  'performance_metrics',
  'diff_report',
  'patch_description',
  'repro_steps',
  'trace',
  'baseline',
  'checkpoint',
  'hotpatch_evidence',
  'coverage_report',
  'other',
]);

/**
 * ArtifactStore writes bounded, compressed artifacts through DiskGuard and
 * keeps only metadata in memory. `storage_uri` is logical and never contains an
 * absolute host path.
 */
export class ArtifactStore {
  constructor({ diskGuard, eventBus = null, audit = null, clock = () => new Date(), maxArtifacts = 500 } = {}) {
    if (!diskGuard) throw new ViceKitError(ERROR_CODES.ARG, 'ArtifactStore requires diskGuard');
    this.diskGuard = diskGuard;
    this.eventBus = eventBus;
    this.audit = audit;
    this.clock = clock;
    this.maxArtifacts = maxArtifacts;
    this.artifacts = new Map();
  }

  _public(record) {
    const { storedName, ...pub } = record;
    return deepClone(pub);
  }

  writeArtifact({
    artifact_id = null,
    task_id = null,
    type = 'other',
    schema_version = '1.0',
    resource_versions = {},
    data,
    retention = 'session',
    trace_id = null,
    name = null,
    compress = 'gzip',
  } = {}) {
    assert(ARTIFACT_TYPES.has(type), ERROR_CODES.ARTIFACT, `unknown artifact type: ${type}`);
    assert(data !== undefined, ERROR_CODES.ARTIFACT, 'artifact requires data');
    const id = artifact_id ?? shortId('art');
    if (this.artifacts.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `artifact already exists: ${id}`);
    const json = canonicalJson({ artifact_id: id, task_id, type, schema_version, resource_versions, data });
    const raw = Buffer.from(json + '\n', 'utf8');
    const hash = sha256(raw);
    const fileName = name ?? `${type}-${id}.json`;
    let stored;
    try {
      stored = this.diskGuard.write('artifacts', fileName, raw, {
        compress,
        meta: { artifactType: type, taskId: task_id, scope: 'artifact' },
      });
    } catch (err) {
      if (err instanceof ViceKitError) throw err;
      throw new ViceKitError(ERROR_CODES.ARTIFACT, `failed to persist artifact: ${err.message}`);
    }
    const record = {
      artifact_id: id,
      task_id,
      type,
      schema_version,
      resource_versions: deepClone(resource_versions),
      created_at: this.clock().toISOString(),
      hash,
      storage_uri: `artifact://artifacts/${stored.name}`,
      size: raw.length,
      stored_size: stored.bytes,
      compression: stored.compressed ? 'gzip' : 'none',
      retention,
      trace_id,
      storedName: stored.name,
    };
    this.artifacts.set(id, record);
    while (this.artifacts.size > this.maxArtifacts) {
      const oldest = this.artifacts.keys().next().value;
      this.artifacts.delete(oldest);
    }
    if (this.eventBus) {
      this.eventBus.publish('artifact.published', {
        resource: 'artifacts',
        version: this.artifacts.size,
        payload: { artifact_id: id, task_id, type, hash, size: raw.length, storage_uri: record.storage_uri },
        trace_id,
      });
    }
    if (this.audit) {
      this.audit.append({
        who: trace_id ? 'runtime' : 'system',
        resource: 'artifacts',
        action: 'artifact.write',
        permission: 'artifact.write',
        result: 'ok',
        rollback_point: null,
        disk_bytes: stored.bytes,
        trace_id,
        details: { artifact_id: id, task_id, type, size: raw.length, hash },
      });
    }
    return this._public(record);
  }

  hasArtifact(artifactId) {
    return this.artifacts.has(artifactId);
  }

  getArtifact(artifactId) {
    const rec = this.artifacts.get(artifactId);
    if (!rec) throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `artifact not found: ${artifactId}`);
    return this._public(rec);
  }

  readArtifact(artifactId) {
    const rec = this.artifacts.get(artifactId);
    if (!rec) throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `artifact not found: ${artifactId}`);
    if (!this.diskGuard.has('artifacts', rec.storedName)) {
      throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `artifact payload was rotated or removed from disk: ${artifactId}`);
    }
    const raw = this.diskGuard.read('artifacts', rec.storedName);
    const hash = sha256(raw);
    if (hash !== rec.hash) {
      throw new ViceKitError(ERROR_CODES.ARTIFACT_HASH, `artifact hash mismatch for ${artifactId}`, { expected: rec.hash, actual: hash });
    }
    return { ...this._public(rec), data: JSON.parse(raw.toString('utf8')).data };
  }

  verifyArtifact(artifactId) {
    const rec = this.artifacts.get(artifactId);
    if (!rec) throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `artifact not found: ${artifactId}`);
    if (!this.diskGuard.has('artifacts', rec.storedName)) return { artifact_id: artifactId, valid: false, reason: 'missing_on_disk' };
    const raw = this.diskGuard.read('artifacts', rec.storedName);
    const actual = sha256(raw);
    return { artifact_id: artifactId, valid: actual === rec.hash, expected: rec.hash, actual, size: raw.length };
  }

  listArtifacts({ task_id = undefined, type = undefined } = {}) {
    return [...this.artifacts.values()]
      .filter((a) => (task_id === undefined || a.task_id === task_id) && (type === undefined || a.type === type))
      .map((a) => this._public(a));
  }

  removeArtifact(artifactId) {
    const rec = this.artifacts.get(artifactId);
    if (!rec) return false;
    this.diskGuard.delete('artifacts', rec.storedName);
    this.artifacts.delete(artifactId);
    return true;
  }
}
