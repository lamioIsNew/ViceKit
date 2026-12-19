import { createHarness } from '../tests/helpers/harness.js';
import { compareMetrics, summarize } from '../core/analysis/statistics.js';
import { nowIso } from '../core/util.js';

/**
 * Closed-loop dynamic analysis demo (read-only game state, small artifacts).
 * Runs on the deterministic compatibility-layer harness, not a live game.
 */
export async function runAnalysisDemo() {
  const h = await createHarness({ kits: ['phone'], instance: { instance_id: 'demo-analysis' } });
  const startedAt = nowIso();
  try {
    const session = h.session({ ai_id: 'observer-demo', role: 'observer', permissions: h.grantAll() });
    const probe = h.runtime.runtimeAgent.register_probe({
      session_id: session.session_id,
      kit: 'phone',
      point: 'phone.frame',
      sample_limit: 128,
      task_id: 'DEMO-ANALYSIS',
    });
    const works = [12, 12, 14, 12, 12, 12];
    for (const frameMs of works) await h.read(session.session_id, 'phone.renderFrame', { frameMs });
    const samples = h.runtime.probeRegistry.getSamples(probe.probe_id);
    const baselineSeries = h.runtime.probeRegistry.series(probe.probe_id, 'frame_ms');
    const baseline = summarize(baselineSeries);

    // Candidate run: reduce the render budget via a temporary in-memory override.
    const restore = h.kernel.setConfigOverride('phone', 'renderBudgetMs', 4, { patchId: 'demo-analysis' });
    h.runtime.probeRegistry.clearSamples(probe.probe_id);
    for (const frameMs of works) await h.read(session.session_id, 'phone.renderFrame', { frameMs });
    const candidate = summarize(h.runtime.probeRegistry.series(probe.probe_id, 'frame_ms'));
    h.kernel.clearConfigOverride('phone', 'renderBudgetMs', { restore: restore.previous });

    const diff = compareMetrics(baseline, candidate, { metric: 'phone.frame_ms', regressionThresholdPct: 10 });
    const trace = h.runtime.artifactStore.writeArtifact({
      task_id: 'DEMO-ANALYSIS',
      type: 'trace',
      resource_versions: h.kernel.resourceVersions(),
      data: { probe: h.runtime.probeRegistry.describe(probe.probe_id), samples: samples.length, baseline_series: baselineSeries },
    });
    const diffArtifact = h.runtime.artifactStore.writeArtifact({
      task_id: 'DEMO-ANALYSIS',
      type: 'diff_report',
      resource_versions: h.kernel.resourceVersions(),
      data: diff,
    });
    h.runtime.runtimeAgent.unregister_probe({ session_id: session.session_id, probe_id: probe.probe_id });
    h.runtime.runtimeAgent.detach_session(session.session_id);
    return {
      scenario: 'dynamic-analysis',
      mode: 'harness',
      startedAt,
      finishedAt: nowIso(),
      probe: h.runtime.probeRegistry.describe ? { probe_id: probe.probe_id, point: probe.point, samples: samples.length } : null,
      baseline,
      candidate,
      diff,
      artifacts: [trace, diffArtifact],
      hotpath: { top: h.runtime.kernel.getCallStats() },
      disk: h.diskGuard.status(),
      audit_entries: h.runtime.audit.count(),
      read_only_game_state: true,
    };
  } finally {
    await h.cleanup();
  }
}

