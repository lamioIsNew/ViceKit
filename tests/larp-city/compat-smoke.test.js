import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '../../core/errors.js';
import { LarpCompatAdapter, LARP_CITY_COMPAT_TYPE } from '../../core/launcher-adapter/larp-city.js';
import { runLauncherSmoke, smokeSummaryText } from '../../core/launcher-adapter/smoke.js';
import { createHarness } from '../helpers/harness.js';

test('Larp-City adapter: mocked missing install reports NOT_INSTALLED and empty guard roots', async () => {
  const missing = path.join(os.tmpdir(), 'opencode', `vicekit-larp-missing-${process.pid}-${Date.now()}`);
  const adapter = new LarpCompatAdapter({ rootDir: missing, processProvider: async () => [], env: {} });
  const report = await adapter.discover();
  assert.equal(report.launcher, 'Larp-City');
  assert.equal(report.available, false);
  assert.equal(report.state, 'NOT_INSTALLED');
  assert.equal(report.rootDir, null);
  assert.equal(report.gameDir, null);
  assert.equal(report.attachable, false);
  assert.deepEqual(report.guard, { forbiddenRoots: [], writable: false });
  assert.equal(report.compatLayer.type, LARP_CITY_COMPAT_TYPE);
  assert.equal(report.compatLayer.version, 'unknown');
  assert.equal(report.versionCheck.expected, '1.0.2.1');
  assert.ok(report.attachReason.length > 0);
});

test('runLauncherSmoke("larp-city") real-machine smoke never fakes PASS', async (t) => {
  const report = await runLauncherSmoke('larp-city', { includeSystem: true });
  console.log(smokeSummaryText(report));

  assert.equal(report.launcher, 'Larp-City');
  assert.equal(report.wroteToInstall, false);
  assert.ok(Array.isArray(report.steps));
  const discoverStep = report.steps.find((s) => s.name === 'adapter.discover');
  const guardStep = report.steps.find((s) => s.name === 'guard.install_dir_readonly');
  const liveStep = report.steps.find((s) => s.name === 'live.attach');
  assert.equal(discoverStep?.status, 'PASS');
  assert.equal(guardStep?.status, 'PASS');
  assert.ok(liveStep);
  assert.ok(report.discovered);
  assert.ok(
    ['NOT_INSTALLED', 'INSTALLED_NOT_RUNNING', 'LAUNCHER_RUNNING', 'GAME_RUNNING'].includes(report.discovered.state),
  );

  if (!report.discovered.available) {
    assert.equal(report.discovered.state, 'NOT_INSTALLED');
    assert.deepEqual(report.discovered.guard.forbiddenRoots, []);
    assert.ok(['SKIPPED', 'BLOCKED'].includes(liveStep.status));
    assert.notEqual(report.overall, 'PASS');
    assert.notEqual(liveStep.status, 'PASS');
    console.log(`[larp-city] SKIPPED real instance: ${report.discovered.attachReason}`);
    t.skip(`Larp-City not installed on this machine: ${report.discovered.attachReason}`);
    return;
  }

  if (!report.discovered.attachable) {
    assert.ok(['SKIPPED', 'BLOCKED'].includes(liveStep.status));
    assert.notEqual(liveStep.status, 'PASS');
    assert.notEqual(report.overall, 'PASS');
    console.log(`[larp-city] real instance not attachable: ${report.discovered.attachReason}`);
    t.skip(`Larp-City installed but not attachable: ${report.discovered.attachReason}`);
    return;
  }

  // Attachable real instance: the smoke runner attempted a real handshake.
  assert.ok(['PASS', 'FAIL', 'BLOCKED'].includes(liveStep.status));
});

test('Larp-City harness compatibility: phone flow works and PiP/split-screen are unsupported', async () => {
  const h = await createHarness({ kits: ['phone'], launcher: 'Larp-City', profile: 'larp-series-s' });
  let ctx = null;
  try {
    assert.equal(h.runtime.instance.launcher, 'Larp-City');
    assert.equal(h.runtime.instance.profile, 'larp-series-s');
    assert.equal(h.runtime.instance.renderer, 'larp-compat');

    const readSession = h.session({ permissions: ['phone.read'] });
    const initial = await h.read(readSession.session_id, 'phone.getState');
    assert.equal(initial.value.power, 'off');
    assert.equal(initial.value.profile, 'larp-series-s');
    assert.equal(initial.value.capabilities.simulatedOnly, true);
    assert.equal(initial.value.capabilities.realDeviceApis, false);

    ctx = await h.openWrite(['phone'], { ai_id: 'larp-smoke', role: 'builder' });
    const sid = ctx.session_id;

    const powered = await h.write(sid, 'phone.powerOn', {});
    assert.equal(powered.value.power, 'booting');
    assert.equal(powered.value.uiState, 'boot');

    const booted = await h.write(sid, 'phone.finishBoot', {});
    assert.equal(booted.value.power, 'on');
    assert.equal(booted.value.uiState, 'lock');
    assert.equal(booted.value.locked, true);

    const unlocked = await h.write(sid, 'phone.unlock', { pin: '1234' });
    assert.equal(unlocked.value.locked, false);
    assert.equal(unlocked.value.uiState, 'home');

    const opened = await h.write(sid, 'phone.openApp', { appId: 'messages' });
    assert.equal(opened.value.uiState, 'app');
    assert.equal(opened.value.appId, 'messages');
    assert.equal(opened.value.appState, 'ready');

    // Larp-City profile explicitly rejects PiP and split-screen.
    await assert.rejects(
      () => h.write(sid, 'phone.simulate', { event: 'pip_enter' }),
      (err) => {
        assert.equal(err.code, ERROR_CODES.PHONE_UNSUPPORTED);
        assert.match(err.message, /picture-in-picture/i);
        assert.match(err.message, /Larp-City/i);
        return true;
      },
    );
    await assert.rejects(
      () => h.write(sid, 'phone.simulate', { event: 'split_screen', enabled: true }),
      (err) => {
        assert.equal(err.code, ERROR_CODES.PHONE_UNSUPPORTED);
        assert.match(err.message, /Larp-City/i);
        return true;
      },
    );

    const state = await h.read(sid, 'phone.getState');
    assert.equal(state.value.power, 'on');
    assert.equal(state.value.locked, false);
    assert.equal(state.value.ui.appId, 'messages');
    assert.equal(state.value.profile, 'larp-series-s');

    const closed = await h.write(sid, 'phone.closeApp', {});
    assert.equal(closed.value.uiState, 'home');
    await ctx.finish();
    ctx = null;
  } finally {
    if (ctx) {
      try {
        await ctx.abort('test_cleanup');
      } catch {
        // ignore cleanup failure
      }
    }
    await h.cleanup();
  }
});
