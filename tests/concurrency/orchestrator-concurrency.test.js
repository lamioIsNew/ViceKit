import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { preparePatch } from '../helpers/hotpatch.js';
import { ERROR_CODES } from '../../core/errors.js';

test('multi-AI read-only analysis runs in parallel against one game instance with consistent versions', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    const base = { read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: [], allow_state_change: false };
    o.submit_task({ task_id: 'R1', ai_id: 'observer-a', role: 'observer', priority: 1, ...base });
    o.submit_task({ task_id: 'R2', ai_id: 'observer-b', role: 'observer', priority: 1, ...base });
    await Promise.all([o.start_task('R1', { ai_id: 'observer-a', lease_ttl_ms: 5000 }), o.start_task('R2', { ai_id: 'observer-b', lease_ttl_ms: 5000 })]);
    assert.equal(o.get_task_status?.('R1') ?? o.get_status('R1').task.status, 'RUNNING');
    assert.deepEqual(o.get_status().locks.read.phone.sort(), ['R1', 'R2']);
    const s1 = h.session({ ai_id: 'observer-a', role: 'observer', task_id: 'R1', permissions: grants });
    const s2 = h.session({ ai_id: 'observer-b', role: 'observer', task_id: 'R2', permissions: grants });
    const reads = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? h.read(s1.session_id, 'phone.getState') : h.read(s2.session_id, 'phone.getState'))),
    );
    assert.ok(reads.every((r) => r.ok));
    assert.equal(new Set(reads.map((r) => r.resource_version)).size, 1);
    assert.ok(reads.every((r) => r.value.power === 'off'));
    await Promise.all([o.complete_task('R1', { verification: { passed: true } }), o.complete_task('R2', { verification: { passed: true } })]);
    assert.equal(o.get_status().counts.SUCCEEDED, 2);
  } finally {
    await h.cleanup();
  }
});

test('write windows are globally serialised; pending request times out and cancellation cleans it up', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    const mk = (id, ai, readResources) => ({ task_id: id, ai_id: ai, role: 'builder', read_resources: readResources, write_resources: ['phone'], permissions: grants, patch_type: 'read_only_analysis', allow_state_change: true, expected_artifacts: [] });
    o.submit_task(mk('W1', 'builder-1', ['phone']));
    // W2 does not hold a read lock on phone while it waits for its exclusive write window.
    o.submit_task(mk('W2', 'builder-2', []));
    await o.start_task('W1', { ai_id: 'builder-1', lease_ttl_ms: 5000 });
    await o.start_task('W2', { ai_id: 'builder-2', lease_ttl_ms: 5000 });
    const w1 = await o.request_write_window('W1', ['phone'], { timeout_ms: 200, ttl_ms: 5000 });
    assert.equal(o.get_status().active_window.window_id, w1.window_id);
    // Second writer cannot get a window while the first is active.
    await assert.rejects(() => o.request_write_window('W2', ['phone'], { timeout_ms: 40, ttl_ms: 5000 }), (e) => e.code === ERROR_CODES.LOCK_TIMEOUT);
    // Read-only task cannot start while the write lock is held.
    o.submit_task({ task_id: 'R', ai_id: 'reader', role: 'observer', read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', allow_state_change: false, expected_artifacts: [] });
    await assert.rejects(() => o.start_task('R', { ai_id: 'reader', lease_ttl_ms: 5000 }), (e) => e.code === ERROR_CODES.LOCK_TIMEOUT);

    // A queued request is granted as soon as W1 completes and releases the window.
    const pending = o.request_write_window('W2', ['phone'], { timeout_ms: 2000, ttl_ms: 5000 });
    assert.equal(o.get_status().pending_windows.length, 1);
    await o.complete_task('W1', { artifact_ids: [], verification: { passed: true } });
    const w2 = await pending;
    assert.equal(w2.task_id, 'W2');
    assert.equal(o.get_status().active_window.task_id, 'W2');
    await o.complete_task('W2', { artifact_ids: [], verification: { passed: true } });
    assert.equal(o.get_status().active_window, null);
    // Read task can now start and complete.
    await o.start_task('R', { ai_id: 'reader', lease_ttl_ms: 5000 });
    await o.complete_task('R', { verification: { passed: true } });
  } finally {
    await h.cleanup();
  }
});

