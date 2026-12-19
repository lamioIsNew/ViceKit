import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES, ViceKitError } from '../../core/errors.js';

async function art(h, taskId, type, data = {}) {
  return h.runtime.artifactStore.writeArtifact({ task_id: taskId, type, data, resource_versions: h.kernel.resourceVersions() });
}

test('dependency order: SA-2 stays BLOCKED until SA-1 succeeds, then must consume SA-1 artifact', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    o.submit_task({ task_id: 'SA-1', ai_id: 'observer-1', role: 'observer', priority: 1, read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: ['trace'], allow_state_change: false });
    o.submit_task({ task_id: 'SA-2', ai_id: 'analyzer-2', role: 'analyzer', priority: 2, read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: ['diff_report'], dependencies: ['SA-1'], allow_state_change: false });
    o.submit_task({ task_id: 'SA-3', ai_id: 'builder-3', role: 'builder', priority: 3, read_resources: ['phone'], write_resources: ['phone'], permissions: grants, patch_type: 'config_hot', expected_artifacts: ['patch_description'], dependencies: ['SA-2'], allow_state_change: true });
    assert.equal(o.get_status('SA-1').task.status, 'READY');
    assert.equal(o.get_status('SA-2').task.status, 'BLOCKED');
    await assert.rejects(() => o.start_task('SA-2', { ai_id: 'analyzer-2' }), (e) => e.code === ERROR_CODES.TASK_BLOCKED);

    await o.start_task('SA-1', { ai_id: 'observer-1', lease_ttl_ms: 5000 });
    assert.equal(o.get_status('SA-1').task.status, 'RUNNING');
    const t1 = await art(h, 'SA-1', 'trace', { frames: [8, 9, 8] });
    o.commit_checkpoint('SA-1', { artifact_ids: [t1.artifact_id], summary: 'SA-1 trace' });
    await o.complete_task('SA-1', { verification: { passed: true, checks: { trace: true } } });
    assert.equal(o.get_status('SA-1').task.status, 'SUCCEEDED');
    assert.equal(o.get_status('SA-2').task.status, 'READY');

    const started2 = await o.start_task('SA-2', { ai_id: 'analyzer-2', lease_ttl_ms: 5000 });
    assert.deepEqual(started2.input_artifacts.map((a) => a.artifact_id), [t1.artifact_id]);
    const t2 = await art(h, 'SA-2', 'diff_report', { improvements: 1 });
    // Completion without consuming the upstream artifact must be refused.
    o.commit_checkpoint('SA-2', { artifact_ids: [t2.artifact_id] });
    await assert.rejects(() => o.complete_task('SA-2', { verification: { passed: true } }), (e) => e.code === ERROR_CODES.DEPENDENCY_CONSUME);
    // Consuming makes it completable.
    const consumed = o.consume_artifact('SA-2', t1.artifact_id);
    assert.deepEqual(consumed.consumed_artifacts, [t1.artifact_id]);
    await o.complete_task('SA-2', { verification: { passed: true } });
    assert.equal(o.get_status('SA-2').task.status, 'SUCCEEDED');
    assert.equal(o.get_status('SA-3').task.status, 'READY');
  } finally {
    await h.cleanup();
  }
});

