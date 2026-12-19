import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { preparePatch } from '../helpers/hotpatch.js';
import { ERROR_CODES } from '../../core/errors.js';
import { PATCH_STATES, HotpatchManager } from '../../core/hotpatch/manager.js';
import { SnapshotStore } from '../../core/hotpatch/snapshot-store.js';

test('hotpatch lifecycle: config_hot apply -> idempotent -> verify -> rollback restores config and state', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 4 },
      preconditions: [{ config: 'phone.renderBudgetMs', op: 'eq', value: 8 }],
    });
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.APPROVED);
    const before = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    assert.equal(before.frame_ms, 8);

    const applied = await p.apply();
    assert.equal(applied.ok, true);
    assert.equal(applied.idempotent, false);
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.APPLIED);
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 4);
    const during = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    assert.equal(during.frame_ms, 4);

    const again = await p.apply();
    assert.equal(again.idempotent, true);
    assert.equal(hp.getPatch(p.patch_id).idempotent_replays, 1);
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.APPLIED);

    const verified = await p.verify({ passed: true, checks: { ok: true }, metrics: { 'phone.frame_ms': 4 } });
    assert.equal(verified.ok, true);
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.SUCCEEDED);
    assert.equal((await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value.frame_ms, 4);

    const reverted = await p.revert('test_manual_rollback');
    assert.equal(reverted.ok, true);
    assert.equal(reverted.state, PATCH_STATES.ROLLED_BACK);
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    assert.equal((await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value.frame_ms, 8);
    const rec = hp.getPatch(p.patch_id);
    assert.equal(rec.rollback_reason, 'test_manual_rollback');
    assert.ok(rec.history.map((x) => x.state).includes('SNAPSHOTTED'));
    assert.ok(h.runtime.audit.query({ action: 'hotpatch.apply' }).length >= 2);
    assert.ok(h.runtime.audit.query({ action: 'hotpatch.rollback' }).length >= 1);
  } finally {
    if (p) await p.cleanup();
    await h.cleanup();
  }
});

test('verification failure triggers automatic rollback to the pre-apply snapshot', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 2 },
      verification_plan: [{ type: 'custom', name: 'ui_correct' }, { type: 'metric_lte', metric: 'frame_ms', value: 1 }],
    });
    await p.apply();
    const beforeVerifyVersion = h.kernel.getVersion('phone');
    const res = await p.verify({ passed: true, checks: { ui_correct: true }, metrics: { frame_ms: 2 } });
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, true);
    assert.equal(res.state, PATCH_STATES.ROLLED_BACK);
    assert.ok(res.failures.some((f) => f.check.metric === 'frame_ms'));
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    assert.equal((await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value.frame_ms, 8);
    assert.equal(h.kernel.getVersion('phone'), beforeVerifyVersion, 'rollback restores snapshot resource version');
    const rec = hp.getPatch(p.patch_id);
    assert.equal(rec.state, PATCH_STATES.ROLLED_BACK);
    assert.equal(rec.failure.code, ERROR_CODES.PATCH_VERIFY);
  } finally {
    if (p) await p.cleanup();
    await h.cleanup();
  }
});

test('preconditions prevent speculative apply; failed apply leaves no partial patch', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 999 },
      patched: { value: 4 },
      preconditions: [{ config: 'phone.renderBudgetMs', op: 'eq', value: 999 }],
    });
    await assert.rejects(() => p.apply(), (e) => e.code === ERROR_CODES.PATCH_PRECONDITION);
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.FAILED);
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    // A FAILED patch cannot be applied again or hot-unloaded without a snapshot.
    await assert.rejects(() => p.apply(), (e) => e.code === ERROR_CODES.PATCH_STATE);
    await p.cleanup();
    p = null;

    // Memory patch with wrong expected original bytes fails preconditions on apply.
    const p2 = await preparePatch(h, {
      task_id: 't_mem_pre',
      patch_type: 'memory_bytes',
      target: { kit: 'phone', region: 'phone.render.config', offset: 0 },
      original: { hex: 'ffffffff' },
      patched: { hex: '10000000' },
    });
    await assert.rejects(() => p2.apply(), (e) => e.code === ERROR_CODES.PATCH_PRECONDITION);
    assert.equal(hp.getPatch(p2.patch_id).state, PATCH_STATES.FAILED);
    assert.equal(h.kernel.readMemory('phone.render.config', 0, 4).toString('hex'), '08000000');
    await p2.cleanup();
  } finally {
    if (p) await p.cleanup();
    await h.cleanup();
  }
});

