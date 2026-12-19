import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DiskGuard } from '../../core/disk-guard/index.js';
import { ViceKitError, ERROR_CODES } from '../../core/errors.js';
import { makeTempDir } from '../helpers/harness.js';

test('DiskGuard enforces category/total budgets, rotation and retention', () => {
  const tmp = makeTempDir('disk');
  try {
    const dg = new DiskGuard({
      rootDir: path.join(tmp.dir, 'data'),
      budget: {
        totalBytes: 8192,
        categoryBytes: { artifacts: 1024, traces: 512, snapshots: 512, logs: 2048, ledger: 512 },
        maxArtifactBytes: 1024,
        maxLogFileBytes: 300,
        maxLogFiles: 2,
        retentionMs: 1000,
      },
    });
    const a = dg.write('artifacts', 'a.json', { hello: 'world' });
    assert.equal(a.compressed, true);
    assert.deepEqual(JSON.parse(dg.read('artifacts', a.name).toString('utf8')), { hello: 'world' });
    dg.write('artifacts', 'b.bin', Buffer.alloc(700, 1), { compress: 'none' });
    dg.write('artifacts', 'c.bin', Buffer.alloc(700, 2), { compress: 'none' });
    assert.ok(dg.status().categories.artifacts.usedBytes <= 1024);
    assert.throws(() => dg.write('artifacts', 'too-big.bin', Buffer.alloc(2048, 3), { compress: 'none' }), (err) => err.code === ERROR_CODES.DISK_BUDGET);
    for (let i = 0; i < 10; i++) dg.appendLog('mod', `entry-${i}-` + 'z'.repeat(220));
    const logFiles = fs.readdirSync(path.join(dg.rootDir, 'logs')).filter((f) => f.endsWith('.log'));
    assert.ok(logFiles.length <= 2, `log rotation kept ${logFiles.join(', ')}`);
    assert.ok(dg.status().categories.logs.usedBytes <= 2048);
    // traversal names
    assert.throws(() => dg.write('artifacts', '../escape.json', { x: 1 }), (err) => err.code === ERROR_CODES.DISK_BUDGET);
    // retention
    const old = new Date(Date.now() - 60_000);
    const remaining = fs.readdirSync(path.join(dg.rootDir, 'artifacts'));
    assert.ok(remaining.length >= 1, 'rotation should leave at least one artifact');
    for (const f of remaining) fs.utimesSync(path.join(dg.rootDir, 'artifacts', f), old, old);
    const cleaned = dg.cleanupExpired(Date.now());
    assert.ok(cleaned.removed >= 1);
    // full dumps denied
    assert.throws(() => dg.assertNotFullDump({ fullDump: true }), (err) => err.code === ERROR_CODES.FULL_DUMP_DENIED);
    assert.throws(() => dg.write('snapshots', 'dump.bin', Buffer.alloc(10), { meta: { fullDump: true } }), (err) => err.code === ERROR_CODES.FULL_DUMP_DENIED);
    assert.throws(() => dg.write('snapshots', 'big.bin', Buffer.alloc(4096, 1), { compress: 'none' }), (err) => err.code === ERROR_CODES.DISK_BUDGET);
  } finally {
    tmp.cleanup();
  }
});

test('DiskGuard rejects invalid category budgets and unknown kinds', () => {
  const tmp = makeTempDir('disk2');
  try {
    assert.throws(() => new DiskGuard({ rootDir: tmp.dir, budget: { totalBytes: 100, categoryBytes: { artifacts: 100, logs: 100, traces: 100, snapshots: 100, ledger: 100 } } }), (err) => err.code === ERROR_CODES.ARG);
    const dg = new DiskGuard({ rootDir: path.join(tmp.dir, 'd') });
    assert.throws(() => dg.write('unknown', 'x', 'x'), (err) => err.code === ERROR_CODES.DISK_BUDGET);
    assert.throws(() => dg.read('artifacts', 'missing.gz'), (err) => err.code === ERROR_CODES.ARTIFACT_NOT_FOUND);
  } finally {
    tmp.cleanup();
  }
});
