import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

test('Luau sandbox: dangerous globals are absent, prints are captured, host calls work', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const { vm, loaded } = await h.attachVm({
      source: `
        function on_load()
          print("hello", "sandbox")
          local names = {"os","io","package","debug","dofile","loadfile","load","loadstring","require","getfenv","setfenv","newproxy","collectgarbage","python","js"}
          local out = {}
          for _, n in ipairs(names) do out[n] = tostring(_G[n]) end
          local st = PhoneKit.getState()
          return { globals = out, power = st.power, version = ViceKit.VERSION, arr = ViceKit.array({1,2,3}), nested = { a = 1, b = "x", c = false } }
        end
      `,
    });
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
    const res = await vm.call('on_load', []);
    assert.equal(res.ok, true, JSON.stringify(res.error));
    assert.deepEqual(res.logs, ['hello\tsandbox']);
    for (const [name, val] of Object.entries(res.value.globals)) assert.equal(val, 'nil', `global ${name} must be nil, got ${val}`);
    assert.equal(res.value.power, 'off');
    assert.equal(res.value.version, '0.1.0');
    assert.deepEqual(res.value.arr, [1, 2, 3]);
    assert.deepEqual(res.value.nested, { a: 1, b: 'x', c: false });
    await vm.destroy();
  } finally {
    await h.cleanup();
  }
});

test('Luau sandbox: instruction budget interrupts infinite loops deterministically', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const { vm } = await h.attachVm({
      source: `
        function spin() local x = 0 while true do x = x + 1 end end
        function recursion(n) return recursion(n + 1) end
        function ok() return 7 end
      `,
    });
    const res = await vm.call('spin', [], { budget: 25_000 });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, ERROR_CODES.VM_BUDGET);
    assert.match(res.error.message, /instruction budget exceeded/i);
    const res2 = await vm.call('recursion', [0], { budget: 25_000 });
    assert.equal(res2.ok, false);
    assert.ok([ERROR_CODES.VM_BUDGET, ERROR_CODES.VM_SCRIPT].includes(res2.error.code), `recursion must be contained, got ${res2.error.code}: ${res2.error.message}`);
    assert.match(res2.error.message, /stack overflow|instruction budget/i);
    // VM remains usable after an interrupted call.
    const after = await vm.call('ok', []);
    assert.equal(after.ok, true);
    assert.equal(after.value, 7);
    await vm.destroy();
  } finally {
    await h.cleanup();
  }
});

test('Luau sandbox: memory ceiling terminates allocation bombs and VM recovers/stays isolated', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const a = await h.attachVm({
      memoryBytes: 1024 * 1024,
      source: `
        function bomb()
          local t = {}
          local i = 0
          while true do i = i + 1; t[i] = string.rep("x", 4096) .. i end
        end
        function small() return #"ok" end
      `,
    });
    const b = await h.attachVm({ source: `function small() return "independent" end` });
    const res = await a.vm.call('bomb', [], { budget: 50_000_000 });
    assert.equal(res.ok, false, 'memory bomb should fail');
    assert.ok([ERROR_CODES.VM_MEMORY, ERROR_CODES.VM_BUDGET].includes(res.error.code), `expected memory/budget error, got ${res.error.code}: ${res.error.message}`);
    assert.ok(res.stats.memory_peak <= 1024 * 1024, `peak ${res.stats.memory_peak} exceeded 1MiB`);
    const okA = await a.vm.call('small', []);
    assert.equal(okA.ok, true);
    assert.equal(okA.value, 2);
    const okB = await b.vm.call('small', []);
    assert.equal(okB.ok, true);
    assert.equal(okB.value, 'independent');
    await a.vm.destroy();
    await b.vm.destroy();
    // Destroying a VM does not disturb the other VM; a destroyed VM rejects calls.
    await assert.rejects(() => b.vm.call('small', []), (err) => err.code === ERROR_CODES.VM_STATE);
  } finally {
    await h.cleanup();
  }
});

test('Luau sandbox: compile errors, missing exports, bad host calls and permission checks are contained', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const bad = await h.attachVm({ source: 'function broken( this is not luau' });
    assert.equal(bad.loaded.ok, false);
    assert.equal(bad.loaded.error.code, ERROR_CODES.VM_COMPILE);
    await bad.vm.destroy().catch(() => {});

    const ro = await h.attachVm({
      permissions: ['phone.read'],
      source: `
        function denied_write() PhoneKit.powerOn(); return "unreachable" end
        function missing_method() return ViceKit.call("phone.noSuchMethod", {}) end
        function bad_args() PhoneKit.openApp("not-a-table"); return "unreachable" end
        function read_ok() local s = PhoneKit.getState(); return s.power end
      `,
    });
    const w = await ro.vm.call('denied_write', []);
    assert.equal(w.ok, false);
    assert.equal(w.error.code, ERROR_CODES.VM_SCRIPT);
    assert.match(w.error.message, /VK_E_PERMISSION/);
    assert.match(w.error.message, /phone\.powerOn/);
    const none = await h.attachVm({
      permissions: [],
      source: `function denied_read() local s = PhoneKit.getState(); return s.power end`,
    });
    const r = await none.vm.call('denied_read', []);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /VK_E_PERMISSION/);
    await none.vm.destroy();
    const m = await ro.vm.call('missing_method', []);
    assert.equal(m.ok, false);
    assert.match(m.error.message, /VK_E_NOT_FOUND/);
    const a = await ro.vm.call('bad_args', []);
    assert.equal(a.ok, false);
    assert.match(a.error.message, /VK_E_ARG/);
    const ok = await ro.vm.call('read_ok', []);
    assert.equal(ok.ok, true);
    assert.equal(ok.value, 'off');
    const missing = await ro.vm.call('no_such_export', []);
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, ERROR_CODES.VM_EXPORT);
    assert.equal(h.kernel.getState('phone').power, 'off', 'state must be untouched by denied writes');
    await ro.vm.destroy();
  } finally {
    await h.cleanup();
  }
});

test('Luau sandbox: writes require a real write window bound to the session task', async () => {
  const h = await createHarness({ kits: ['phone'] });
  let w = null;
  try {
    const source = `
      function boot()
        PhoneKit.powerOn(); PhoneKit.finishBoot(); PhoneKit.unlock()
        local st = PhoneKit.getState()
        print("state", st.ui.state)
        return st.ui.state
      end
    `;
    // Write permission but no window -> rejected.
    const noWin = await h.attachVm({ permissions: h.grantAll(), source });
    const denied = await noWin.vm.call('boot', []);
    assert.equal(denied.ok, false);
    assert.match(denied.error.message, /VK_E_WRITE_WINDOW/);
    await noWin.vm.destroy();

    // With a real orchestrator write window and VM session bound to the task -> succeeds.
    w = await h.openWrite(['phone'], { ai_id: 'mod-ai' });
    const withWin = await h.attachVm({ permissions: h.grantAll(), ai_id: 'mod-ai', task_id: w.task_id, source });
    const ok = await withWin.vm.call('boot', []);
    assert.equal(ok.ok, true, `${ok.error?.message} logs=${JSON.stringify(ok.logs)}`);
    assert.equal(ok.value, 'home');
    assert.deepEqual(ok.logs, ['state\thome']);
    assert.equal(h.kernel.getState('phone').ui.state, 'home');
    await withWin.vm.destroy();
    await w.finish();
    w = null;
  } finally {
    if (w) await w.abort('test_cleanup').catch(() => {});
    await h.cleanup();
  }
});
