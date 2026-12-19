import test from 'node:test';
import assert from 'node:assert/strict';
import { runAnalysisDemo, runHotpatchDemo, runOrchestrationDemo } from '../../examples/scenarios.js';
import { runKitCoverage } from '../../tools/coverage/run-coverage.js';

test('analysis demo: probe -> baseline -> candidate -> diff -> artifacts, read-only game state', async () => {
  const res = await runAnalysisDemo();
  assert.equal(res.scenario, 'dynamic-analysis');
  assert.equal(res.mode, 'harness');
  assert.equal(res.read_only_game_state, true);
  assert.equal(res.baseline.count, 6);
  assert.equal(res.baseline.avg, 8);
  assert.equal(res.candidate.avg, 4);
  assert.equal(res.diff.verdict, 'improved');
  assert.equal(res.artifacts.length, 2);
  assert.ok(res.artifacts.every((a) => a.storage_uri.startsWith('artifact://artifacts/')));
  assert.ok(res.disk.usedBytes <= res.disk.budget.totalBytes);
});

test('hotpatch demo: full lifecycle with verification, idempotent replay and rollback', async () => {
  const res = await runHotpatchDemo();
  assert.equal(res.scenario, 'hotpatch-closed-loop');
  assert.deepEqual(res.patch_states, ['DISCOVERED', 'ANALYZED', 'PROPOSED', 'APPROVED', 'SNAPSHOTTED', 'APPLIED', 'VERIFYING', 'SUCCEEDED', 'ROLLED_BACK']);
  assert.equal(res.applied.idempotent_replay, true);
  assert.equal(res.verified.ok, true);
  assert.equal(res.reverted.state, 'ROLLED_BACK');
  assert.deepEqual(res.reverted.restored_versions, { phone: 1 });
  assert.equal(res.after_rollback_frame.frame_ms, 8);
  assert.equal(res.after_rollback_frame.dispatch, 'default');
  assert.equal(res.diff.verdict, 'improved');
  assert.equal(res.task.task.status, 'SUCCEEDED');
  assert.equal(res.artifacts.length, 2);
});

test('SA-1 -> SA-2 -> SA-3 -> SA-4 orchestration demo with dependency order, consumption, verification, compat smoke and rollback', async () => {
  const res = await runOrchestrationDemo();
  assert.equal(res.scenario, 'SA-1->SA-2->SA-3->SA-4');
  assert.equal(res.mode, 'harness');
  assert.equal(res.single_game_process, true);
  assert.deepEqual(res.trace[0], { step: 'submit', states: { 'SA-1': 'READY', 'SA-2': 'BLOCKED', 'SA-3': 'BLOCKED', 'SA-4': 'BLOCKED' } });
  assert.equal(res.trace[1].SA2, 'READY');
  assert.equal(res.trace[2].SA3, 'READY');
  assert.equal(res.trace[3].SA4, 'READY');
  assert.deepEqual(res.final_states, { 'SA-1': 'SUCCEEDED', 'SA-2': 'SUCCEEDED', 'SA-3': 'SUCCEEDED', 'SA-4': 'SUCCEEDED' });
  assert.deepEqual(res.patch_history, ['DISCOVERED', 'ANALYZED', 'PROPOSED', 'APPROVED', 'SNAPSHOTTED', 'APPLIED', 'VERIFYING', 'SUCCEEDED', 'ROLLED_BACK']);
  assert.equal(res.rollback.state, 'ROLLED_BACK');
  assert.deepEqual(res.rollback.restored_versions, { phone: 1 });
  assert.equal(res.rollback.frame_after_rollback.frame_ms, 8);
  assert.equal(res.larp_city_compat_smoke.profile, 'larp-series-s');
  assert.equal(res.larp_city_compat_smoke.render_ok, true);
  assert.equal(res.cross_profile_used_copy, false);
  assert.deepEqual([...res.checkpoints].sort(), ['SA-1', 'SA-2', 'SA-3', 'SA-4']);
  assert.ok(res.artifact_count >= 7);
  assert.ok(res.audit_entries > 40);
  assert.ok(res.disk.usedBytes <= res.disk.budget.totalBytes);
});

test('coverage summary tool agrees with P0/P1 rules and bounded coverage', async () => {
  const cov = await runKitCoverage();
  assert.equal(cov.ok, true);
  assert.equal(cov.kits.length, 6);
  for (const k of cov.kits) {
    assert.ok(k.total >= 70, `${k.kit} total ${k.total}`);
    assert.ok(k.automated > 0);
    assert.ok(k.uncovered > 0, `${k.kit} should explicitly list uncovered items`);
    assert.equal(k.p0_p1_uncovered, 0);
  }
});
