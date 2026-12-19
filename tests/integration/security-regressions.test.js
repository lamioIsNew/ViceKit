import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, makeTempDir } from '../helpers/harness.js';
import { preparePatch } from '../helpers/hotpatch.js';
import { ERROR_CODES } from '../../core/errors.js';
import { DiskGuard } from '../../core/disk-guard/index.js';
import { SnapshotStore } from '../../core/hotpatch/snapshot-store.js';
import { ModLoader } from '../../core/loader/loader.js';
import { LuauProcessVm } from '../../core/vm/luau-process-vm.js';
import { loadSdkPrelude } from '../../core/sandbox/sdk-loader.js';
import { sleep } from '../../core/util.js';

test('prototype-polluting ids are rejected by PhoneKit, NPCKit and TextureKit without touching Object.prototype', async () => {
  const h = await createHarness({ kits: ['phone', 'npc', 'texture'] });
  try {
    const w = await h.openWrite(['phone', 'npc', 'texture'], { ai_id: 'sec-tester' });
    const call = async (method, args) => {
      try {
        const r = await h.write(w.session_id, method, args);
        return { ok: true, value: r.value };
      } catch (err) {
        return { ok: false, error: err };
      }
    };
    assert.equal((await call('phone.powerOn', {})).ok, true);
    assert.equal((await call('phone.finishBoot', {})).ok, true);
    assert.equal((await call('phone.unlock', {})).ok, true);
    const phoneRes = await call('phone.openApp', { appId: '__proto__' });
    assert.equal(phoneRes.ok, false);
    assert.equal(phoneRes.error.code, ERROR_CODES.PHONE_NOT_FOUND);
    const msgRes = await call('phone.openMessages', { threadId: 'constructor' });
    assert.equal(msgRes.ok, false);
    assert.equal(msgRes.error.code, ERROR_CODES.PHONE_NOT_FOUND);
    const ctrlRes = await call('phone.setControl', { key: '__proto__', value: true });
    assert.equal(ctrlRes.ok, false);
    assert.equal(ctrlRes.error.code, ERROR_CODES.PHONE_ARG);

    assert.equal((await call('npc.spawnNpc', { model: 'm1' })).ok, true);
    const npcGet = await call('npc.getNpc', { npcId: '__proto__' });
    assert.equal(npcGet.ok, false);
    assert.equal(npcGet.error.code, ERROR_CODES.NPC_NOT_FOUND);
    const npcEvent = await call('npc.triggerEvent', { npcId: '__proto__', event: 'talk_start' });
    assert.equal(npcEvent.ok, false);
    assert.equal(npcEvent.error.code, ERROR_CODES.NPC_NOT_FOUND);
    const npcSpawn = await call('npc.spawnNpc', { npcId: '__proto__', model: 'm2' });
    assert.equal(npcSpawn.ok, false);
    assert.equal(npcSpawn.error.code, ERROR_CODES.NPC_ARG);

    assert.equal((await call('texture.loadTexture', { textureId: 'tex', width: 4, height: 4, format: 'rgba8' })).ok, true);
    const texUnload = await call('texture.unloadTexture', { textureId: '__proto__', force: true });
    assert.equal(texUnload.ok, false);
    assert.equal(texUnload.error.code, ERROR_CODES.TEXTURE_ARG);
    const texGet = await h.read(w.session_id, 'texture.getTexture', { textureId: '__proto__' }).then(() => ({ ok: true }), (err) => ({ ok: false, error: err }));
    assert.equal(texGet.ok, false);
    assert.equal(texGet.error.code, ERROR_CODES.TEXTURE_ARG);

    // No fixed property leaked onto the shared host Object.prototype.
    for (const key of ['background', 'lastOpenedAt', 'behavior', 'state', 'lastEvent', 'status', 'refs', 'streamProgress', 'appId', 'settings']) {
      assert.equal(Object.prototype[key], undefined, `Object.prototype.${key} was polluted`);
    }
    await w.finish();
  } finally {
    await h.cleanup();
  }
});

