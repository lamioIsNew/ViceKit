import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

/** Prepare a running orchestrator task + approved patch + open write window through real APIs. */
export async function preparePatch(h, {
  kit = 'phone',
  patch_type,
  target,
  original = {},
  patched = {},
  preconditions = [],
  verification_plan = [{ type: 'custom', name: 'ok' }],
  rollback_plan = null,
  matrix_item_id = 'PHONE-HOTPATCH-001',
  evidence_type = 'hotpatch_evidence',
  task_id = null,
  ai_id = 'hotpatcher',
  allow_state_change = true,
  write_resources = null,
  read_resources = null,
  permission_override = null,
  disk_budget = {},
  approve = true,
  request_window = true,
} = {}) {
  const { runtime } = h;
  const o = runtime.orchestrator;
  const hp = runtime.hotpatchManager;
  const tid = task_id ?? `task_${randomBytes(4).toString('hex')}`;
  const grants = permission_override ?? runtime.grantAllPermissions();
  const wres = write_resources ?? [kit];
  o.submit_task({
    task_id: tid,
    ai_id,
    role: 'builder',
    priority: 1,
    read_resources: read_resources ?? [kit],
    write_resources: wres,
    permissions: grants,
    patch_type,
    allow_state_change,
    expected_artifacts: [],
  });
  await o.start_task(tid, { ai_id, lease_ttl_ms: 30000 });
  const session = h.session({ ai_id, role: 'builder', task_id: tid, permissions: grants });
  const evidence = runtime.artifactStore.writeArtifact({ task_id: tid, type: evidence_type, data: { target, patch_type, synthetic: true }, resource_versions: runtime.kernel.resourceVersions() });
  let patch;
  let window = null;
  try {
    const discovered = hp.discover({ task_id: tid, target, patch_type, matrix_item_id, evidence_artifact_ids: [evidence.artifact_id] });
    hp.analyze(discovered.patch_id, {
      original,
      patched,
      preconditions,
      verification_plan,
      rollback_plan: rollback_plan ?? { strategy: 'snapshot_restore', snapshot_scope: wres },
      description: `test patch ${matrix_item_id}`,
      disk_budget,
    });
    hp.propose(discovered.patch_id, { proposed_by: ai_id });
    if (approve) o.approve_patch(discovered.patch_id, { approver: 'test-approver', note: 'test' });
    if (request_window && approve) window = await o.request_write_window(tid, wres, { timeout_ms: 1000, ttl_ms: 15000 });
    patch = hp.getPatch(discovered.patch_id);
  } catch (err) {
    await o.cancel_task(tid, { reason: 'prepare_failed' }).catch(() => {});
    runtime.runtimeAgent.detach_session(session.session_id);
    throw err;
  }
  return {
    task_id: tid,
    session_id: session.session_id,
    evidence,
    patch_id: patch.patch_id,
    window,
    grants,
    async apply(opts = {}) {
      return runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id, ...opts });
    },
    async verify(opts = { passed: true, checks: { ok: true } }) {
      return runtime.runtimeAgent.verify_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id, ...opts });
    },
    async revert(reason = 'test_revert') {
      return runtime.runtimeAgent.revert_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id, reason });
    },
    async cleanup({ failTask = false } = {}) {
      try {
        if (window) o.release_write_window(window.window_id, { reason: 'cleanup' });
      } catch {
        // ignore
      }
      const task = o.getTask(tid);
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(task.status)) {
        if (failTask) await o.fail_task(tid, { reason: 'test_cleanup_fail' }).catch(() => {});
        else await o.cancel_task(tid, { reason: 'test_cleanup' }).catch(() => {});
      }
      try {
        runtime.runtimeAgent.detach_session(session.session_id);
      } catch {
        // ignore
      }
    },
  };
}

export function assertMatrixEvidenceRejected(fn) {
  assert.throws(fn, (err) => err.code === 'VK_E_PATCH_EVIDENCE');
}
