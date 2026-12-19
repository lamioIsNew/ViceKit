import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { nowIso, sha256, shortId } from '../util.js';

export const DEFAULT_DISK_BUDGET = Object.freeze({
  totalBytes: 8 * 1024 * 1024,
  categoryBytes: Object.freeze({
    artifacts: 3 * 1024 * 1024,
    traces: 2 * 1024 * 1024,
    snapshots: 1 * 1024 * 1024,
    logs: 1 * 1024 * 1024,
    ledger: 512 * 1024,
  }),
  maxArtifactBytes: 512 * 1024,
  maxSnapshotBytes: 128 * 1024,
  maxTraceBytes: 512 * 1024,
  maxLogFileBytes: 128 * 1024,
  maxLogFiles: 3,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  spillSnapshots: false,
});

const KINDS = new Set(['artifacts', 'traces', 'snapshots', 'logs', 'ledger']);

function normalizeName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 180) {
    throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'disk artifact name must be 1..180 characters');
  }
  if (name.includes('\0') || name.includes('\\')) {
    throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'disk artifact name contains forbidden characters');
  }
  const normalized = path.posix.normalize(name);
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../') || normalized.split('/').includes('..')) {
    throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'disk artifact name escapes the base directory');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(normalized)) {
    throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'disk artifact name contains unsupported characters');
  }
  return normalized;
}

/**
 * DiskGuard owns every byte ViceKit persists. Default budget is intentionally
 * tiny (8 MiB). It enforces per-category and overall ceilings, rotates old
 * files, compresses artifacts, and refuses full memory dumps.
 */
export class DiskGuard {
  constructor({ rootDir, budget = {}, clock = () => new Date() } = {}) {
    if (!rootDir) throw new ViceKitError(ERROR_CODES.ARG, 'DiskGuard requires rootDir');
    this.rootDir = path.resolve(rootDir);
    this.clock = clock;
    this.budget = {
      ...DEFAULT_DISK_BUDGET,
      ...budget,
      categoryBytes: { ...DEFAULT_DISK_BUDGET.categoryBytes, ...(budget.categoryBytes ?? {}) },
    };
    const categorySum = Object.values(this.budget.categoryBytes).reduce((a, b) => a + b, 0);
    if (categorySum > this.budget.totalBytes) {
      throw new ViceKitError(ERROR_CODES.ARG, `category budgets (${categorySum}) exceed total disk budget (${this.budget.totalBytes})`);
    }
    this.lockDepth = 0;
  }

  _dir(kind) {
    return path.join(this.rootDir, kind);
  }

  ensureRoot() {
    fs.mkdirSync(this.rootDir, { recursive: true });
    for (const kind of KINDS) fs.mkdirSync(this._dir(kind), { recursive: true });
  }

