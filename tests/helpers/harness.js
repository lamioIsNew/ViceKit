import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DiskGuard } from '../../core/disk-guard/index.js';
import { createGameRuntime, loadKitModules } from '../../core/runtime/game-runtime.js';
import { LuauProcessVm, DEFAULT_NATIVE_HOST } from '../../core/vm/luau-process-vm.js';
import { buildModSource, DEFAULT_SDK_DIR } from '../../core/sandbox/sdk-loader.js';
import { nowIso } from '../../core/util.js';

/** Create a temp directory outside the repository, under the approved opencode temp area. */
export function makeTempDir(prefix = 'vk-test') {
  const base = path.join(os.tmpdir(), 'opencode', 'vicekit-tests');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, `${prefix}-${randomBytes(4).toString('hex')}-`));
  return {
    dir,
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort on Windows file locks
      }
    },
  };
}

export async function createHarness({ kits = ['phone'], launcher = 'Harness', profile = 'vodaka-series-s', diskBudget = {}, matrixRegistry = null, instance = {}, clock = null, kitModules = null } = {}) {
  const temp = makeTempDir('harness');
  const diskGuard = new DiskGuard({ rootDir: path.join(temp.dir, 'data'), budget: diskBudget });
  const modules = kitModules ?? (await loadKitModules(kits));
  const runtime = await createGameRuntime({
    kitModules: modules,
    diskGuard,
    instance: { launcher, profile, ...instance },
    matrixRegistry,
    clock: clock ?? (() => new Date()),
  });
  const harness = {
    runtime,
    kernel: runtime.kernel,
    diskGuard,
    temp,
    tempDir: temp.dir,
    kits,
    async cleanup() {
      await runtime.dispose();
      temp.cleanup();
    },
    grantAll() {
      return runtime.grantAllPermissions();
    },
    session({ permissions = runtime.grantAllPermissions(), ai_id = 'tester', role = 'builder', task_id = null, write_window_id = null, session_id = null, trace_id = null } = {}) {
      return runtime.runtimeAgent.attach_session({ session_id, permissions, ai_id, role, task_id, write_window_id, trace_id });
    },
    async read(sessionId, method, args = {}, opts = {}) {
      return runtime.runtimeAgent.execute_read({ session_id: sessionId, method, args, ...opts });
    },
    async write(sessionId, method, args = {}, opts = {}) {
      return runtime.runtimeAgent.execute_write({ session_id: sessionId, method, args, ...opts });
    },
    /** Open an approved write window using a real orchestrator task + lease + session. */
    async openWrite(resources, { ai_id = 'writer', role = 'builder', permissions = runtime.grantAllPermissions(), task_id = null, ttl_ms = 10000, window_ttl_ms = 5000, lock_timeout_ms = 1000, extraTask = {} } = {}) {
      const tid = task_id ?? `task_${randomBytes(4).toString('hex')}`;
      runtime.orchestrator.submit_task({
        task_id: tid,
        ai_id,
        role,
        read_resources: resources,
        write_resources: resources,
        permissions,
        allow_state_change: true,
        patch_type: 'read_only_analysis',
        ...extraTask,
      });
      await runtime.orchestrator.start_task(tid, { ai_id, lease_ttl_ms: ttl_ms });
      const session = harness.session({ permissions, ai_id, role, task_id: tid });
      const win = await runtime.orchestrator.request_write_window(tid, resources, { timeout_ms: lock_timeout_ms, ttl_ms: window_ttl_ms });
      return {
        task_id: tid,
        window: win,
        session_id: session.session_id,
        lease_id: runtime.orchestrator.getTask(tid).lease_id,
        async finish(verification = { passed: true, source: 'test' }) {
          const task = runtime.orchestrator.getTask(tid);
          if (task.status === 'RUNNING') {
            await runtime.orchestrator.complete_task(tid, { artifact_ids: [], verification });
          }
          runtime.runtimeAgent.detach_session(session.session_id);
        },
        async abort(reason = 'test_abort') {
          const task = runtime.orchestrator.getTask(tid);
          if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(task.status)) {
            await runtime.orchestrator.cancel_task(tid, { reason });
          }
          try {
            runtime.runtimeAgent.detach_session(session.session_id);
          } catch {
            // already detached
          }
        },
      };
    },
    async withWrite(resources, fn, opts = {}) {
      const ctx = await harness.openWrite(resources, opts);
      try {
        const out = await fn(ctx);
        await ctx.finish();
        return out;
      } catch (err) {
        await ctx.abort('test_cleanup');
        throw err;
      }
    },
    async attachVm({ source, permissions = runtime.grantAllPermissions(), task_id = null, ai_id = 'mod', role = 'script', memoryBytes = 8 * 1024 * 1024, write_window_id = null, executablePath = DEFAULT_NATIVE_HOST, sdkDir = DEFAULT_SDK_DIR, sdkFiles = undefined, chunk = 'test.vck', loadBudget = 200000 } = {}) {
      const session = harness.session({ permissions, ai_id, role, task_id, write_window_id });
      const fullSource = buildModSource(source, { sdkDir, ...(sdkFiles ? { files: sdkFiles } : {}) });
      const vm = new LuauProcessVm({
        modId: `mod_${ai_id}`,
        memoryBytes,
        executablePath,
        hostRouter: (method, args) => runtime.runtimeAgent.invokeFromVm(write_window_id ? { session_id: session.session_id, write_window_id } : { session_id: session.session_id }, method, args),
      });
      const init = await vm.init();
      if (!init.ok) throw new Error(`VM init failed: ${init.error?.message}`);
      const loaded = await vm.load(fullSource, chunk, { budget: loadBudget });
      runtime.registeredVms.add(vm);
      return { vm, session, session_id: session.session_id, loaded, source: fullSource };
    },
  };
  return harness;
}

export function assertNoAbsolutePaths(text, label = 'text') {
  if (/[A-Za-z]:[\\/]/.test(text) && !text.includes('http://') && !text.includes('https://') && !text.includes('artifact://') && !text.includes('snapshot://')) {
    throw new Error(`${label} appears to contain an absolute host path`);
  }
}

export { nowIso };