test('hotpatch write window cannot be bypassed by expiry, a foreign AI/session, scope expansion or stale owner verification', async () => {
  // 1. Expired window (clock advanced without calling tick()) must reject apply.
  let now = Date.now();
  const h1 = await createHarness({ kits: ['phone'], clock: () => new Date(now) });
  let p1;
  try {
    p1 = await preparePatch(h1, { patch_type: 'config_hot', target: { kit: 'phone', key: 'renderBudgetMs' }, original: { value: 8 }, patched: { value: 4 } });
    now += 60_000;
    await assert.rejects(() => p1.apply(), (e) => e.code === ERROR_CODES.WRITE_WINDOW);
    assert.equal(h1.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    assert.equal(h1.runtime.hotpatchManager.getPatch(p1.patch_id).state, 'APPROVED');
  } finally {
    if (p1) await p1.cleanup().catch(() => {});
    await h1.cleanup();
  }

  // 2. Foreign AI with the same task id cannot use the owner's window; scope expansion rejected; outsider cannot verify/revert.
  const h = await createHarness({ kits: ['phone', 'camera'] });
  let p;
  try {
    p = await preparePatch(h, { patch_type: 'config_hot', target: { kit: 'phone', key: 'renderBudgetMs' }, original: { value: 8 }, patched: { value: 4 } });
    const intruder = h.session({ ai_id: 'other-ai', role: 'builder', task_id: p.task_id, permissions: h.grantAll() });
    await assert.rejects(
      () => h.runtime.runtimeAgent.apply_hotpatch({ session_id: intruder.session_id, patch_id: p.patch_id, write_window_id: p.window.window_id }),
      (e) => e.code === ERROR_CODES.WRITE_WINDOW,
    );
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);

    // A task declaring write_resources ['phone'] cannot be granted a window covering camera.
    await assert.rejects(() => h.runtime.orchestrator.request_write_window(p.task_id, ['camera'], { timeout_ms: 100 }), (e) => e.code === ERROR_CODES.WRITE_WINDOW);
    await assert.rejects(() => h.write(intruder.session_id, 'camera.setMode', { mode: 'cinematic' }), (e) => [ERROR_CODES.WRITE_WINDOW, ERROR_CODES.PERMISSION].includes(e.code));
    assert.equal(h.kernel.getState('camera').mode, 'free');

    // Owner applies and verifies normally.
    assert.equal((await p.apply()).ok, true);

    const outsider = h.session({ ai_id: 'outsider', role: 'verifier', task_id: null, permissions: h.grantAll() });
    await assert.rejects(
      () => h.runtime.runtimeAgent.verify_hotpatch({ session_id: outsider.session_id, patch_id: p.patch_id, passed: true, checks: { ok: true } }),
      (e) => e.code === ERROR_CODES.PATCH_STATE,
    );
    await assert.rejects(() => h.runtime.runtimeAgent.revert_hotpatch({ session_id: outsider.session_id, patch_id: p.patch_id, reason: 'hijack' }), (e) => e.code === ERROR_CODES.PATCH_STATE);
    assert.equal(h.runtime.hotpatchManager.getPatch(p.patch_id).state, 'APPLIED');
    const okVerify = await p.verify({ passed: true, checks: { ok: true } });
    assert.equal(okVerify.ok, true);
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});

test('ModLoader reservations prevent concurrent loads from exceeding 100 MB RAM and duplicate ids from leaking VMs/sessions', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const loader = new ModLoader({ runtime: h.runtime });
  try {
    const mk = (i) => loader.loadSource({
      source: 'function on_load() return 1 end',
      manifest: { id: `com.example.concurrent${i}`, name: `concurrent${i}`, kits: ['phone'], permissions: ['phone.read'] },
      modId: `m${i}`,
      memoryBytes: 40 * 1024 * 1024,
    });
    const results = await Promise.allSettled([mk(0), mk(1), mk(2)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2, `expected exactly two 40MiB loads, got ${fulfilled.length}`);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, ERROR_CODES.VM_BUDGET_RAM);
    assert.ok(loader.budgetStatus().configured_mod_ram_bytes <= 100 * 1024 * 1024);
    assert.equal(loader.budgetStatus().pending_reservations, 0);
    for (const r of fulfilled) await loader.unloadMod(r.value.mod_id);

    // Concurrent duplicate modId: one succeeds, the other conflicts, no orphan VM/session remains.
    const dup = () => loader.loadSource({ source: 'function on_load() return 2 end', manifest: { id: 'com.example.dup', name: 'dup', kits: ['phone'], permissions: ['phone.read'] }, modId: 'dup', memoryBytes: 1024 * 1024 });
    const [a, b] = await Promise.allSettled([dup(), dup()]);
    assert.equal([a, b].filter((r) => r.status === 'fulfilled').length, 1);
    const failed = [a, b].find((r) => r.status === 'rejected');
    assert.equal(failed.reason.code, ERROR_CODES.CONFLICT);
    assert.equal(loader.listMods().filter((m) => m.mod_id === 'dup').length, 1);
    assert.equal(h.runtime.runtimeAgent.listSessions().length, 1);
    assert.equal(h.runtime.registeredVms.size, 1);
    await loader.unloadMod('dup');
    assert.equal(h.runtime.runtimeAgent.listSessions().length, 0);
    assert.equal(h.runtime.registeredVms.size, 0);
    assert.equal(loader.budgetStatus().pending_reservations, 0);
  } finally {
    await loader.unloadAll().catch(() => {});
    await h.cleanup();
  }
});

