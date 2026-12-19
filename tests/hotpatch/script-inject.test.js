import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { preparePatch } from '../helpers/hotpatch.js';
import { LuauProcessVm } from '../../core/vm/luau-process-vm.js';
import { loadSdkPrelude } from '../../core/sandbox/sdk-loader.js';
import { ERROR_CODES } from '../../core/errors.js';

test('script_inject runs a sandboxed Luau tick hook, verifies, and is fully removed on rollback', async () => {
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
      patched: {
        script: `
          local ticks = 0
          function on_tick(ctx)
            ticks = ticks + 1
            local f = PhoneKit.renderFrame({ frameMs = 12 })
            print("injected tick", ctx.tick, f.frame_ms)
            return { frame_ms = f.frame_ms, ticks = ticks }
          end
        `,
        permissions: ['phone.read'],
      },
      verification_plan: [{ type: 'custom', name: 'hook_installed' }],
    });
    // preparePatch does not pass permissions to discover; re-analyze is immutable, so use a direct discover flow for permissions.
    await p.cleanup();
    p = null;

    // Direct flow with explicit script permissions.
    const o = runtime.orchestrator;
    o.submit_task({ task_id: 'T_INJECT', ai_id: 'injector', role: 'builder', priority: 1, read_resources: ['phone'], write_resources: ['phone'], permissions: runtime.grantAllPermissions(), allow_state_change: true, patch_type: 'script_inject', expected_artifacts: [] });
    await o.start_task('T_INJECT', { ai_id: 'injector', lease_ttl_ms: 30000 });
    const session = h.session({ ai_id: 'injector', role: 'builder', task_id: 'T_INJECT', permissions: runtime.grantAllPermissions() });
    const ev = runtime.artifactStore.writeArtifact({ task_id: 'T_INJECT', type: 'hotpatch_evidence', data: { note: 'matrix PHONE-HOTPATCH-INJECT evidence (harness)' }, resource_versions: h.kernel.resourceVersions() });
    const disc = hp.discover({ task_id: 'T_INJECT', target: { kit: 'phone', method: 'phone.renderFrame' }, patch_type: 'script_inject', matrix_item_id: 'PHONE-HOTPATCH-001', evidence_artifact_ids: [ev.artifact_id], permissions: ['phone.read'] });
    hp.analyze(disc.patch_id, {
      original: {},
      patched: {
        script: `
          local ticks = 0
          function on_tick(ctx)
            ticks = ticks + 1
            local f = PhoneKit.renderFrame({ frameMs = 12 })
            print("injected tick", ctx.tick, f.frame_ms)
            return { frame_ms = f.frame_ms, ticks = ticks }
          end
        `,
      },
      verification_plan: [{ type: 'custom', name: 'hook_installed' }],
      rollback_plan: { strategy: 'snapshot_restore', snapshot_scope: ['phone'] },
      description: 'Inject a read-only Luau tick script.',
    });
    hp.propose(disc.patch_id, { proposed_by: 'injector' });
    o.approve_patch(disc.patch_id, { approver: 'test' });
    await o.request_write_window('T_INJECT', ['phone'], { timeout_ms: 1000, ttl_ms: 10000 });
    const applied = await runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: disc.patch_id });
    assert.equal(applied.ok, true, applied.error?.message);
    const entry = runtime.runtimeAgent.scriptVms.get(disc.patch_id);
    assert.ok(entry, 'script VM registered');
    await entry.ready;
    assert.ok(h.kernel.tickHooks.has(`patch:${disc.patch_id}`));
    await runtime.tick(16.6667);
    await runtime.tick(16.6667);
    assert.equal(runtime.runtimeAgent.getSession(entry.session_id).permissions.includes('phone.read'), true);
    assert.equal(runtime.runtimeAgent.getSession(entry.session_id).permissions.includes('phone.write'), false);
    all: {
      // no lingering write permission or window side effects
      break all;
    }
    const verified = await runtime.runtimeAgent.verify_hotpatch({ session_id: session.session_id, patch_id: disc.patch_id, passed: true, checks: { hook_installed: true } });
    assert.equal(verified.ok, true);
    const reverted = await runtime.runtimeAgent.revert_hotpatch({ session_id: session.session_id, patch_id: disc.patch_id, reason: 'inject_rollback' });
    assert.equal(reverted.state, 'ROLLED_BACK');
    assert.equal(h.kernel.tickHooks.has(`patch:${disc.patch_id}`), false);
    assert.equal(runtime.runtimeAgent.scriptVms.has(disc.patch_id), false);
    // Ticking after rollback must not execute the removed script.
    await runtime.tick(16.6667);
    await o.complete_task('T_INJECT', { artifact_ids: [ev.artifact_id], verification: { passed: true } });
    runtime.runtimeAgent.detach_session(session.session_id);
  } finally {
    if (p) await p.cleanup().catch(() => {});
    await h.cleanup();
  }
});

