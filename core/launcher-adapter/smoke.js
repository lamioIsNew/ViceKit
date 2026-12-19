/**
 * Launcher smoke runner.
 *
 * Read-only with respect to launcher install dirs, game dirs, data/save dirs.
 * It discovers the launcher, verifies the install-dir guard denies synthetic
 * writes, and only attempts a live bridge handshake when discovery explicitly
 * reports attachable=true. Never fabricates PASS for a missing live game.
 */
import path from 'node:path';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { nowIso } from '../util.js';
import { InstallDirGuard } from './base.js';
import { discoverLauncher } from './discover.js';
import { LiveBridge } from './live-bridge.js';

function canonicalLauncherName(name) {
  const normalized = String(name ?? '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (normalized === 'vodaka' || normalized === 'vodka') return 'Vodaka';
  if (normalized === 'larp-city' || normalized === 'larpcity' || normalized === 'larp') return 'Larp-City';
  return String(name ?? 'unknown');
}

function profileForLauncher(launcherName) {
  return launcherName === 'Vodaka' ? 'vodaka-series-s' : 'larp-series-s';
}

function errorDetail(err) {
  const code = err && typeof err.code === 'string' ? err.code : 'ERR';
  const message = err instanceof Error ? err.message : String(err);
  return `${code}: ${message}`;
}

/**
 * @param {string} launcherName
 * @param {object} [options]
 * @param {import('../disk-guard/index.js').DiskGuard|null} [options.diskGuard]
 * @param {boolean} [options.includeSystem]
 * @param {Function|null} [options.provider]
 * @param {Record<string,string>} [options.env]
 * @param {Function|null} [options.harnessFactory]
 * @param {Function|null} [options.harnessCheck]
 */
export async function runLauncherSmoke(
  launcherName,
  {
    diskGuard = null,
    includeSystem = true,
    provider = null,
    env = process.env,
    harnessFactory = null,
    harnessCheck = null,
    rootDir = null,
    kit = 'phone',
    diskBudget = null,
    timeoutMs = 3000,
  } = {},
) {
  const startedAt = nowIso();
  const canonicalName = canonicalLauncherName(launcherName);
  const steps = [];
  const push = (name, status, detail) => {
    steps.push({ name, status, detail: String(detail ?? '') });
  };

  // 1) adapter.discover
  let discovered = null;
  try {
    discovered = await discoverLauncher(launcherName, {
      rootDir,
      processProvider: provider,
      env,
      kit,
      diskBudget,
    });
    if (discovered && typeof discovered === 'object' && typeof discovered.state === 'string') {
      push(
        'adapter.discover',
        'PASS',
        `state=${discovered.state} available=${discovered.available} launcherPid=${discovered.launcherPid ?? 'none'} gamePid=${discovered.gamePid ?? 'none'} attachable=${discovered.attachable}`,
      );
    } else {
      push('adapter.discover', 'FAIL', 'discovery returned no report');
    }
  } catch (err) {
    push('adapter.discover', 'FAIL', errorDetail(err));
  }

  // 2) guard.install_dir_readonly (synthetic paths only; never writes files)
  try {
    const forbiddenRoots = discovered?.guard?.forbiddenRoots ?? [];
    const guard = new InstallDirGuard({ forbiddenRoots });
    let diskNote = '';
    if (diskGuard && typeof diskGuard.status === 'function') {
      try {
        const status = diskGuard.status();
        diskNote = `; disk_guard_free_bytes=${status.freeBytes}`;
      } catch (err) {
        diskNote = `; disk_guard_status_error=${errorDetail(err)}`;
      }
    }
    if (forbiddenRoots.length === 0) {
      push('guard.install_dir_readonly', 'PASS', `no install dirs; no install writes attempted${diskNote}`);
    } else {
      const failures = [];
      let checked = 0;
      for (const root of forbiddenRoots) {
        const probe = path.join(root, 'vicekit-smoke-probe-do-not-create.tmp');
        checked += 1;
        let denied = false;
        try {
          guard.assertWriteAllowed(probe);
        } catch (err) {
          if (err instanceof ViceKitError && err.code === ERROR_CODES.INSTALL_GUARD) denied = true;
          else failures.push(`${probe}: ${errorDetail(err)}`);
        }
        if (!denied && failures.length === 0) failures.push(`${probe}: write was not denied`);
      }
      if (failures.length === 0) {
        push('guard.install_dir_readonly', 'PASS', `guard denied ${checked}/${checked} synthetic writes; no files written${diskNote}`);
      } else {
        push('guard.install_dir_readonly', 'FAIL', `guard did not deny: ${failures.join('; ')}${diskNote}`);
      }
    }
  } catch (err) {
    push('guard.install_dir_readonly', 'FAIL', errorDetail(err));
  }

  // 3) live.attach
  if (!discovered) {
    push('live.attach', 'SKIPPED', 'no discovery report');
  } else if (!discovered.attachable) {
    push('live.attach', 'SKIPPED', discovered.attachReason || 'launcher/game not attachable');
  } else if (includeSystem === false) {
    push('live.attach', 'SKIPPED', 'system discovery/attach disabled (includeSystem=false)');
  } else {
    let bridge = null;
    try {
      bridge = LiveBridge.fromEnvironment(discovered, { env, timeoutMs });
      const sessionId = `smoke_${canonicalName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      await bridge.attach({
        session_id: sessionId,
        ai_id: 'vicekit-smoke',
        role: 'observer',
        permissions: ['phone.read'],
        task_id: null,
      });
      push('live.attach', 'PASS', `attached via authorized tcp bridge session=${sessionId}`);
    } catch (err) {
      push('live.attach', 'FAIL', `attach failed: ${errorDetail(err)}`);
    } finally {
      if (bridge && typeof bridge.close === 'function') {
        try {
          bridge.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  // 4) optional compat.harness_smoke
  const effectiveLauncher = discovered?.launcher ?? canonicalName;
  const profile = profileForLauncher(effectiveLauncher);
  if (typeof harnessCheck === 'function') {
    try {
      const result = await harnessCheck({ report: discovered, launcher: effectiveLauncher, profile });
      const ok =
        result === undefined || result === true
          ? true
          : result && typeof result === 'object'
            ? result.ok !== false
            : Boolean(result);
      push(
        'compat.harness_smoke',
        ok ? 'PASS' : 'FAIL',
        ok ? 'harnessCheck passed' : `harnessCheck failed${result && result.detail ? `: ${result.detail}` : ''}`,
      );
    } catch (err) {
      push('compat.harness_smoke', 'FAIL', errorDetail(err));
    }
  } else if (typeof harnessFactory === 'function') {
    try {
      const harness = await harnessFactory({ launcher: effectiveLauncher, profile, kits: ['phone'] });
      const ok = Boolean(harness && (harness.kernel || harness.runtime));
      if (harness && typeof harness.cleanup === 'function') {
        try {
          await harness.cleanup();
        } catch {
          // ignore cleanup failure
        }
      }
      push('compat.harness_smoke', ok ? 'PASS' : 'FAIL', ok ? 'harnessFactory produced a harness runtime' : 'harnessFactory returned no runtime');
    } catch (err) {
      push('compat.harness_smoke', 'FAIL', errorDetail(err));
    }
  }

  const discoverStep = steps.find((s) => s.name === 'adapter.discover');
  const guardStep = steps.find((s) => s.name === 'guard.install_dir_readonly');
  const hasFail = steps.some((s) => s.status === 'FAIL');
  const hasSkipped = steps.some((s) => s.status === 'SKIPPED' || s.status === 'BLOCKED');
  let overall;
  if (hasFail || discoverStep?.status !== 'PASS' || guardStep?.status !== 'PASS') {
    overall = 'FAIL';
  } else if (hasSkipped) {
    overall = 'PARTIAL';
  } else {
    overall = 'PASS';
  }

  return {
    launcher: effectiveLauncher,
    discovered,
    steps,
    overall,
    startedAt,
    finishedAt: nowIso(),
    wroteToInstall: false,
  };
}

export function smokeSummaryText(report) {
  if (!report || typeof report !== 'object') return 'ViceKit launcher smoke: <no report>';
  const lines = [];
  const discovered = report.discovered;
  lines.push(`ViceKit launcher smoke: ${report.launcher}`);
  lines.push(`overall: ${report.overall} (wroteToInstall: ${Boolean(report.wroteToInstall)})`);
  if (discovered) {
    lines.push(
      `discovery: available=${Boolean(discovered.available)} state=${discovered.state} attachable=${Boolean(discovered.attachable)} launcherPid=${discovered.launcherPid ?? 'none'} gamePid=${discovered.gamePid ?? 'none'}`,
    );
    lines.push(`attachReason: ${discovered.attachReason}`);
    if (discovered.compatLayer) {
      lines.push(`compatLayer: ${discovered.compatLayer.type} build=${discovered.compatLayer.build ?? 'unknown'} version=${discovered.compatLayer.version}`);
    }
    if (discovered.versionCheck) {
      lines.push(`versionCheck: supported=${Boolean(discovered.versionCheck.supported)} expected=${discovered.versionCheck.expected} detected=${discovered.versionCheck.detected ?? 'unknown'}`);
    }
  }
  for (const step of report.steps ?? []) {
    lines.push(`[${step.status}] ${step.name}: ${step.detail}`);
  }
  return lines.join('\n');
}
