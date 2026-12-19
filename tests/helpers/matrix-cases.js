import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, makeTempDir } from './harness.js';
import { DiskGuard } from '../../core/disk-guard/index.js';
import { ViceKitError, ERROR_CODES } from '../../core/errors.js';
import { getPath, deepClone } from '../../core/util.js';

function deepEqual(a, b) {
  assert.deepStrictEqual(a, b);
}

function checkPath(obj, dotted, expected) {
  const actual = getPath(obj, dotted);
  assert.deepStrictEqual(actual, expected, `path '${dotted}' expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function expectErrorCode(err, expected, messageIncludes = null) {
  assert.ok(err, 'expected an error but call succeeded');
  const code = err.code ?? err.error?.code;
  if (expected !== undefined && expected !== null) {
    const allowed = Array.isArray(expected) ? expected : [expected];
    assert.ok(allowed.includes(code), `expected error code ${allowed.join('|')}, got ${code}: ${err.message}`);
  } else {
    assert.ok(typeof code === 'string' && code.startsWith('VK_E_'), `expected VK_E_* error, got ${code}: ${err.message}`);
  }
  if (messageIncludes) {
    assert.ok(String(err.message ?? '').includes(messageIncludes), `expected message to include '${messageIncludes}', got: ${err.message}`);
  }
}

async function runSteps(ctx, steps = []) {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const expect = step.expect ?? { ok: true };
    const stateKit = step.kit ?? ctx.defaultKit;
    const kernel = ctx.harness.kernel;
    const beforeVersion = kernel.hasResource(stateKit) ? kernel.getVersion(stateKit) : null;
    let result = null;
    let error = null;
    try {
      if (ctx.writeSession) {
        const def = kernel.getHandler(step.call);
        if (!def) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `API method not found: ${step.call}`);
        if (def.kind === 'write') {
          const opts = {};
          if (step.idempotency_key) opts.idempotency_key = step.idempotency_key;
          result = await ctx.harness.write(ctx.writeSession.session_id, step.call, step.args ?? {}, opts);
        } else {
          const opts = {};
          if (step.idempotency_key) opts.idempotency_key = step.idempotency_key;
          if (step.read_version !== undefined) opts.read_version = step.read_version;
          result = await ctx.harness.read(ctx.writeSession.session_id, step.call, step.args ?? {}, opts);
        }
      } else {
        const def = kernel.getHandler(step.call);
        if (!def) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `API method not found: ${step.call}`);
        const opts = {};
        if (step.idempotency_key) opts.idempotency_key = step.idempotency_key;
        if (step.read_version !== undefined) opts.read_version = step.read_version;
        result = await (def.kind === 'write' ? ctx.harness.write : ctx.harness.read)(ctx.readSession.session_id, step.call, step.args ?? {}, opts);
      }
    } catch (err) {
      error = err;
    }
    const label = `step[${i}] ${step.call}`;
    if (expect.ok === false) {
      assert.ok(error, `${label}: expected failure (${JSON.stringify(expect.error ?? 'VK_E_*')}) but call succeeded with ${JSON.stringify(result?.value)}`);
      expectErrorCode(error, expect.error, expect.messageIncludes ?? null);
    } else {
      assert.ok(!error, `${label}: unexpected failure ${error?.code}: ${error?.message}`);
      assert.ok(result && result.ok === true, `${label}: result.ok expected true`);
      if (expect.path) for (const [p, v] of Object.entries(expect.path)) checkPath(result.value, p, v);
      if (expect.statePath) {
        const state = kernel.getState(step.kit ?? expect.stateKit ?? ctx.defaultKit);
        for (const [p, v] of Object.entries(expect.statePath)) checkPath(state, p, v);
      }
      if (expect.versionIncrement !== undefined && beforeVersion !== null) {
        assert.equal(kernel.getVersion(stateKit) - beforeVersion, expect.versionIncrement, `${label}: resource version delta`);
      }
    }
  }
}

function makeStepContext(harness, item, { writeSession = null, readSession = null, defaultKit = item.kit } = {}) {
  return { harness, item, writeSession, readSession, defaultKit };
}

async function runKitSequence(item, params) {
  const kits = params.kits ?? [item.kit];
  const harness = await createHarness({
    kits,
    launcher: params.launcher ?? 'Harness',
    profile: params.profile ?? (params.launcher === 'Larp-City' ? 'larp-series-s' : 'vodaka-series-s'),
    diskBudget: params.diskBudget ?? {},
  });
  let writeSession = null;
  try {
    const grants = Array.isArray(params.grants) ? params.grants : null;
    const extra = Array.isArray(params.extra_grants) ? params.extra_grants : [];
    if (params.write === true) {
      const resources = params.write_resources ?? [item.kit];
      const permissions = grants ?? [...new Set([...harness.runtime.grantAllPermissions(), ...extra])];
      writeSession = await harness.openWrite(resources, {
        permissions,
        ai_id: params.ai_id ?? 'matrix-writer',
        ttl_ms: params.lease_ttl_ms ?? 20000,
        window_ttl_ms: params.window_ttl_ms ?? 15000,
        lock_timeout_ms: 1000,
      });
      const ctx = makeStepContext(harness, item, { writeSession, defaultKit: params.kit ?? item.kit });
      await runSteps(ctx, params.steps ?? []);
      await writeSession.finish();
      writeSession = null;
    } else {
      const permissions = grants ?? [`${params.kit ?? item.kit}.read`, ...extra];
      const readSession = harness.session({ permissions, ai_id: params.ai_id ?? 'matrix-reader', role: 'observer' });
      const ctx = makeStepContext(harness, item, { readSession, defaultKit: params.kit ?? item.kit });
      await runSteps(ctx, params.steps ?? []);
    }
  } finally {
    if (writeSession) await writeSession.abort('matrix_cleanup').catch(() => {});
    await harness.cleanup();
  }
}

async function runSandboxLuau(item, params) {
  const kits = params.kits ?? [item.kit];
  const harness = await createHarness({ kits, launcher: params.launcher ?? 'Harness', profile: params.profile ?? 'vodaka-series-s' });
  let writeCtx = null;
  let vmObj = null;
  try {
    const grants = Array.isArray(params.grants) ? params.grants : params.write ? harness.runtime.grantAllPermissions() : [`${item.kit}.read`, ...(params.extra_grants ?? [])];
    let taskId = null;
    if (params.write === true) {
      const perms = Array.isArray(params.grants) ? params.grants : harness.runtime.grantAllPermissions();
      writeCtx = await harness.openWrite(params.write_resources ?? [item.kit], { permissions: perms, ai_id: params.ai_id ?? 'matrix-luau', ttl_ms: 20000, window_ttl_ms: 15000 });
      taskId = writeCtx.task_id;
    }
    vmObj = await harness.attachVm({
      source: params.source,
      permissions: grants,
      ai_id: params.ai_id ?? 'matrix-luau',
      role: 'script',
      task_id: taskId,
      memoryBytes: params.memory_bytes ?? 8 * 1024 * 1024,
      loadBudget: params.load_budget ?? 200000,
    });
    let result;
    if (!vmObj.loaded.ok) {
      result = vmObj.loaded;
    } else {
      result = await vmObj.vm.call(params.export ?? 'on_load', params.args ?? [], { budget: params.budget ?? 50000, timeoutMs: params.timeout_ms ?? 8000 });
    }
    const expect = params.expect ?? { ok: true };
    if (expect.ok === false) {
      assert.equal(result.ok, false, `expected Luau run to fail (${expect.error ?? 'VK_E_*'}), got value ${JSON.stringify(result.value)} logs=${JSON.stringify(result.logs)}`);
      expectErrorCode(result.error, expect.error, expect.messageIncludes ?? null);
    } else {
      assert.equal(result.ok, true, `expected Luau run to succeed, got ${result.error?.code}: ${result.error?.message} logs=${JSON.stringify(result.logs)}`);
    }
  } finally {
    if (vmObj?.vm) await vmObj.vm.destroy().catch(() => {});
    if (writeCtx) await writeCtx.abort('matrix_cleanup').catch(() => {});
    await harness.cleanup();
  }
}

async function runHotpatchCycle(item, params) {
  const kits = params.kits ?? [item.kit];
  const harness = await createHarness({ kits, launcher: params.launcher ?? 'Harness', profile: params.profile ?? 'vodaka-series-s' });
  const { runtime } = harness;
  const o = runtime.orchestrator;
  const hp = runtime.hotpatchManager;
  const taskId = `task_${item.id}_${Math.random().toString(16).slice(2, 8)}`;
  const aiId = params.ai_id ?? 'matrix-hotpatcher';
  const writeResources = params.write_resources ?? [item.kit];
  let session = null;
  let window = null;
  try {
    o.submit_task({
      task_id: taskId,
      ai_id: aiId,
      role: 'builder',
      read_resources: params.read_resources ?? [item.kit],
      write_resources: writeResources,
      permissions: runtime.grantAllPermissions(),
      allow_state_change: true,
      patch_type: params.patch_type,
      expected_artifacts: [],
      priority: 1,
    });
    await o.start_task(taskId, { ai_id: aiId, lease_ttl_ms: 20000 });
    session = harness.session({ ai_id: aiId, role: 'builder', task_id: taskId, permissions: runtime.grantAllPermissions() });

    const evidence = runtime.artifactStore.writeArtifact({
      task_id: taskId,
      type: 'hotpatch_evidence',
      resource_versions: runtime.kernel.resourceVersions(),
      data: { matrix_item_id: item.id, target: params.target, patch_type: params.patch_type, note: 'matrix automation evidence (synthetic harness runtime)' },
      trace_id: 'matrix',
    });
    const discovered = hp.discover({
      task_id: taskId,
      target: params.target,
      patch_type: params.patch_type,
      matrix_item_id: item.id,
      evidence_artifact_ids: [evidence.artifact_id],
      trace_id: 'matrix',
    });
    hp.analyze(discovered.patch_id, {
      original: params.original ?? {},
      patched: params.patched ?? {},
      preconditions: params.preconditions ?? [],
      verification_plan: params.verification_plan ?? [{ type: 'custom', name: 'ok' }],
      rollback_plan: params.rollback_plan ?? { strategy: 'snapshot_restore', snapshot_scope: writeResources },
      description: params.description ?? `matrix ${item.id}: ${item.scenario}`,
      disk_budget: { spill_snapshot: params.disk_budget?.spill_snapshot === true, max_snapshot_bytes: params.disk_budget?.max_snapshot_bytes ?? 128 * 1024 },
    });
    hp.propose(discovered.patch_id, { proposed_by: aiId });
    o.approve_patch(discovered.patch_id, { approver: 'matrix-approver', note: item.id });
    window = await o.request_write_window(taskId, writeResources, { timeout_ms: 1000, ttl_ms: 15000 });

    const applyRes = await runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: discovered.patch_id });
    assert.equal(applyRes.ok, true, 'patch apply must succeed');
    if (params.idempotent === true) {
      const applyAgain = await runtime.runtimeAgent.apply_hotpatch({ session_id: session.session_id, patch_id: discovered.patch_id });
      assert.equal(applyAgain.ok, true);
      assert.equal(applyAgain.idempotent, true, 're-applying an identical active patch must be idempotent');
      assert.equal(hp.getPatch(discovered.patch_id).idempotent_replays, 1);
    }

    const stepCtx = makeStepContext(harness, item, { writeSession: { session_id: session.session_id, task_id: taskId }, defaultKit: params.kit ?? item.kit });
    await runSteps(stepCtx, params.after_apply ?? []);

    const verification = params.verification ?? { passed: true, checks: { ok: true } };
    const verifyRes = await runtime.runtimeAgent.verify_hotpatch({ session_id: session.session_id, patch_id: discovered.patch_id, ...deepClone(verification) });
    const expectVerifyOk = params.expect_verify_ok ?? params.options?.expect_verify_ok ?? true;
    assert.equal(verifyRes.ok, expectVerifyOk, `verify result ok=${verifyRes.ok}, expected ${expectVerifyOk}; failures=${JSON.stringify(verifyRes.failures)}`);
    if (expectVerifyOk === false) {
      assert.equal(verifyRes.state, 'ROLLED_BACK');
      assert.equal(verifyRes.rolledBack, true);
    }

    if (expectVerifyOk === true && params.rollback_after_success !== false) {
      const rb = await runtime.runtimeAgent.revert_hotpatch({ session_id: session.session_id, patch_id: discovered.patch_id, reason: 'matrix_rollback_after_success' });
      assert.equal(rb.ok, true);
      assert.equal(rb.state, 'ROLLED_BACK');
    }

    await runSteps(stepCtx, params.after_rollback ?? []);

    // Finish orchestration task cleanly (after rollback / verification).
    const task = o.getTask(taskId);
    if (task.status === 'RUNNING') {
      await o.complete_task(taskId, { artifact_ids: [evidence.artifact_id], verification: { passed: true, source: 'matrix' } });
    }
    window = null;
  } finally {
    if (window) {
      try {
        o.release_write_window(window.window_id, { reason: 'matrix_cleanup' });
      } catch {
        // ignore
      }
    }
    try {
      const task = o.getTask(taskId);
      if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(task.status)) await o.cancel_task(taskId, { reason: 'matrix_cleanup' });
    } catch {
      // ignore
    }
    if (session) {
      try {
        runtime.runtimeAgent.detach_session(session.session_id);
      } catch {
        // ignore
      }
    }
    await harness.cleanup();
  }
}

async function runConcurrencyCase(item, params) {
  const kits = params.kits ?? [item.kit];
  const harness = await createHarness({ kits, launcher: params.launcher ?? 'Harness', profile: params.profile ?? 'vodaka-series-s' });
  let wctx = null;
  try {
    const type = params.type;
    const count = params.count ?? 5;
    if (type === 'parallel_reads') {
      const s = harness.session({ permissions: params.grants ?? harness.runtime.grantAllPermissions(), ai_id: 'reader' });
      const method = params.method ?? `${item.kit}.getState`;
      const results = await Promise.all(Array.from({ length: count }, () => harness.read(s.session_id, method, params.args ?? {})));
      assert.equal(results.length, count);
      for (const r of results) assert.equal(r.ok, true);
      const versions = new Set(results.map((r) => r.resource_version));
      assert.equal(versions.size, 1, 'parallel reads should observe a single consistent resource version');
    } else if (type === 'serialized_writes') {
      const resources = params.write_resources ?? [item.kit];
      wctx = await harness.openWrite(resources, { permissions: harness.runtime.grantAllPermissions(), ai_id: 'writer', ttl_ms: 20000, window_ttl_ms: 15000 });
      const before = harness.kernel.getVersion(item.kit);
      const results = await Promise.all(Array.from({ length: count }, () => harness.write(wctx.session_id, params.method, params.args ?? {})));
      assert.equal(results.length, count);
      for (const r of results) assert.equal(r.ok, true);
      assert.equal(harness.kernel.getVersion(item.kit) - before, count, 'each serialized write must bump the resource version once');
      await wctx.finish();
      wctx = null;
    } else if (type === 'idempotent_duplicate') {
      const resources = params.write_resources ?? [item.kit];
      wctx = await harness.openWrite(resources, { permissions: harness.runtime.grantAllPermissions(), ai_id: 'writer', ttl_ms: 20000, window_ttl_ms: 15000 });
      const before = harness.kernel.getVersion(item.kit);
      const key = params.idempotency_key ?? 'matrix-same-key';
      const [a, b] = await Promise.all([
        harness.write(wctx.session_id, params.method, params.args ?? {}, { idempotency_key: key }),
        harness.write(wctx.session_id, params.method, params.args ?? {}, { idempotency_key: key }),
      ]);
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.equal(harness.kernel.getVersion(item.kit) - before, 1, 'duplicate idempotency key must change state exactly once');
      assert.equal(a.command_id, b.command_id, 'duplicate call must return the first command result');
      await wctx.finish();
      wctx = null;
    } else if (type === 'stale_read_version') {
      const resources = params.write_resources ?? [item.kit];
      const readS = harness.session({ permissions: harness.runtime.grantAllPermissions(), ai_id: 'reader' });
      const first = await harness.read(readS.session_id, params.read_method ?? `${item.kit}.getState`, {});
      assert.equal(first.ok, true);
      const staleVersion = first.resource_version;
      wctx = await harness.openWrite(resources, { permissions: harness.runtime.grantAllPermissions(), ai_id: 'writer', ttl_ms: 20000, window_ttl_ms: 15000 });
      const wr = await harness.write(wctx.session_id, params.write_method, params.args ?? {});
      assert.equal(wr.ok, true);
      let err = null;
      try {
        await harness.read(readS.session_id, params.read_method ?? `${item.kit}.getState`, {}, { read_version: staleVersion });
      } catch (e) {
        err = e;
      }
      expectErrorCode(err, ERROR_CODES.READ_VERSION);
      await wctx.finish();
      wctx = null;
    } else {
      assert.fail(`unknown concurrency case type: ${type}`);
    }
  } finally {
    if (wctx) await wctx.abort('matrix_cleanup').catch(() => {});
    await harness.cleanup();
  }
}

async function runDiskGuardCase(item, params) {
  const type = params.type;
  if (type === 'full_dump_denied') {
    const harness = await createHarness({ kits: [item.kit] });
    try {
      const session = harness.session({ permissions: harness.runtime.grantAllPermissions(), ai_id: 'disk-tester' });
      let err = null;
      try {
        await harness.runtime.runtimeAgent.snapshot_memory({ session_id: session.session_id, kits: [item.kit], full_memory: true });
      } catch (e) {
        err = e;
      }
      expectErrorCode(err, ERROR_CODES.FULL_DUMP_DENIED);
      let err2 = null;
      try {
        harness.diskGuard.assertNotFullDump({ fullDump: true });
      } catch (e) {
        err2 = e;
      }
      expectErrorCode(err2, ERROR_CODES.FULL_DUMP_DENIED);
    } finally {
      await harness.cleanup();
    }
    return;
  }
  if (type === 'snapshot_spill_denied') {
    const harness = await createHarness({ kits: [item.kit] });
    try {
      const session = harness.session({ permissions: harness.runtime.grantAllPermissions(), ai_id: 'disk-tester' });
      let err = null;
      try {
        await harness.runtime.runtimeAgent.snapshot_memory({ session_id: session.session_id, kits: [item.kit], reason: 'oversized_spill_test', spill: true, max_bytes: 64 });
      } catch (e) {
        err = e;
      }
      expectErrorCode(err, ERROR_CODES.SNAPSHOT_DENIED);
    } finally {
      await harness.cleanup();
    }
    return;
  }
  const temp = makeTempDir(`disk-${item.id}`);
  try {
    if (type === 'artifact_budget') {
      const dg = new DiskGuard({
        rootDir: path.join(temp.dir, 'data'),
        budget: { totalBytes: 8192, categoryBytes: { artifacts: 1024, traces: 512, snapshots: 512, logs: 1024, ledger: 512 }, maxArtifactBytes: 1024 },
      });
      dg.write('artifacts', 'small-a.bin', Buffer.alloc(700, 0x41), { compress: 'none' });
      dg.write('artifacts', 'small-b.bin', Buffer.alloc(700, 0x42), { compress: 'none' });
      const st = dg.status();
      assert.ok(st.categories.artifacts.usedBytes <= 1024, `artifact category exceeded budget: ${st.categories.artifacts.usedBytes}`);
      assert.ok(st.usedBytes <= 8192);
      let err = null;
      try {
        dg.write('artifacts', 'too-big.bin', Buffer.alloc(2048, 0x43), { compress: 'none' });
      } catch (e) {
        err = e;
      }
      expectErrorCode(err, ERROR_CODES.DISK_BUDGET);
    } else if (type === 'rotation') {
      const dg = new DiskGuard({
        rootDir: path.join(temp.dir, 'data'),
        budget: { totalBytes: 16384, categoryBytes: { artifacts: 1024, traces: 512, snapshots: 512, logs: 4096, ledger: 512 }, maxLogFileBytes: 300, maxLogFiles: 2 },
      });
      for (let i = 0; i < 8; i++) dg.appendLog('mod', `line-${i}-` + 'x'.repeat(220));
      const logFiles = fs.readdirSync(path.join(dg.rootDir, 'logs')).filter((f) => f.endsWith('.log'));
      assert.ok(logFiles.length <= 2, `log rotation kept too many files: ${logFiles.join(', ')}`);
      const st = dg.status();
      assert.ok(st.categories.logs.usedBytes <= 4096);
    } else if (type === 'cleanup_expired') {
      const dg = new DiskGuard({ rootDir: path.join(temp.dir, 'data'), budget: { retentionMs: 1000 } });
      const w = dg.write('artifacts', 'old.bin', Buffer.alloc(64, 1), { compress: 'none' });
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(dg.rootDir, 'artifacts', w.name), old, old);
      const res = dg.cleanupExpired(Date.now());
      assert.ok(res.removed >= 1, 'expired artifact should be removed');
      assert.equal(dg.status().categories.artifacts.files, 0);
    } else {
      assert.fail(`unknown disk_guard case type: ${type}`);
    }
  } finally {
    temp.cleanup();
  }
}

/**
 * Execute a matrix item's automation spec against the real runtime. Throws on
 * any mismatch so the per-item node:test assertion fails with a clear message.
 */
export async function runAutomation(item, automation) {
  assert.ok(automation && typeof automation === 'object', `item ${item.id} has no automation`);
  const { case: caseName, params = {} } = automation;
  switch (caseName) {
    case 'kit_sequence':
      return runKitSequence(item, params);
    case 'sandbox_luau':
      return runSandboxLuau(item, params);
    case 'hotpatch_cycle':
      return runHotpatchCycle(item, params);
    case 'concurrency':
      return runConcurrencyCase(item, params);
    case 'disk_guard':
      return runDiskGuardCase(item, params);
    default:
      throw new Error(`unsupported automation case '${caseName}' for item ${item.id}`);
  }
}