test('importLedger refuses to overwrite an active patch and rollback of a failed apply cannot replay a stale snapshot', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const hp = h.runtime.hotpatchManager;
  let p;
  try {
    p = await preparePatch(h, { patch_type: 'config_hot', target: { kit: 'phone', key: 'renderBudgetMs' }, original: { value: 8 }, patched: { value: 4 } });
    await p.apply();
    const ledger = hp.exportLedger();
    assert.throws(() => hp.importLedger(ledger), (e) => e.code === ERROR_CODES.CONFLICT);
    assert.equal(hp.getPatch(p.patch_id).state, 'APPLIED');
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 4);
    assert.equal(hp.activePatches.length, 1);
    assert.equal((await p.revert('after_conflict')).state, 'ROLLED_BACK');
    assert.equal(h.kernel.getConfig('phone', 'renderBudgetMs'), 8);
    await p.cleanup();
    p = null;

    // Unknown hook fails during apply; the failed record must not retain a reusable snapshot.
    p = await preparePatch(h, {
      task_id: 't_bad_hook',
      patch_type: 'function_hook',
      target: { kit: 'phone', method: 'phone.renderFrame', hook: 'phone.doesNotExist' },
      original: {},
      patched: { hook: 'phone.doesNotExist' },
    });
    await assert.rejects(() => p.apply(), (e) => e.code === ERROR_CODES.PATCH_TARGET);
    const failed = hp.getPatch(p.patch_id);
    assert.equal(failed.state, 'FAILED');
    assert.equal(failed.snapshot_id, null);
    // Legitimate state change after the failed apply.
    assert.equal((await h.write(p.session_id, 'phone.powerOn', {})).ok, true);
    const versionAfterPower = h.kernel.getVersion('phone');
    await assert.rejects(() => hp.rollback(p.patch_id, 'stale_rollback'), (e) => e.code === ERROR_CODES.PATCH_STATE);
    assert.equal(h.kernel.getState('phone').power, 'booting');
    assert.equal(h.kernel.getVersion('phone'), versionAfterPower);
    await p.cleanup();
    p = null;
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});