test('failed dependency keeps downstream blocked; cancel_downstream cancels it explicitly', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const base = { read_resources: ['phone'], write_resources: [], permissions: h.grantAll(), patch_type: 'read_only_analysis', expected_artifacts: [], allow_state_change: false };
    o.submit_task({ task_id: 'A', ai_id: 'a', role: 'observer', ...base });
    o.submit_task({ task_id: 'B', ai_id: 'b', role: 'analyzer', ...base, dependencies: ['A'] });
    o.submit_task({ task_id: 'C', ai_id: 'c', role: 'verifier', ...base, dependencies: ['B'] });
    await o.start_task('A', { lease_ttl_ms: 5000 });
    await o.fail_task('A', { reason: 'probe_failed', code: ERROR_CODES.PROBE });
    assert.equal(o.get_status('A').task.status, 'FAILED');
    assert.equal(o.get_status('B').task.status, 'BLOCKED');
    assert.match(o.get_status('B').task.status_reason, /dependency_failed/);
    assert.equal(o.get_status('C').task.status, 'BLOCKED');
    await assert.rejects(() => o.start_task('B'), (e) => e.code === ERROR_CODES.TASK_BLOCKED);

    // Separate chain to test cascade cancellation.
    o.submit_task({ task_id: 'X', ai_id: 'x', role: 'observer', ...base });
    o.submit_task({ task_id: 'Y', ai_id: 'y', role: 'analyzer', ...base, dependencies: ['X'] });
    await o.cancel_task('X', { reason: 'no_longer_needed', cancel_downstream: true });
    assert.equal(o.get_status('X').task.status, 'CANCELLED');
    assert.equal(o.get_status('Y').task.status, 'CANCELLED');
    // Audit recorded both failures/cancellations.
    assert.ok(h.runtime.audit.query({ action: 'task.fail' }).length >= 1);
    assert.ok(h.runtime.audit.query({ action: 'task.cancel' }).length >= 2);
  } finally {
    await h.cleanup();
  }
});

test('upstream resource version drift blocks downstream task until planner replans', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    o.submit_task({ task_id: 'OBS', ai_id: 'obs', role: 'observer', read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: ['trace'], allow_state_change: false });
    o.submit_task({ task_id: 'AN', ai_id: 'an', role: 'analyzer', read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: [], dependencies: ['OBS'], allow_state_change: false });
    await o.start_task('OBS', { lease_ttl_ms: 5000 });
    const t = await art(h, 'OBS', 'trace', { frames: [1] });
    o.commit_checkpoint('OBS', { artifact_ids: [t.artifact_id] });
    await o.complete_task('OBS', { verification: { passed: true } });
    assert.equal(o.get_status('AN').task.status, 'READY');
    // Unrelated write bumps phone version after OBS checkpoint.
    await h.withWrite(['phone'], async ({ session_id }) => {
      await h.write(session_id, 'phone.powerOn', {});
    });
    const st = o.tick();
    const an = o.get_status('AN').task;
    assert.equal(an.status, 'BLOCKED');
    assert.match(an.status_reason, /upstream_version_drift/);
    await assert.rejects(() => o.start_task('AN'), (e) => e.code === ERROR_CODES.TASK_BLOCKED);
  } finally {
    await h.cleanup();
  }
});

test('checkpoint validates expected artifact types and artifact integrity', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const o = h.runtime.orchestrator;
  try {
    const grants = h.grantAll();
    o.submit_task({ task_id: 'T1', ai_id: 'obs', role: 'observer', read_resources: ['phone'], write_resources: [], permissions: grants, patch_type: 'read_only_analysis', expected_artifacts: ['trace'], allow_state_change: false });
    await o.start_task('T1', { lease_ttl_ms: 5000 });
    const wrong = await art(h, 'T1', 'diff_report', { x: 1 });
    assert.throws(() => o.commit_checkpoint('T1', { artifact_ids: [wrong.artifact_id] }), (e) => e.code === ERROR_CODES.CHECKPOINT);
    assert.throws(() => o.commit_checkpoint('T1', { artifact_ids: ['art_missing'] }), (e) => e.code === ERROR_CODES.ARTIFACT_NOT_FOUND);
    const right = await art(h, 'T1', 'trace', { x: 1 });
    const cp = o.commit_checkpoint('T1', { artifact_ids: [right.artifact_id], summary: 'ok' });
    assert.equal(cp.artifact_ids.length, 1);
    assert.equal(o.get_status('T1').checkpoint.checkpoint_id, cp.checkpoint_id);
    await o.complete_task('T1', { verification: { passed: true } });
  } finally {
    await h.cleanup();
  }
});