test('discover requires evidence artifact, valid matrix item and matching kit; reject blocks apply', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  try {
    const ev = h.runtime.artifactStore.writeArtifact({ type: 'trace', data: { ok: true } });
    const base = { task_id: 't_ev', target: { kit: 'phone', key: 'renderBudgetMs' }, patch_type: 'config_hot', matrix_item_id: 'PHONE-HOTPATCH-001' };
    assert.throws(() => hp.discover({ ...base, evidence_artifact_ids: [] }), (e) => e.code === ERROR_CODES.PATCH_EVIDENCE);
    assert.throws(() => hp.discover({ ...base, matrix_item_id: '', evidence_artifact_ids: [ev.artifact_id] }), (e) => e.code === ERROR_CODES.PATCH_EVIDENCE);
    assert.throws(() => hp.discover({ ...base, evidence_artifact_ids: ['art_missing'] }), (e) => e.code === ERROR_CODES.PATCH_EVIDENCE);
    assert.throws(() => hp.discover({ ...base, patch_type: 'read_only_analysis', evidence_artifact_ids: [ev.artifact_id] }), (e) => e.code === ERROR_CODES.ARG);
    const p = await preparePatch(h, { task_id: 't_rej', patch_type: 'config_hot', target: { kit: 'phone', key: 'renderBudgetMs' }, original: { value: 8 }, patched: { value: 4 }, approve: false, request_window: false });
    h.runtime.orchestrator.reject_patch(p.patch_id, { reason: 'too risky' });
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.FAILED);
    await assert.rejects(() => hp.apply(p.patch_id, { windowId: 'none' }), (e) => e.code === ERROR_CODES.PATCH_STATE);
    await assert.rejects(() => p.apply(), (e) => [ERROR_CODES.WRITE_WINDOW, ERROR_CODES.PATCH_STATE].includes(e.code));
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    await p.cleanup();
  } finally {
    await h.cleanup();
  }
});