test('lease expiry reclaims write locks, times out the task and rolls back uncommitted hotpatches', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 4 },
    });
    await p.apply();
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 4);
    const lease = o.get_status(p.task_id).lease;
    assert.ok(lease);
    const hb = o.heartbeat(lease.lease_id, { ai_id: 'hotpatcher' });
    assert.ok(hb.expires_at >= lease.expires_at);
    // Advance orchestrator clock beyond the lease/window TTL.
    o.tick(Date.now() + 120000);
    assert.equal(o.get_status(p.task_id).task.status, 'TIMED_OUT');
    assert.equal(o.get_status(p.task_id).task.failure.code, ERROR_CODES.LEASE_EXPIRED);
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8, 'uncommitted patch must roll back on lease expiry');
    assert.equal(h.runtime.hotpatchManager.getPatch(p.patch_id).state, 'ROLLED_BACK');
    assert.equal(o.get_status().active_window, null);
    assert.deepEqual(o.get_status().locks.write, {});
    assert.deepEqual(o.get_status().locks.read, {});
    // Writes after expiry are rejected.
    await assert.rejects(() => h.write(p.session_id, 'phone.powerOn', {}), (e) => [ERROR_CODES.WRITE_WINDOW, ERROR_CODES.TIMEOUT].includes(e.code));
    assert.ok(h.runtime.audit.query({ action: 'lease.expired' }).length >= 1);
    assert.equal(o.counters.leasesExpired, 1);
    await p.cleanup();
    p = null;
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});

test('heartbeat rejects expired/foreign leases and release_lease aborts a running task', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const task = { task_id: 'L1', ai_id: 'worker', role: 'observer', read_resources: ['phone'], write_resources: [], permissions: h.grantAll(), patch_type: 'read_only_analysis', allow_state_change: false, expected_artifacts: [] };
    o.submit_task(task);
    const lease = o.acquire_lease('worker', 'L1', { ttl_ms: 5000 });
    assert.throws(() => o.acquire_lease('other-ai', 'L1', { ttl_ms: 5000 }), (e) => e.code === ERROR_CODES.CONFLICT);
    assert.throws(() => o.heartbeat(lease.lease_id, { ai_id: 'other-ai' }), (e) => e.code === ERROR_CODES.LEASE_INVALID);
    await o.start_task('L1', { ai_id: 'worker', lease_id: lease.lease_id });
    assert.equal(o.get_status('L1').task.status, 'RUNNING');
    o.release_lease(lease.lease_id, { reason: 'worker_disconnect' });
    assert.equal(o.get_status('L1').task.status, 'FAILED');
    assert.equal(o.get_status('L1').task.failure.code, ERROR_CODES.LEASE_EXPIRED);
    assert.deepEqual(o.get_status().locks.read, {});
    assert.throws(() => o.heartbeat(lease.lease_id), (e) => [ERROR_CODES.LEASE_EXPIRED, ERROR_CODES.LEASE_INVALID].includes(e.code));
  } finally {
    await h.cleanup();
  }
});