test('CommandBus timeout keeps in-flight write idempotency so a retried key cannot execute twice', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const { runtime } = h;
  try {
    runtime.kernel.registerHandler('phone.slowIncrement', {
      kit: 'phone',
      kind: 'write',
      permission: 'phone.write',
      fn: async (ctx) => {
        await sleep(70);
        ctx.mutate((s) => {
          s.slowCount = (s.slowCount ?? 0) + 1;
        });
        return { slowCount: ctx.state.slowCount };
      },
    });
    const w = await h.openWrite(['phone'], { ai_id: 'slow-writer' });
    const first = await runtime.runtimeAgent.execute_write({ session_id: w.session_id, method: 'phone.slowIncrement', args: {}, idempotency_key: 'idem-slow', timeout_ms: 10 }).then(() => null, (e) => e);
    assert.ok(first);
    assert.equal(first.code, ERROR_CODES.TIMEOUT);
    const second = await runtime.runtimeAgent.execute_write({ session_id: w.session_id, method: 'phone.slowIncrement', args: {}, idempotency_key: 'idem-slow', timeout_ms: 1000 });
    assert.equal(second.value.slowCount, 1);
    await sleep(100);
    assert.equal(h.kernel.getState('phone').slowCount, 1, 'the logical command must commit exactly once');
    await w.finish();
  } finally {
    await h.cleanup();
  }
});

test('CommandBus rejects envelope.kit mismatches instead of trusting caller-supplied resource names', async () => {
  const h = await createHarness({ kits: ['phone', 'camera'] });
  try {
    const w = await h.openWrite(['phone'], { ai_id: 'kit-spoofer' });
    await assert.rejects(
      () => h.runtime.commandBus.dispatch({
        method: 'camera.setMode',
        kit: 'phone',
        args: { mode: 'cinematic' },
        permissions: h.grantAll(),
        write_intent: true,
        write_window: w.window.window_id,
        task_id: w.task_id,
        ai_id: 'kit-spoofer',
        session_id: w.session_id,
      }),
      (e) => e.code === ERROR_CODES.ARG,
    );
    assert.equal(h.kernel.getState('camera').mode, 'free');
    // Correct kit but not covered by the window is rejected by the write-window validator.
    await assert.rejects(
      () => h.runtime.commandBus.dispatch({
        method: 'camera.setMode',
        kit: 'camera',
        args: { mode: 'cinematic' },
        permissions: h.grantAll(),
        write_intent: true,
        write_window: w.window.window_id,
        task_id: w.task_id,
        ai_id: 'kit-spoofer',
        session_id: w.session_id,
      }),
      (e) => e.code === ERROR_CODES.WRITE_WINDOW,
    );
    assert.equal(h.kernel.getState('camera').mode, 'free');
    await w.finish();
  } finally {
    await h.cleanup();
  }
});

test('DiskGuard read/has/delete validate kinds, raw sizes are capped independent of gzip and snapshot spill respects the guard ceiling', async () => {
  const tmp = makeTempDir('dg-sec');
  try {
    const root = path.join(tmp.dir, 'root');
    const dg = new DiskGuard({ rootDir: path.join(root, 'data') });
    dg.ensureRoot();
    fs.writeFileSync(path.join(root, 'secret.txt'), 'outside-root');
    assert.throws(() => dg.read('..', 'secret.txt'), (e) => e.code === ERROR_CODES.DISK_BUDGET);
    assert.throws(() => dg.read('', 'secret.txt'), (e) => e.code === ERROR_CODES.DISK_BUDGET);
    assert.equal(dg.has('..', 'secret.txt'), false);
    assert.equal(dg.delete('..', 'secret.txt'), false);
    assert.ok(fs.existsSync(path.join(root, 'secret.txt')));

    // 8 MiB of 'A' compresses to ~8 KiB, but the raw cap (512 KiB) must still reject it.
    await assert.rejects(() => Promise.resolve().then(() => dg.write('artifacts', 'big.json', Buffer.alloc(8 * 1024 * 1024, 0x41), { compress: 'gzip' })), (e) => e.code === ERROR_CODES.DISK_BUDGET);
    assert.equal(dg.status().categories.artifacts.files, 0);
    assert.throws(() => dg.appendLog('big', 'x'.repeat(dg.budget.maxLogFileBytes + 1)), (e) => e.code === ERROR_CODES.DISK_BUDGET);

    const store = new SnapshotStore();
    let denied = null;
    try {
      store.create({ scope: ['phone'], payload: { blob: 'A'.repeat(600 * 1024) }, spill: true, maxBytes: 10 * 1024 * 1024, diskGuard: dg });
    } catch (e) {
      denied = e;
    }
    assert.ok(denied);
    assert.equal(denied.code, ERROR_CODES.SNAPSHOT_DENIED);
    assert.equal(dg.status().categories.snapshots.files, 0);
  } finally {
    tmp.cleanup();
  }
});