  _files(kind) {
    const dir = this._dir(kind);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(dir, entry.name);
      const st = fs.statSync(full);
      out.push({ name: entry.name, path: full, bytes: st.size, mtimeMs: st.mtimeMs });
    }
    return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  }

  _usage() {
    const perKind = {};
    let total = 0;
    for (const kind of KINDS) {
      const bytes = this._files(kind).reduce((sum, f) => sum + f.bytes, 0);
      perKind[kind] = bytes;
      total += bytes;
    }
    return { totalBytes: total, perKind };
  }

  status() {
    this.ensureRoot();
    const usage = this._usage();
    return {
      root: this.rootDir,
      budget: this.budget,
      usedBytes: usage.totalBytes,
      freeBytes: Math.max(0, this.budget.totalBytes - usage.totalBytes),
      categories: Object.fromEntries(
        [...KINDS].map((kind) => [
          kind,
          {
            usedBytes: usage.perKind[kind],
            budgetBytes: this.budget.categoryBytes[kind],
            files: this._files(kind).length,
          },
        ]),
      ),
    };
  }

  _maxFor(kind) {
    if (kind === 'artifacts') return this.budget.maxArtifactBytes;
    if (kind === 'snapshots') return this.budget.maxSnapshotBytes;
    if (kind === 'traces') return this.budget.maxTraceBytes;
    if (kind === 'logs') return this.budget.maxLogFileBytes;
    return this.budget.categoryBytes.ledger;
  }

  /** Refuse requests whose semantics imply a full memory dump. */
  assertNotFullDump(meta = {}) {
    if (meta.fullDump === true || meta.scope === 'all-memory' || meta.scope === 'full-memory' || meta.scope === 'process-dump') {
      throw new ViceKitError(ERROR_CODES.FULL_DUMP_DENIED, 'full memory dumps to disk are forbidden by ViceKit policy', {
        scope: meta.scope ?? 'full-dump',
      });
    }
    if (meta.kind === 'snapshots' && meta.scope === 'entire-game') {
      throw new ViceKitError(ERROR_CODES.FULL_DUMP_DENIED, 'snapshots must be minimal resource-scoped regions, not the entire game');
    }
  }

  _evict(kind, neededBytes, { protect = null } = {}) {
    const limit = this.budget.categoryBytes[kind];
    let files = this._files(kind);
    let used = files.reduce((s, f) => s + f.bytes, 0);
    while (used + neededBytes > limit && files.length > 0) {
      const victim = files.find((f) => f.name !== protect);
      if (!victim) break;
      fs.rmSync(victim.path, { force: true });
      files = files.filter((f) => f.name !== victim.name);
      used -= victim.bytes;
    }
    // If the global budget is still exceeded, rotate oldest files from any category.
    let usage = this._usage();
    while (usage.totalBytes + neededBytes > this.budget.totalBytes) {
      let oldest = null;
      for (const k of KINDS) {
        for (const f of this._files(k)) {
          if (k === kind && f.name === protect) continue;
          if (!oldest || f.mtimeMs < oldest.mtimeMs) oldest = { ...f, kind: k };
        }
      }
      if (!oldest) break;
      fs.rmSync(oldest.path, { force: true });
      usage = this._usage();
    }
    if (usage.totalBytes + neededBytes > this.budget.totalBytes) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'disk budget exhausted and nothing can be rotated', {
        requestedBytes: neededBytes,
        usedBytes: usage.totalBytes,
        totalBytes: this.budget.totalBytes,
      });
    }
    const currentCategoryUsed = this._files(kind).reduce((sum, f) => sum + f.bytes, 0);
    if (currentCategoryUsed + neededBytes > limit) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `category '${kind}' budget exhausted`, {
        kind,
        requestedBytes: neededBytes,
        usedBytes: currentCategoryUsed,
        categoryBytes: limit,
      });
    }
  }

  /**
   * Persist a bounded artifact under the guard. Data is compressed by default.
   * Returns metadata only (never exposes absolute paths to mods).
   */
  write(kind, name, data, { compress = 'gzip', allowRotate = true, meta = {} } = {}) {
    if (!KINDS.has(kind)) throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `unknown disk artifact kind: ${kind}`);
    this.assertNotFullDump({ ...meta, kind });
    this.ensureRoot();
    const safeName = normalizeName(name);
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
    const max = this._maxFor(kind);
    // Raw-size ceiling is independent of compression: gzip must never let an oversized
    // payload bypass maxArtifactBytes/maxSnapshotBytes/maxTraceBytes.
    if (raw.length > max) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `payload too large for ${kind}`, { bytes: raw.length, limit: max });
    }
    let stored = compress === 'gzip' ? gzipSync(raw, { level: 6 }) : raw;
    if (stored.length > max) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `stored ${kind} artifact exceeds category limit`, {
        kind,
        bytes: stored.length,
        limit: max,
      });
    }

    // Store with extension hint so reads know whether to decompress.
    const fileName = compress === 'gzip' && !safeName.endsWith('.gz') ? `${safeName}.gz` : safeName;
    const target = path.join(this._dir(kind), fileName);
    if (path.dirname(path.resolve(target)) !== path.resolve(this._dir(kind))) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'artifact path escaped its category directory');
    }
    const already = fs.existsSync(target) ? fs.statSync(target).size : 0;
    if (!allowRotate) {
      const usage = this._usage();
      if (usage.totalBytes - already + stored.length > this.budget.totalBytes || usage.perKind[kind] - already + stored.length > this.budget.categoryBytes[kind]) {
        throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `disk budget does not allow ${kind} artifact`, { bytes: stored.length });
      }
    } else {
      this._evict(kind, Math.max(0, stored.length - already), { protect: fileName });
    }
    fs.writeFileSync(target, stored);
    return {
      kind,
      name: fileName,
      bytes: stored.length,
      raw_bytes: raw.length,
      sha256: sha256(stored),
      raw_sha256: sha256(raw),
      compressed: compress === 'gzip',
      created_at: nowIso(),
    };
  }

  read(kind, name) {
    if (!KINDS.has(kind)) throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `unknown disk artifact kind: ${String(kind)}`);
    const safeName = normalizeName(name);
    const target = path.join(this._dir(kind), safeName);
    if (path.dirname(path.resolve(target)) !== path.resolve(this._dir(kind))) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'artifact path escaped its category directory');
    }
    if (!fs.existsSync(target)) throw new ViceKitError(ERROR_CODES.ARTIFACT_NOT_FOUND, `disk artifact not found: ${kind}/${safeName}`);
    const max = this._maxFor(kind);
    const buf = fs.readFileSync(target);
    if (buf.length > max) throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `stored ${kind} artifact exceeds read limit`, { bytes: buf.length, limit: max });
    if (!safeName.endsWith('.gz')) return buf;
    try {
      return gunzipSync(buf, { maxOutputLength: max });
    } catch (err) {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than/i.test(String(err?.message))) {
        throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `decompressed ${kind} artifact exceeds read limit`, { limit: max });
      }
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, `cannot decompress ${kind} artifact: ${err.message}`);
    }
  }

  has(kind, name) {
    if (!KINDS.has(kind)) return false;
    try {
      return fs.existsSync(path.join(this._dir(kind), normalizeName(name)));
    } catch {
      return false;
    }
  }

  delete(kind, name) {
    if (!KINDS.has(kind)) return false;
    let safeName;
    try {
      safeName = normalizeName(name);
    } catch {
      return false;
    }
    const target = path.join(this._dir(kind), safeName);
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { force: true });
    return true;
  }

  /** Append a bounded log file, rotating by count and size. */
  appendLog(baseName, text) {
    this.ensureRoot();
    const base = normalizeName(baseName).replace(/\.log$/, '');
    const current = `${base}.log`;
    const currentPath = path.join(this._dir('logs'), current);
    const addition = Buffer.from(String(text).endsWith('\n') ? text : `${text}\n`);
    if (addition.length > this.budget.maxLogFileBytes) {
      throw new ViceKitError(ERROR_CODES.DISK_BUDGET, 'log line exceeds maxLogFileBytes', { bytes: addition.length, limit: this.budget.maxLogFileBytes });
    }
    const currentSize = fs.existsSync(currentPath) ? fs.statSync(currentPath).size : 0;
    if (currentSize + addition.length > this.budget.maxLogFileBytes) {
      // Rotate: base.log -> base.1.log, base.1.log -> base.2.log ...
      const existing = this._files('logs').filter((f) => f.name === current || f.name.startsWith(`${base}.`) && f.name.endsWith('.log'));
      const generations = existing
        .map((f) => {
          const m = f.name.match(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(\\d+)\\.log$`));
          return m ? Number(m[1]) : 0;
        })
        .sort((a, b) => b - a);
      const maxGen = generations[0] ?? 0;
      if (maxGen >= this.budget.maxLogFiles - 1) {
        const oldest = path.join(this._dir('logs'), `${base}.${this.budget.maxLogFiles - 1}.log`);
        fs.rmSync(oldest, { force: true });
      }
      for (let g = Math.min(maxGen, this.budget.maxLogFiles - 2); g >= 1; g--) {
        const from = path.join(this._dir('logs'), `${base}.${g}.log`);
        if (fs.existsSync(from)) fs.renameSync(from, path.join(this._dir('logs'), `${base}.${g + 1}.log`));
      }
      if (fs.existsSync(currentPath)) fs.renameSync(currentPath, path.join(this._dir('logs'), `${base}.1.log`));
    }
    // Enforce budgets before append.
    const need = addition.length;
    const usage = this._usage();
    if (usage.totalBytes + need > this.budget.totalBytes || usage.perKind.logs + need > this.budget.categoryBytes.logs) {
      this._evict('logs', need, { protect: current });
    }
    fs.appendFileSync(currentPath, addition);
    return { kind: 'logs', name: current, bytes: fs.statSync(currentPath).size };
  }

  cleanupExpired(nowMs = this.clock().getTime()) {
    let removed = 0;
    let freedBytes = 0;
    for (const kind of KINDS) {
      for (const f of this._files(kind)) {
        if (nowMs - f.mtimeMs > this.budget.retentionMs) {
          fs.rmSync(f.path, { force: true });
          removed++;
          freedBytes += f.bytes;
        }
      }
    }
    return { removed, freedBytes };
  }

  /** Remove every file under the guard root (used by tests and session teardown). */
  purge() {
    if (fs.existsSync(this.rootDir)) fs.rmSync(this.rootDir, { recursive: true, force: true });
    return true;
  }
}

export { KINDS as DISK_KINDS };