/** Full hotpatch lifecycle demo: evidence -> proposal -> approval -> write window -> apply -> verify -> rollback. */
export async function runHotpatchDemo() {
  const h = await createHarness({ kits: ['phone'], instance: { instance_id: 'demo-hotpatch' } });
  const { runtime } = h;
  const o = runtime.orchestrator;
  const hp = runtime.hotpatchManager;
  const startedAt = nowIso();
  try {
    o.submit_task({ task_id: 'DEMO-HP', ai_id: 'builder-demo', role: 'builder', priority: 1, read_resources: ['phone'], write_resources: ['phone'], permissions: runtime.grantAllPermissions(), allow_state_change: true, patch_type: 'config_hot', expected_artifacts: ['performance_metrics'], snapshot_scope: ['phone'] });
    await o.start_task('DEMO-HP', { ai_id: 'builder-demo', lease_ttl_ms: 30000 });
    const session = h.session({ ai_id: 'builder-demo', role: 'builder', task_id: 'DEMO-HP', permissions: runtime.grantAllPermissions() });

    // 1. Observe baseline through a probe.
    const probe = runtime.runtimeAgent.register_probe({ session_id: session.session_id, kit: 'phone', point: 'phone.frame', sample_limit: 64, task_id: 'DEMO-HP' });
    for (let i = 0; i < 6; i++) await h.read(session.session_id, 'phone.renderFrame', { frameMs: 12 });
    const baseline = summarize(runtime.probeRegistry.series(probe.probe_id, 'frame_ms'));
    const trace = runtime.artifactStore.writeArtifact({ task_id: 'DEMO-HP', type: 'trace', data: { baseline, samples: runtime.probeRegistry.getSamples(probe.probe_id) }, resource_versions: h.kernel.resourceVersions() });

    // 2. Propose + approve.
    const patch = hp.discover({ task_id: 'DEMO-HP', target: { kit: 'phone', key: 'renderBudgetMs' }, patch_type: 'config_hot', matrix_item_id: 'PHONE-HOTPATCH-001', evidence_artifact_ids: [trace.artifact_id] });
    hp.analyze(patch.patch_id, {
      original: { value: 8 },
      patched: { value: 4 },
      preconditions: [{ config: 'phone.renderBudgetMs', op: 'eq', value: 8 }],
      verification_plan: [{ type: 'metric_lte', metric: 'frame_ms', value: 4.5 }, { type: 'custom', name: 'ui_correct' }],
      rollback_plan: { strategy: 'snapshot_restore', snapshot_scope: ['phone'] },
      description: 'Reduce PhoneKit render budget from 8ms to 4ms to lower frame cost.',
      idempotency_key: 'demo-phone-render-budget',
    });
    hp.propose(patch.patch_id, { proposed_by: 'builder-demo' });
    o.approve_patch(patch.patch_id, { approver: 'demo-approver', note: 'low risk config hotpatch with rollback' });

    // 3. Write window + apply + verify.
    const win = await o.request_write_window('DEMO-HP', ['phone'], { timeout_ms: 1000, ttl_ms: 10000 });
    const applied = await runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id });
    const idempotent = await runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id });
    runtime.probeRegistry.clearSamples(probe.probe_id);
    for (let i = 0; i < 6; i++) await h.read(session.session_id, 'phone.renderFrame', { frameMs: 12 });
    const candidate = summarize(runtime.probeRegistry.series(probe.probe_id, 'frame_ms'));
    const diff = compareMetrics(baseline, candidate, { metric: 'phone.frame_ms', regressionThresholdPct: 10 });
    const metricsArtifact = runtime.artifactStore.writeArtifact({ task_id: 'DEMO-HP', type: 'performance_metrics', data: { baseline, candidate, diff }, resource_versions: h.kernel.resourceVersions() });
    const verified = await runtime.runtimeAgent.verify_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id, passed: true, metrics: { frame_ms: candidate.p95 }, checks: { ui_correct: true } });
    runtime.runtimeAgent.unregister_probe({ session_id: session.session_id, probe_id: probe.probe_id });

    // 4. Complete task, then hot-unload (rollback) and verify restoration.
    await o.commit_checkpoint('DEMO-HP', { artifact_ids: [trace.artifact_id, metricsArtifact.artifact_id], summary: 'hotpatch verified' });
    await o.complete_task('DEMO-HP', { verification: { passed: true, source: 'hotpatch-demo' } });
    const reverted = await runtime.runtimeAgent.revert_hotpatch({ session_id: session.session_id, patch_id: patch.patch_id, reason: 'demo_hot_unload' });
    const after = (await h.read(session.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    runtime.runtimeAgent.detach_session(session.session_id);
    return {
      scenario: 'hotpatch-closed-loop',
      mode: 'harness',
      startedAt,
      finishedAt: nowIso(),
      task: o.get_status('DEMO-HP'),
      window: win,
      patch_states: hp.getPatch(patch.patch_id).history.map((x) => x.state),
      applied: { state: applied.state, snapshot: applied.snapshot, idempotent_replay: idempotent.idempotent },
      baseline,
      candidate,
      diff,
      verified: { ok: verified.ok, state: verified.state },
      reverted: { state: reverted.state, restored_versions: reverted.restored_versions },
      after_rollback_frame: after,
      artifacts: [trace, metricsArtifact],
      audit_entries: runtime.audit.count(),
      disk: h.diskGuard.status(),
    };
  } finally {
    await h.cleanup();
  }
}