test('snapshot_memory/restore_memory require a session, bounded scope and task ownership; restore is serialised', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const agent = h.runtime.runtimeAgent;
    await assert.rejects(() => agent.snapshot_memory({ kits: ['phone'] }), (e) => e.code === ERROR_CODES.NOT_ATTACHED);
    await assert.rejects(() => agent.restore_memory({ snapshot_id: 'snap_x' }), (e) => e.code === ERROR_CODES.NOT_ATTACHED);
    const owner = await h.openWrite(['phone'], { ai_id: 'snap-owner' });
    const snap = await agent.snapshot_memory({ session_id: owner.session_id, kits: ['phone'], reason: 'owned-snapshot' });
    assert.equal(snap.task_id, owner.task_id);
    assert.equal(snap.persisted, false);
    assert.equal((await h.write(owner.session_id, 'phone.powerOn', {})).ok, true);
    const other = h.session({ ai_id: 'snap-other', role: 'builder', task_id: 'other-task', permissions: h.grantAll() });
    await assert.rejects(() => agent.restore_memory({ session_id: other.session_id, snapshot_id: snap.snapshot_id }), (e) => e.code === ERROR_CODES.ROLLBACK);
    const restored = await agent.restore_memory({ session_id: owner.session_id, snapshot_id: snap.snapshot_id });
    assert.equal(restored.restored, true);
    assert.equal(h.kernel.getState('phone').power, 'off');
    await assert.rejects(() => agent.snapshot_memory({ session_id: owner.session_id, kits: ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9'] }), (e) => e.code === ERROR_CODES.SNAPSHOT_DENIED);
    await owner.finish();
  } finally {
    await h.cleanup();
  }
});

test('script_inject apply failure cleans up its VM, session and tick hook; bad script never reports APPLIED', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const { runtime } = h;
  const hp = runtime.hotpatchManager;
  runtime.runtimeAgent.configureScriptVm({
    vmFactory: ({ modId, hostRouter }) => new LuauProcessVm({ modId, memoryBytes: 2 * 1024 * 1024, hostRouter }),
    sdkPrelude: loadSdkPrelude(),
  });
  let p;
  try {
    p = await preparePatch(h, {
      patch_type: 'script_inject',
      target: { kit: 'phone', method: 'phone.renderFrame' },
      original: {},
      patched: { script: 'function on_tick( broken luau !!!' },
      verification_plan: [{ type: 'custom', name: 'ok' }],
    });
    await assert.rejects(() => p.apply(), (e) => [ERROR_CODES.PATCH_FAILED, ERROR_CODES.PATCH_TARGET, ERROR_CODES.VM_COMPILE, ERROR_CODES.VM_SCRIPT].includes(e.code));
    const rec = hp.getPatch(p.patch_id);
    assert.equal(rec.state, 'FAILED');
    assert.equal(rec.snapshot_id, null);
    assert.equal(runtime.runtimeAgent.scriptVms.size, 0, 'failed injected VM must be removed');
    assert.equal(h.kernel.tickHooks.size, 0, 'failed injected tick hook must be removed');
    // Only the preparing session plus p's own session should remain (no leaked script inject session).
    const injectSessions = runtime.runtimeAgent.listSessions().filter((s) => s.role === 'script_inject');
    assert.equal(injectSessions.length, 0);
    assert.equal(runtime.registeredVms.size, 0);
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});
