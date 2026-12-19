import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';
import { InstallDirGuard, buildCapabilities, defaultProbePoints } from '../../core/launcher-adapter/base.js';
import { VodakaAdapter, createVodakaGuard, VODAKA_COMPAT_TYPE } from '../../core/launcher-adapter/vodaka.js';

function createVodakaFixture(t, prefix = 'vk-vodaka-root') {
  const temp = makeTempDir(prefix);
  t.after(() => temp.cleanup());
  const rootDir = temp.dir;
  const gameDir = path.join(rootDir, 'game');
  const dataDir = path.join(rootDir, 'data');
  const cacheDir = path.join(rootDir, 'cache');
  fs.mkdirSync(gameDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'logs'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'launcher-config.json'),
    JSON.stringify(
      {
        paths: {
          gameDir: 'game',
          larpExe: 'game/larp.exe',
          dataDir,
          cacheDir: 'cache',
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(rootDir, 'CHANGELOG.md'), '# Vodaka 0.7.7\n\n- compatibility layer update\n');
  fs.writeFileSync(path.join(gameDir, 'game_scarlett_master.exe'), 'not-a-real-exe-fixture');
  const oldLog = path.join(rootDir, 'RTXMFG-vodaka-old.log');
  const newLog = path.join(rootDir, 'RTXMFG-vodaka-20260101.log');
  fs.writeFileSync(oldLog, 'Vodaka 0.0.1\nVODKA-BUILD-ID: old-build\nSeries S 0.0.0.1\n');
  fs.writeFileSync(newLog, 'Vodaka 0.7.7\nVODKA-BUILD-ID: 20260101-x64\n[compat] Series X 1.0.2.1\n');
  const oldTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
  fs.utimesSync(oldLog, oldTime, oldTime);
  const newTime = new Date();
  fs.utimesSync(newLog, newTime, newTime);
  return { temp, rootDir, gameDir, dataDir, cacheDir, configPath: path.join(rootDir, 'launcher-config.json') };
}

function launcherProc(rootDir, pid = 4100) {
  const exe = path.join(rootDir, 'vodka-launcher.exe');
  return { pid, name: 'vodka-launcher.exe', executablePath: exe, commandLine: `"${exe}" --windowed` };
}

function gameProc(gameDir, pid = 5200) {
  const exe = path.join(gameDir, 'game_scarlett_master.exe');
  return { pid, name: 'game_scarlett_master.exe', executablePath: exe, commandLine: `"${exe}" -headless` };
}

test('VodakaAdapter: not installed yields NOT_INSTALLED with no guard roots', async (t) => {
  const temp = makeTempDir('vk-vodaka-missing');
  t.after(() => temp.cleanup());
  const adapter = new VodakaAdapter({
    rootDir: path.join(temp.dir, 'does-not-exist'),
    processProvider: async () => [],
    env: {},
    clock: () => new Date('2026-01-01T00:00:00Z'),
  });
  const report = await adapter.discover();
  assert.equal(report.launcher, 'Vodaka');
  assert.equal(report.available, false);
  assert.equal(report.state, 'NOT_INSTALLED');
  assert.equal(report.rootDir, null);
  assert.equal(report.gameDir, null);
  assert.equal(report.launcherPid, null);
  assert.equal(report.gamePid, null);
  assert.equal(report.attachable, false);
  assert.match(report.attachReason, /not found/i);
  assert.deepEqual(report.attachCapabilities, []);
  assert.equal(report.compatLayer.type, VODAKA_COMPAT_TYPE);
  assert.equal(report.compatLayer.build, null);
  assert.equal(report.compatLayer.version, 'unknown');
  assert.equal(report.compatLayer.source, 'process+launcher-config+logs');
  assert.deepEqual(report.guard, { forbiddenRoots: [], writable: false });
  assert.equal(report.diskBudget, null);
  assert.deepEqual(report.versionCheck.expected, '1.0.2.1');
  assert.equal(report.versionCheck.supported, false);
  assert.equal(report.versionCheck.detected, null);
  assert.ok(Array.isArray(report.probePoints) && report.probePoints.includes('phone.frame'));
  assert.ok(Array.isArray(report.notes) && report.notes.length > 0);
});

test('VodakaAdapter: launcher running with temp root parses config, docs, newest log and guards all roots', async (t) => {
  const fx = createVodakaFixture(t);
  const configBefore = fs.readFileSync(fx.configPath, 'utf8');
  const provider = async () => [
    launcherProc(fx.rootDir, 4100),
    { pid: 7777, name: 'explorer.exe', executablePath: path.join(fx.temp.dir, 'other', 'explorer.exe'), commandLine: 'explorer.exe' },
  ];
  const adapter = new VodakaAdapter({ rootDir: fx.rootDir, processProvider: provider, env: {} });
  const report = await adapter.discover();

  assert.equal(report.launcher, 'Vodaka');
  assert.equal(report.available, true);
  assert.equal(report.state, 'LAUNCHER_RUNNING');
  assert.equal(path.resolve(report.rootDir), path.resolve(fx.rootDir));
  assert.equal(path.resolve(report.gameDir), path.resolve(fx.gameDir));
  assert.equal(report.launcherPid, 4100);
  assert.equal(report.gamePid, null);

  // Config must never be modified.
  assert.equal(fs.readFileSync(fx.configPath, 'utf8'), configBefore);

  // Newest log parsed (not the older 0.0.0.1 one).
  assert.match(report.compatLayer.build, /Series X 1\.0\.2\.1/);
  assert.match(report.compatLayer.build, /20260101-x64/);
  assert.equal(report.compatLayer.version, '0.7.7');
  assert.equal(report.compatLayer.type, 'Vodaka/larp HLE (Wine-like Xbox Series compatibility layer)');
  assert.equal(report.compatLayer.source, 'process+launcher-config+logs');
  assert.equal(report.versionCheck.supported, true);
  assert.equal(report.versionCheck.expected, '1.0.2.1');
  assert.equal(report.versionCheck.detected, '1.0.2.1');
  assert.match(report.versionCheck.note, /1\.0\.2\.1/);

  // No endpoint configured: never attachable.
  assert.equal(report.attachable, false);
  assert.match(report.attachReason, /no authorized bridge endpoint/);
  assert.deepEqual(report.attachCapabilities, []);
  assert.deepEqual(report.probePoints, defaultProbePoints('phone'));

  // Guard includes root, game, data, cache dirs and is never writable.
  assert.deepEqual(report.guard.writable, false);
  for (const root of [fx.rootDir, fx.gameDir, fx.dataDir, fx.cacheDir]) {
    assert.ok(
      report.guard.forbiddenRoots.some((r) => path.resolve(r).toLowerCase() === path.resolve(root).toLowerCase()),
      `expected guard root ${root}`,
    );
  }

  const guard = createVodakaGuard(report);
  assert.equal(guard.isForbidden(fx.rootDir), true);
  assert.equal(guard.isForbidden(fx.gameDir), true);
  assert.equal(guard.isForbidden(fx.dataDir), true);
  assert.equal(guard.isForbidden(fx.cacheDir), true);
  assert.equal(guard.isWithin(path.join(fx.rootDir, 'nested', 'file.bin'), fx.rootDir), true);
  assert.equal(guard.isWithin(`${fx.rootDir}-sibling`, fx.rootDir), false);

  for (const root of [fx.rootDir, fx.gameDir, fx.dataDir, fx.cacheDir]) {
    assert.throws(
      () => guard.assertWriteAllowed(path.join(root, 'nested', 'evil.dll')),
      (err) => {
        assert.equal(err.code, ERROR_CODES.INSTALL_GUARD);
        assert.ok(err.details.path);
        assert.ok(err.details.root);
        return true;
      },
    );
  }

  const artifacts = makeTempDir('vk-vodaka-artifacts');
  t.after(() => artifacts.cleanup());
  const allowedArtifact = path.join(artifacts.dir, 'report.json');
  assert.equal(guard.assertWriteAllowed(allowedArtifact), true);
  assert.equal(guard.isForbidden(allowedArtifact), false);
});

test('VodakaAdapter: game running + bridge endpoint is attachable; endpoint alone requires game process', async (t) => {
  const fx = createVodakaFixture(t);
  const endpoint = 'tcp://127.0.0.1:45999';
  const providerWithGame = async () => [launcherProc(fx.rootDir, 5001), gameProc(fx.gameDir, 5002)];
  const providerLauncherOnly = async () => [launcherProc(fx.rootDir, 5001)];

  // Root discovered from running launcher executablePath (no rootDir/env).
  const adapter = new VodakaAdapter({
    processProvider: providerWithGame,
    env: { VICEKIT_BRIDGE_ENDPOINT: endpoint },
  });
  const report = await adapter.discover();
  assert.equal(report.available, true);
  assert.equal(path.resolve(report.rootDir), path.resolve(fx.rootDir));
  assert.equal(path.resolve(report.gameDir), path.resolve(fx.gameDir));
  assert.equal(report.state, 'GAME_RUNNING');
  assert.equal(report.launcherPid, 5001);
  assert.equal(report.gamePid, 5002);
  assert.equal(report.attachable, true);
  assert.match(report.attachReason, /authorized bridge endpoint/);
  assert.deepEqual(report.attachCapabilities, [
    'read_state',
    'execute_read',
    'execute_write',
    'apply_hotpatch',
    'revert_hotpatch',
  ]);
  assert.deepEqual(buildCapabilities({ attachable: true, bridgeConfigured: true }), [...report.attachCapabilities]);
  assert.deepEqual(buildCapabilities({ attachable: false, bridgeConfigured: true }), []);

  // Game running but no endpoint: not attachable, explicit reason.
  const noEndpoint = await new VodakaAdapter({ processProvider: providerWithGame, env: {} }).discover();
  assert.equal(noEndpoint.state, 'GAME_RUNNING');
  assert.equal(noEndpoint.attachable, false);
  assert.match(noEndpoint.attachReason, /no authorized bridge endpoint; ViceKit does not inject native mods or modify install directories/);
  assert.deepEqual(noEndpoint.attachCapabilities, []);

  // Endpoint configured but only launcher running: not attachable.
  const launcherOnly = await new VodakaAdapter({
    processProvider: providerLauncherOnly,
    env: { VICEKIT_BRIDGE_ENDPOINT: endpoint },
  }).discover();
  assert.equal(launcherOnly.state, 'LAUNCHER_RUNNING');
  assert.equal(launcherOnly.attachable, false);
  assert.match(launcherOnly.attachReason, /Vodaka game process is not running/);
  assert.deepEqual(launcherOnly.attachCapabilities, []);

  // A game process outside the root/gameDir must not be treated as this install.
  const other = makeTempDir('vk-other-game');
  t.after(() => other.cleanup());
  const foreignGame = gameProc(other.dir, 9001);
  const foreignReport = await new VodakaAdapter({
    rootDir: fx.rootDir,
    processProvider: async () => [launcherProc(fx.rootDir, 5001), foreignGame],
    env: { VICEKIT_BRIDGE_ENDPOINT: endpoint },
  }).discover();
  assert.equal(foreignReport.state, 'LAUNCHER_RUNNING');
  assert.equal(foreignReport.gamePid, null);
  assert.equal(foreignReport.attachable, false);
});

test('InstallDirGuard.assertNoCopy blocks install/game sources, forbidden destinations and game copies', async (t) => {
  const fx = createVodakaFixture(t);
  const report = await new VodakaAdapter({
    rootDir: fx.rootDir,
    processProvider: async () => [],
    env: {},
  }).discover();
  const guard = createVodakaGuard(report);
  const outside = makeTempDir('vk-copy-outside');
  t.after(() => outside.cleanup());
  const outsideFile = path.join(outside.dir, 'artifact.bin');

  assert.throws(
    () => guard.assertNoCopy(path.join(fx.rootDir, 'launcher-config.json'), outsideFile),
    (err) => err.code === ERROR_CODES.COPY_DENIED && Boolean(err.details.root),
  );
  assert.throws(
    () => guard.assertNoCopy(gameProc(fx.gameDir).executablePath, outsideFile),
    (err) => err.code === ERROR_CODES.COPY_DENIED && Boolean(err.details.root),
  );
  assert.throws(
    () => guard.assertNoCopy(outsideFile, path.join(fx.gameDir, 'copy.bin')),
    (err) => err.code === ERROR_CODES.COPY_DENIED && Boolean(err.details.root),
  );
  assert.throws(
    () => guard.assertNoCopy(outsideFile, path.join(outside.dir, 'GTA6', 'game_scarlett_master.exe')),
    (err) => err.code === ERROR_CODES.COPY_DENIED && err.details.reason === 'game_copy_destination',
  );
  assert.throws(
    () => guard.assertNoCopy(path.join(outside.dir, 'GTA 6', 'data.bin'), outsideFile),
    (err) => err.code === ERROR_CODES.COPY_DENIED && err.details.reason === 'game_copy_source',
  );
  assert.equal(guard.assertNoCopy(outsideFile, path.join(outside.dir, 'safe-copy.bin')), true);

  const emptyGuard = new InstallDirGuard({ forbiddenRoots: [] });
  assert.equal(emptyGuard.assertNoCopy(outsideFile, path.join(outside.dir, 'other.bin')), true);
});

test('VodakaAdapter: real-machine discovery smoke (skips when not installed)', async (t) => {
  const adapter = new VodakaAdapter({ env: process.env });
  const report = await adapter.discover();
  console.log(
    `[vodaka][real] available=${report.available} state=${report.state} rootDir=${report.rootDir ?? 'none'} gameDir=${report.gameDir ?? 'none'} launcherPid=${report.launcherPid ?? 'none'} gamePid=${report.gamePid ?? 'none'} attachable=${report.attachable} version=${report.compatLayer.version} build=${report.compatLayer.build ?? 'none'}`,
  );
  if (!report.available) {
    t.skip('Vodaka not installed/running on this machine');
    return;
  }
  assert.equal(report.launcher, 'Vodaka');
  assert.equal(report.available, true);
  assert.ok(['LAUNCHER_RUNNING', 'GAME_RUNNING', 'INSTALLED_NOT_RUNNING'].includes(report.state));
  assert.equal(report.guard.writable, false);
  assert.ok(Array.isArray(report.guard.forbiddenRoots));
  assert.ok(report.rootDir);
  assert.equal(typeof report.attachReason, 'string');
  assert.ok(report.attachReason.length > 0);
  assert.equal(report.versionCheck.expected, '1.0.2.1');
  // Never claim attachability without an authorized bridge endpoint.
  if (report.attachable) {
    assert.ok(typeof process.env.VICEKIT_BRIDGE_ENDPOINT === 'string' && process.env.VICEKIT_BRIDGE_ENDPOINT.length > 0);
  } else {
    assert.deepEqual(report.attachCapabilities, []);
  }
});