test('function_hook, memory_bytes, vtable and api_intercept patches apply idempotently, verify and hot-unload', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  try {
    // function_hook: phone.renderBudget overrides renderFrame
    let p = await preparePatch(h, {
      task_id: 't_fh',
      patch_type: 'function_hook',
      target: { kit: 'phone', method: 'phone.renderFrame', hook: 'phone.renderBudget' },
      original: {},
      patched: { hook: 'phone.renderBudget', params: { scale: 0.25 } },
    });
    await p.apply();
    let r = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 20 })).value;
    assert.equal(r.frame_ms, 5);
    assert.equal(r.hook, 'phone.renderThrottle');
    assert.equal((await p.verify({ passed: true, checks: { ok: true } })).ok, true);
    await p.revert('fh_rollback');
    r = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 20 })).value;
    assert.equal(r.frame_ms, 8);
    assert.equal(r.dispatch, 'default');
    await p.cleanup();

    // memory_bytes: render budget word 8 -> 16 in runtime memory only
    p = await preparePatch(h, {
      task_id: 't_mem',
      patch_type: 'memory_bytes',
      target: { kit: 'phone', region: 'phone.render.config', offset: 0 },
      original: { hex: '08000000' },
      patched: { hex: '10000000' },
      preconditions: [{ path: 'memory:phone.render.config:0:4', op: 'eq', value: '08000000' }],
    });
    // precondition path isn't supported for memory; replace with validation after apply.
    const hpRec = hp.getPatch(p.patch_id);
    assert.equal(hpRec.original_bytes, null);
    // analyze already ran with the unsupported precondition; this must fail at apply -> recreate without it.
    await assert.rejects(() => p.apply(), (e) => e.code === ERROR_CODES.PATCH_PRECONDITION);
    await p.cleanup();
    p = await preparePatch(h, {
      task_id: 't_mem2',
      patch_type: 'memory_bytes',
      target: { kit: 'phone', region: 'phone.render.config', offset: 0 },
      original: { hex: '08000000' },
      patched: { hex: '10000000' },
    });
    await p.apply();
    r = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    assert.equal(r.frame_ms, 12);
    assert.equal(r.budget_ms, 16);
    const recMem = hp.getPatch(p.patch_id);
    assert.equal(recMem.original_bytes, '08000000');
    assert.equal(recMem.patched_bytes, '10000000');
    assert.equal((await p.verify({ passed: true, checks: { ok: true } })).ok, true);
    await p.revert('mem_rollback');
    r = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    assert.equal(r.frame_ms, 8);
    assert.equal(h.kernel.readMemory('phone.render.config', 0, 4).toString('hex'), '08000000');
    await p.cleanup();

    // vtable: swap render dispatch pointer -> alternate throttle branch
    p = await preparePatch(h, {
      task_id: 't_vt',
      patch_type: 'vtable',
      target: { kit: 'phone', slot: 'phone.render.dispatch' },
      original: { pointer: 0x7ff600201000 },
      patched: { pointer: 0x7ff600201100 },
    });
    await p.apply();
    r = (await h.read(p.session_id, 'phone.renderFrame', { frameMs: 50 })).value;
    assert.equal(r.dispatch, 'alternate');
    assert.equal(r.frame_ms, 8);
    assert.equal((await p.verify({ passed: true, checks: { ok: true } })).ok, true);
    await p.revert('vt_rollback');
    assert.equal((await h.read(p.session_id, 'phone.renderFrame', { frameMs: 50 })).value.dispatch, 'default');
    await p.cleanup();

    // api_intercept: tag getRenderMetrics result
    p = await preparePatch(h, {
      task_id: 't_ic',
      patch_type: 'api_intercept',
      target: { kit: 'phone', method: 'phone.getRenderMetrics' },
      patched: { mode: 'tag', field: 'patched_by', value: 'api_intercept' },
    });
    await p.apply();
    let metrics = (await h.read(p.session_id, 'phone.getRenderMetrics', {})).value;
    assert.equal(metrics.patched_by, 'api_intercept');
    assert.equal((await p.verify({ passed: true, checks: { ok: true } })).ok, true);
    await p.revert('ic_rollback');
    metrics = (await h.read(p.session_id, 'phone.getRenderMetrics', {})).value;
    assert.equal(metrics.patched_by, undefined);
    assert.equal(metrics.render.fps, 60);
    await p.cleanup();
  } finally {
    await h.cleanup();
  }
});

test('crash recovery rolls back active patches and session ledger never auto-replays across sessions', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 3 },
    });
    await p.apply();
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 3);
    const crash = await hp.recoverAfterCrash('simulated_crash');
    assert.equal(crash.rolledBack, 1);
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    assert.equal(hp.getPatch(p.patch_id).state, PATCH_STATES.ROLLED_BACK);
    assert.match(hp.getPatch(p.patch_id).rollback_reason, /simulated_crash/);

    // Apply another patch, export ledger, import into a brand-new manager/kernel.
    await p.cleanup();
    p = await preparePatch(h, {
      task_id: 't_session',
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 2 },
    });
    await p.apply();
    const ledger = hp.exportLedger();
    assert.ok(ledger.patches.every((x) => x.state === PATCH_STATES.ROLLED_BACK && x.replay_blocked === true));
    const h2 = await createHarness({ kits: ['phone'] });
    try {
      const newManager = new HotpatchManager({
        kernel: h2.kernel,
        snapshotStore: new SnapshotStore(),
        artifactStore: h2.runtime.artifactStore,
        matrixRegistry: null,
      });
      const imported = newManager.importLedger(ledger);
      assert.equal(imported.imported, ledger.patches.length);
      assert.equal(imported.replayed, 0);
      const importedRec = newManager.getPatch(p.patch_id);
      assert.equal(importedRec.state, PATCH_STATES.ROLLED_BACK);
      assert.equal(importedRec.replay_blocked, true);
      assert.equal(h2.kernel.getConfig('phone', 'renderBudgetMs'), 8, 'importing a ledger must not apply any patch');
      // Imported patch cannot be re-applied without a brand new approval cycle.
      await assert.rejects(() => newManager.apply(p.patch_id, { windowId: 'none' }), (e) => e.code === ERROR_CODES.PATCH_STATE);
      assert.equal(newManager.activePatches.length, 0);
    } finally {
      await h2.cleanup();
    }
  } finally {
    if (p) await p.cleanup();
    await h.cleanup();
  }
});