test('deadlock detection breaks a read-lock/write-window cycle by cancelling the lowest-priority task', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    const base = { role: 'builder', permissions: grants, patch_type: 'read_only_analysis', allow_state_change: true, expected_artifacts: [] };
    // T1 (high priority, numeric 1) holds read A and wants write B.
    // T2 (low priority, numeric 8) holds read B and wants write A.
    o.submit_task({ task_id: 'T1', ai_id: 'ai-1', priority: 1, read_resources: ['A'], write_resources: ['B'], ...base });
    o.submit_task({ task_id: 'T2', ai_id: 'ai-2', priority: 8, read_resources: ['B'], write_resources: ['A'], ...base });
    await o.start_task('T1', { ai_id: 'ai-1', lease_ttl_ms: 10000 });
    await o.start_task('T2', { ai_id: 'ai-2', lease_ttl_ms: 10000 });
    const p1 = o.request_write_window('T1', ['B'], { timeout_ms: 1500, ttl_ms: 5000 });
    p1.catch(() => {});
    const p2 = o.request_write_window('T2', ['A'], { timeout_ms: 1500, ttl_ms: 5000 });
    p2.catch(() => {});
    const w1 = await p1;
    await assert.rejects(() => p2, (e) => [ERROR_CODES.TASK_STATE, ERROR_CODES.DEADLOCK_VICTIM, ERROR_CODES.LOCK_TIMEOUT].includes(e.code));
    assert.equal(w1.task_id, 'T1');
    assert.equal(o.get_status('T2').task.status, 'CANCELLED');
    assert.match(o.get_status('T2').task.failure.code, /DEADLOCK_VICTIM/);
    assert.equal(o.counters.deadlocks, 1);
    assert.ok(h.runtime.audit.query({ action: 'deadlock.detected' }).length >= 1);
    assert.equal(o.get_status('T1').task.status, 'RUNNING');
    o.release_write_window(w1.window_id, { reason: 'test_done' });
    await o.complete_task('T1', { artifact_ids: [], verification: { passed: true } });
    assert.equal(o.get_status('T1').task.status, 'SUCCEEDED');
    assert.deepEqual(o.get_status().locks.read, {});
    assert.deepEqual(o.get_status().locks.write, {});
  } finally {
    await h.cleanup();
  }
});

test('CommandBus serialises concurrent writes, deduplicates idempotency keys and enforces read_version', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  const grants = h.grantAll();
  try {
    const w = await h.openWrite(['phone'], { permissions: grants, ai_id: 'writer' });
    const before = h.kernel.getVersion('phone');
    // 8 concurrent writes with distinct command ids are serialised and each bumps the version.
    const writes = await Promise.all(Array.from({ length: 8 }, () => h.write(w.session_id, 'phone.powerOn', {}).catch((e) => e)));
    const okWrites = writes.filter((r) => r && r.ok === true);
    const errWrites = writes.filter((r) => r instanceof Error);
    // First powerOn succeeds (boot), the rest fail state validation but are still serialised through the bus.
    assert.equal(okWrites.length, 1, `expected single state transition, got ${okWrites.length} ok and ${errWrites.length} errors: ${errWrites.map((e) => e.code).join(',')}`);
    assert.equal(h.kernel.getVersion('phone'), before + 1, 'failed writes must not bump the version');
    assert.equal(h.kernel.getState('phone').power, 'booting');

    // Duplicate idempotency key executes once and replays the same result.
    const v1 = h.kernel.getVersion('phone');
    const [d1, d2] = await Promise.all([
      h.write(w.session_id, 'phone.finishBoot', {}, { idempotency_key: 'finish-once' }),
      h.write(w.session_id, 'phone.finishBoot', {}, { idempotency_key: 'finish-once' }),
    ]);
    assert.equal(d1.ok, true);
    assert.equal(d2.ok, true);
    assert.equal(d1.command_id, d2.command_id);
    assert.equal(h.kernel.getVersion('phone'), v1 + 1);
    assert.equal(h.kernel.getState('phone').ui.state, 'lock');

    // Stale read_version is rejected.
    const readS = h.session({ permissions: grants, ai_id: 'reader' });
    const read = await h.read(readS.session_id, 'phone.getState');
    const stale = read.resource_version;
    await h.write(w.session_id, 'phone.unlock', {});
    await assert.rejects(() => h.read(readS.session_id, 'phone.getState', {}, { read_version: stale }), (e) => e.code === ERROR_CODES.READ_VERSION);
    // Audit has entries for every write attempt including errors.
    const audits = h.runtime.audit.query({ action: 'command:phone.powerOn' });
    assert.ok(audits.length >= 8);
    await w.finish();
  } finally {
    await h.cleanup();
  }
});