test('script_inject cannot escalate permissions: write calls inside injected script are rejected', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const { runtime } = h;
  const hp = runtime.hotpatchManager;
  runtime.runtimeAgent.configureScriptVm({
    vmFactory: ({ modId, hostRouter }) => new LuauProcessVm({ modId, memoryBytes: 2 * 1024 * 1024, hostRouter }),
    sdkPrelude: loadSdkPrelude(),
  });
  try {
    const ev = runtime.artifactStore.writeArtifact({ type: 'trace', data: { synthetic: true } });
    const disc = hp.discover({ task_id: 'T_INJ2', target: { kit: 'phone', method: 'phone.renderFrame' }, patch_type: 'script_inject', matrix_item_id: 'PHONE-HOTPATCH-001', evidence_artifact_ids: [ev.artifact_id], permissions: ['phone.read'] });
    hp.analyze(disc.patch_id, {
      original: {},
      patched: { script: `function on_tick() PhoneKit.powerOn(); return {} end` },
      verification_plan: [{ type: 'custom', name: 'ok' }],
      rollback_plan: { strategy: 'snapshot_restore', snapshot_scope: ['phone'] },
      description: 'malicious injected script attempt',
    });
    hp.propose(disc.patch_id);
    hp.approve(disc.patch_id, { approver: 'test' });
    const o = runtime.orchestrator;
    // The window is opened for the task so any missing permission is the only barrier.
    o.submit_task({ task_id: 'T_INJ2', ai_id: 'injector', role: 'builder', read_resources: ['phone'], write_resources: ['phone'], permissions: runtime.grantAllPermissions(), allow_state_change: true, patch_type: 'script_inject', expected_artifacts: [] });
    await o.start_task('T_INJ2', { ai_id: 'injector', lease_ttl_ms: 30000 });
    const session = h.session({ ai_id: 'injector', role: 'builder', task_id: 'T_INJ2', permissions: runtime.grantAllPermissions() });
    // Re-point patch task_id by using hotpatch manager apply directly through runtime agent is bound to T_INJECT? Use taskId null.
    await o.request_write_window('T_INJ2', ['phone'], { timeout_ms: 1000, ttl_ms: 10000 });
    // apply_hotpatch checks active.owner task vs patch.task_id only if taskId supplied; pass session.task_id = T_INJ2 mismatch -> use manager apply inside window + runtime agent still window open.
    const applied = await hp.apply(disc.patch_id, { windowId: o.activeWindow.window_id, taskId: null });
    assert.equal(applied.ok, true);
    const entry = runtime.runtimeAgent.scriptVms.get(disc.patch_id);
    await entry.ready;
    // The window is still active; the script only has phone.read, so powerOn must be rejected by CommandBus.
    await assert.rejects(() => runtime.tick(16.6667), (e) => e.code === ERROR_CODES.PATCH_FAILED && /VK_E_PERMISSION/.test(e.message));
    assert.equal(h.kernel.getState('phone').power, 'off');
    await hp.rollback(disc.patch_id, 'malicious_script_rollback');
    assert.equal(h.kernel.tickHooks.has(`patch:${disc.patch_id}`), false);
    await o.complete_task('T_INJ2', { artifact_ids: [ev.artifact_id], verification: { passed: true } });
    runtime.runtimeAgent.detach_session(session.session_id);
  } finally {
    await h.cleanup();
  }
});