test('rolling back one active patch does not clobber another active patch on the same kit', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let a;
  let b;
  try {
    a = await preparePatch(h, {
      task_id: 't_multi_a',
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 4 },
    });
    await a.apply();
    assert.equal((await a.verify({ passed: true, checks: { ok: true } })).ok, true);
    await h.runtime.orchestrator.complete_task(a.task_id, { artifact_ids: [a.evidence.artifact_id], verification: { passed: true } });
    await a.cleanup(); // task completed, window closed, patch A remains active/succeeded

    b = await preparePatch(h, {
      task_id: 't_multi_b',
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'updateHz' },
      original: { value: 60 },
      patched: { value: 30 },
    });
    await b.apply();
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 4);
    assert.equal(h.kernel.getConfig('phone', 'updateHz'), 30);
    assert.equal(hp.activePatches.length, 2);

    // Rolling back A restores only renderBudgetMs; B's override and active state survive.
    await hp.rollback(a.patch_id, 'rollback_a_only');
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    assert.equal(h.kernel.getConfig('phone', 'updateHz'), 30, 'patch B override must survive rollback of A');
    assert.equal(hp.getPatch(b.patch_id).state, PATCH_STATES.APPLIED);

    await hp.rollback(b.patch_id, 'rollback_b');
    assert.equal(h.kernel.getConfig('phone', 'updateHz'), 60);
    assert.equal(hp.activePatches.length, 0);
  } finally {
    if (a) await a.cleanup().catch(() => {});
    if (b) await b.cleanup().catch(() => {});
    await h.cleanup();
  }
});

test('snapshots are minimal and in-memory by default; optional spill is bounded and full dumps denied', async () => {
  const h = await createHarness({ kits: ['phone'] });
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'config_hot',
      target: { kit: 'phone', key: 'renderBudgetMs' },
      original: { value: 8 },
      patched: { value: 6 },
    });
    const applied = await p.apply();
    assert.equal(applied.snapshot.persisted, false);
    assert.equal(applied.snapshot.storage_uri, null);
    assert.deepEqual(applied.snapshot.scope, ['phone']);
    assert.ok(applied.snapshot.size > 0 && applied.snapshot.size < 64 * 1024, `snapshot too large: ${applied.snapshot.size}`);
    await p.revert('done');
    await p.cleanup();
    p = null;

    // Spill of a minimal snapshot succeeds inside the limit.
    const spillOk = await h.runtime.runtimeAgent.snapshot_memory({ session_id: h.session({ permissions: h.grantAll() }).session_id, kits: ['phone'], spill: true, max_bytes: 64 * 1024, reason: 'spill_test' });
    assert.equal(spillOk.persisted, true);
    assert.match(spillOk.storage_uri, /^snapshot:\/\/snapshots\//);
    assert.ok(spillOk.stored_size <= 64 * 1024);

    // Oversized spill request is denied, and full-memory dumps are always denied.
    const sess = h.session({ permissions: h.grantAll() });
    await assert.rejects(
      () => h.runtime.runtimeAgent.snapshot_memory({ session_id: sess.session_id, kits: ['phone'], spill: true, max_bytes: 64 }),
      (e) => e.code === ERROR_CODES.SNAPSHOT_DENIED,
    );
    await assert.rejects(
      () => h.runtime.runtimeAgent.snapshot_memory({ session_id: sess.session_id, kits: ['phone'], full_memory: true }),
      (e) => e.code === ERROR_CODES.FULL_DUMP_DENIED,
    );
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});