/** SA-1 -> SA-2 -> SA-3 -> SA-4 orchestration demo on a single game instance. */
export async function runOrchestrationDemo() {
  const h = await createHarness({ kits: ['phone'], instance: { instance_id: 'demo-orchestrator' } });
  const { runtime } = h;
  const o = runtime.orchestrator;
  const hp = runtime.hotpatchManager;
  const grants = runtime.grantAllPermissions();
  const startedAt = nowIso();
  const traceLog = [];
  try {
    const base = { permissions: grants };
    o.submit_task({ task_id: 'SA-1', ai_id: 'observer-1', role: 'observer', priority: 1, read_resources: ['phone'], write_resources: [], patch_type: 'read_only_analysis', expected_artifacts: ['trace', 'hot_paths'], allow_state_change: false, ...base });
    o.submit_task({ task_id: 'SA-2', ai_id: 'analyzer-2', role: 'analyzer', priority: 2, read_resources: ['phone'], write_resources: [], patch_type: 'read_only_analysis', expected_artifacts: ['diff_report', 'patch_description'], dependencies: ['SA-1'], allow_state_change: false, ...base });
    o.submit_task({ task_id: 'SA-3', ai_id: 'builder-3', role: 'builder', priority: 3, read_resources: ['phone'], write_resources: ['phone'], patch_type: 'config_hot', expected_artifacts: ['hotpatch_evidence', 'performance_metrics'], dependencies: ['SA-2'], allow_state_change: true, ...base });
    o.submit_task({ task_id: 'SA-4', ai_id: 'verifier-4', role: 'verifier', priority: 4, read_resources: ['phone'], write_resources: [], patch_type: 'read_only_analysis', expected_artifacts: ['diff_report'], dependencies: ['SA-3'], allow_state_change: false, ...base });
    traceLog.push({ step: 'submit', states: Object.fromEntries(['SA-1', 'SA-2', 'SA-3', 'SA-4'].map((id) => [id, o.get_status(id).task.status])) });
    if (o.get_status('SA-2').task.status !== 'BLOCKED') throw new Error('SA-2 must start BLOCKED');

    // ---------------- SA-1: read-only observer captures PhoneKit render probe ----------------
    await o.start_task('SA-1', { ai_id: 'observer-1', lease_ttl_ms: 30000 });
    const s1 = h.session({ ai_id: 'observer-1', role: 'observer', task_id: 'SA-1', permissions: grants });
    const probe = runtime.runtimeAgent.register_probe({ session_id: s1.session_id, task_id: 'SA-1', kit: 'phone', point: 'phone.frame', sample_limit: 256 });
    h.kernel.setConfigOverride('phone', 'renderBudgetMs', 8, { patchId: null });
    for (const work of [12, 13, 11, 12, 14, 12, 12, 13]) await h.read(s1.session_id, 'phone.renderFrame', { frameMs: work });
    const samples = runtime.probeRegistry.getSamples(probe.probe_id);
    const baseline = summarize(runtime.probeRegistry.series(probe.probe_id, 'frame_ms'));
    const hotpath = runtime.probeRegistry.summarizeTask('SA-1');
    const traceArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-1', type: 'trace', resource_versions: h.kernel.resourceVersions(), data: { probe_id: probe.probe_id, point: probe.point, samples, frame_series: runtime.probeRegistry.series(probe.probe_id, 'frame_ms') } });
    const hotArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-1', type: 'hot_paths', resource_versions: h.kernel.resourceVersions(), data: { hotpath, baseline, calls: h.kernel.getCallStats() } });
    runtime.runtimeAgent.unregister_probe({ session_id: s1.session_id, probe_id: probe.probe_id });
    o.commit_checkpoint('SA-1', { artifact_ids: [traceArt.artifact_id, hotArt.artifact_id], summary: 'probe trace + hot paths' });
    await o.complete_task('SA-1', { verification: { passed: true, checks: { trace_published: true } } });
    runtime.runtimeAgent.detach_session(s1.session_id);
    traceLog.push({ step: 'SA-1 complete', SA2: o.get_status('SA-2').task.status });

    // ---------------- SA-2: analyzer consumes SA-1 artifacts and proposes a patch ----------------
    const st2 = await o.start_task('SA-2', { ai_id: 'analyzer-2', lease_ttl_ms: 30000 });
    const s2 = h.session({ ai_id: 'analyzer-2', role: 'analyzer', task_id: 'SA-2', permissions: grants });
    for (const input of st2.input_artifacts) o.consume_artifact('SA-2', input.artifact_id);
    const upstreamTrace = runtime.artifactStore.readArtifact(traceArt.artifact_id);
    const baselineFromArtifact = summarize(upstreamTrace.data.frame_series);
    const proposal = hp.discover({ task_id: 'SA-3', target: { kit: 'phone', key: 'renderBudgetMs' }, patch_type: 'config_hot', matrix_item_id: 'PHONE-HOTPATCH-001', evidence_artifact_ids: [traceArt.artifact_id, hotArt.artifact_id] });
    hp.analyze(proposal.patch_id, {
      original: { value: 8 },
      patched: { value: 4 },
      preconditions: [{ config: 'phone.renderBudgetMs', op: 'eq', value: 8 }],
      verification_plan: [{ type: 'metric_lte', metric: 'frame_ms', value: 4.5 }, { type: 'custom', name: 'ui_correct' }],
      rollback_plan: { strategy: 'snapshot_restore', snapshot_scope: ['phone'] },
      description: 'SA-2 proposal: lower PhoneKit render budget 8ms -> 4ms based on SA-1 trace.',
      idempotency_key: 'sa2-phone-render-budget',
      disk_budget: { spill_snapshot: false, max_snapshot_bytes: 131072 },
    });
    hp.propose(proposal.patch_id, { proposed_by: 'analyzer-2' });
    const diffArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-2', type: 'diff_report', resource_versions: h.kernel.resourceVersions(), data: { baseline: baselineFromArtifact, expected_frame_ms: 4, expected_delta_pct: -50, consumed: st2.input_artifacts, proposal: hp.getPatch(proposal.patch_id) } });
    const descArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-2', type: 'patch_description', resource_versions: h.kernel.resourceVersions(), data: hp.getPatch(proposal.patch_id) });
    o.commit_checkpoint('SA-2', { artifact_ids: [diffArt.artifact_id, descArt.artifact_id], summary: 'diff + patch proposal' });
    await o.complete_task('SA-2', { verification: { passed: true, checks: { evidence_linked: true } } });
    runtime.runtimeAgent.detach_session(s2.session_id);
    traceLog.push({ step: 'SA-2 complete', SA3: o.get_status('SA-3').task.status, patch_id: proposal.patch_id });

    // ---------------- SA-3: builder approves, opens window, applies, verifies ----------------
    const st3 = await o.start_task('SA-3', { ai_id: 'builder-3', lease_ttl_ms: 30000 });
    const s3 = h.session({ ai_id: 'builder-3', role: 'builder', task_id: 'SA-3', permissions: grants });
    for (const input of st3.input_artifacts) o.consume_artifact('SA-3', input.artifact_id);
    o.approve_patch(proposal.patch_id, { approver: 'orchestrator-approver', note: 'SA-3 write window request' });
    const win = await o.request_write_window('SA-3', ['phone'], { timeout_ms: 1000, ttl_ms: 10000 });
    const applied = await runtime.runtimeAgent.apply_hotpatch({ session_id: s3.session_id, patch_id: proposal.patch_id });
    const appliedTwice = await runtime.runtimeAgent.apply_hotpatch({ session_id: s3.session_id, patch_id: proposal.patch_id });
    const frame = (await h.read(s3.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
    const candidate = summarize([frame.frame_ms, frame.frame_ms, frame.frame_ms]);
    const verified = await runtime.runtimeAgent.verify_hotpatch({ session_id: s3.session_id, patch_id: proposal.patch_id, passed: true, metrics: { frame_ms: candidate.p95 }, checks: { ui_correct: true } });
    const hpEvidence = runtime.artifactStore.writeArtifact({ task_id: 'SA-3', type: 'hotpatch_evidence', resource_versions: h.kernel.resourceVersions(), data: { patch_id: proposal.patch_id, window: win, applied: applied.patch, idempotent: appliedTwice.idempotent, verified: { ok: verified.ok, state: verified.state } } });
    const perfArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-3', type: 'performance_metrics', resource_versions: h.kernel.resourceVersions(), data: { frame, baseline: baselineFromArtifact, candidate } });
    o.commit_checkpoint('SA-3', { artifact_ids: [hpEvidence.artifact_id, perfArt.artifact_id], summary: 'patch applied and verified' });
    await o.complete_task('SA-3', { verification: { passed: true, checks: { patch_verified: true, idempotent: appliedTwice.idempotent } } });
    runtime.runtimeAgent.detach_session(s3.session_id);
    traceLog.push({ step: 'SA-3 complete', SA4: o.get_status('SA-4').task.status });

    // ---------------- SA-4: verifier regression + Larp-City profile compatibility smoke ----------------
    const st4 = await o.start_task('SA-4', { ai_id: 'verifier-4', lease_ttl_ms: 30000 });
    const s4 = h.session({ ai_id: 'verifier-4', role: 'verifier', task_id: 'SA-4', permissions: grants });
    for (const input of st4.input_artifacts) o.consume_artifact('SA-4', input.artifact_id);
    const edited = runtime.artifactStore.readArtifact(hpEvidence.artifact_id);
    const liveFrame = (await h.read(s4.session_id, 'phone.renderFrame', { frameMs: 20 })).value;
    const stateAfter = (await h.read(s4.session_id, 'phone.getState', {})).value;
    // Cross-profile compatibility smoke uses the same kernel with Larp-City profile labels; no game copy is made.
    const larp = await createHarness({ kits: ['phone'], launcher: 'Larp-City', profile: 'larp-series-s', instance: { instance_id: 'demo-larp-cross' } });
    let compat;
    try {
      const ls = larp.session({ ai_id: 'compat-smoke', role: 'verifier', permissions: larp.grantAll() });
      const lsState = (await larp.read(ls.session_id, 'phone.getState')).value;
      compat = { profile: lsState.profile, power: lsState.power, render_ok: (await larp.read(ls.session_id, 'phone.renderFrame', { frameMs: 12 })).value.frame_ms === 8 };
    } finally {
      await larp.cleanup();
    }
    const regressionArt = runtime.artifactStore.writeArtifact({ task_id: 'SA-4', type: 'diff_report', resource_versions: h.kernel.resourceVersions(), data: { patched_frame: liveFrame, state_ui: stateAfter.ui.state, larp_compat: compat, evidence_seen: edited.data.patch_id, regressions: liveFrame.frame_ms <= 8 ? 0 : 1, consumed: st4.input_artifacts.map((a) => a.artifact_id) } });
    o.commit_checkpoint('SA-4', { artifact_ids: [regressionArt.artifact_id], summary: 'regression + Larp-City compatibility smoke' });
    await o.complete_task('SA-4', { verification: { passed: true, checks: { no_regression: liveFrame.frame_ms <= 8, compat_smoke: compat.render_ok === true } } });
    runtime.runtimeAgent.detach_session(s4.session_id);

    // After all tasks succeed, hot-unload the patch in memory (never persisted to game files).
    const rollback = await o.rollback(proposal.patch_id, { reason: 'demo_end_of_session_hot_unload' });
    const restoredFrame = (await h.read(h.session({ ai_id: 'post-check', role: 'reviewer', permissions: grants }).session_id, 'phone.renderFrame', { frameMs: 12 })).value;

    return {
      scenario: 'SA-1->SA-2->SA-3->SA-4',
      mode: 'harness',
      single_game_process: true,
      startedAt,
      finishedAt: nowIso(),
      trace: traceLog,
      final_states: Object.fromEntries(['SA-1', 'SA-2', 'SA-3', 'SA-4'].map((id) => [id, o.get_status(id).task.status])),
      patch_id: proposal.patch_id,
      patch_history: hp.getPatch(proposal.patch_id).history.map((x) => x.state),
      rollback: { state: rollback.state, restored_versions: rollback.restored_versions, frame_after_rollback: restoredFrame },
      larp_city_compat_smoke: compat,
      checkpoints: Object.keys(o.get_status().checkpoints),
      artifact_count: runtime.artifactStore.listArtifacts().length,
      audit_entries: runtime.audit.count(),
      event_cursor: runtime.eventBus.getCursor(),
      disk: h.diskGuard.status(),
      cross_profile_used_copy: false,
    };
  } finally {
    await h.cleanup();
  }
}
