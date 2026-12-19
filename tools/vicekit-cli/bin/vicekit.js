#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiskGuard } from '../../../core/disk-guard/index.js';
import { DEFAULT_NATIVE_HOST } from '../../../core/vm/luau-process-vm.js';
import { createHarness, makeTempDir } from '../../../tests/helpers/harness.js';
import { KIT_NAMES, loadKitModules } from '../../../core/runtime/game-runtime.js';
import { ModLoader } from '../../../core/loader/loader.js';
import { packDirectory, inspectPackage, readPackage } from '../../../core/loader/package.js';
import { discoverLaunchers } from '../../../core/launcher-adapter/discover.js';
import { runLauncherSmoke, smokeSummaryText } from '../../../core/launcher-adapter/smoke.js';
import { UsageMatrixRegistry, summarizeMatrix, REPO_ROOT } from '../../../core/usage-matrix/registry.js';
import { validateAll } from '../../usage-matrix/validate.js';
import { buildCoverageReport } from '../../usage-matrix/coverage.js';
import { runAnalysisDemo, runHotpatchDemo, runOrchestrationDemo } from '../../../examples/scenarios.js';
import { ViceKitError, toErrorPayload } from '../../../core/errors.js';
import { sha256 } from '../../../core/util.js';
import { runKitCoverage, runTestsAndReport } from '../../coverage/run-coverage.js';

const pkg = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'package.json'), 'utf8'));

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') || (a.startsWith('-') && a.length === 2)) {
      const key = a.startsWith('--') ? a.slice(2) : a.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

const HELP = `ViceKit CLI v${pkg.version}

Usage: vicekit <command> [options]

  doctor                              Check environment, native Luau host, adapters, disk guard
  discover                            Read-only instance discovery (Vodaka / Larp-City)
  smoke --launcher <vodaka|larp-city> Real discovery + guard smoke; live attach reported SKIPPED when unavailable
  pack <dir> -o <out.vckpkg>          Build and validate a .vckpkg
  inspect <pkg>                       Print manifest and archive summary
  verify-package <pkg>                Validate package safety rules
  run <pkg> [--grant a,b] [--ticks N] Load a package into the sandboxed harness runtime
  analyze demo                        Dynamic-analysis demo (probe, trace, diff, artifacts)
  hotpatch demo                       Closed-loop hotpatch demo (apply, verify, rollback)
  orchestrate demo                    SA-1 -> SA-2 -> SA-3 -> SA-4 dependency demo
  matrix validate                     Validate matrices, P0/P1 rules, API traceability
  matrix coverage                     Regenerate coverage-report.md
  docs check                          Check documentation consistency and secret/path hygiene
  api dump                            Dump kit API catalog JSON
  disk status [--dir <path>]          Show bounded disk budget usage
  disk cleanup [--dir <path>]         Remove expired artifacts/logs
  test report                         Run the full test suite and write docs/test-report.md
  version                             Print version
`;

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = positional;
  if (!cmd || cmd === 'help' || flags.help) {
    console.log(HELP);
    return 0;
  }

  if (cmd === 'version') {
    console.log(`vicekit ${pkg.version}`);
    return 0;
  }

  if (cmd === 'doctor') {
    const report = { version: pkg.version, node: process.version, platform: `${process.platform}-${process.arch}`, cwd: process.cwd(), checks: {} };
    report.checks.native_luau_host = { path: 'core/vm/native/bin/vicekit-luau-host.exe', present: fs.existsSync(DEFAULT_NATIVE_HOST), sha256: fs.existsSync(DEFAULT_NATIVE_HOST) ? sha256(fs.readFileSync(DEFAULT_NATIVE_HOST)) : null, build_hint: 'npm run build:native' };
    try {
      const registry = new UsageMatrixRegistry();
      const s = summarizeMatrix(registry.list());
      report.checks.usage_matrix = { valid: registry.errors.length === 0, errors: registry.errors.slice(0, 5), total: s.total, automated: s.by_status.automated, manual: s.by_status.manual, uncovered: s.by_status.uncovered };
    } catch (err) {
      report.checks.usage_matrix = { valid: false, errors: [err.message] };
    }
    try {
      const modules = await loadKitModules();
      report.checks.kits = modules.map((m) => m.meta?.name ?? 'unknown');
    } catch (err) {
      report.checks.kits = { error: err.message };
    }
    try {
      const d = await discoverLaunchers();
      report.checks.adapters = { vodaka: { available: d.vodaka.available, state: d.vodaka.state, launcherPid: d.vodaka.launcherPid, gamePid: d.vodaka.gamePid, attachable: d.vodaka.attachable }, larpCity: { available: d.larpCity.available, state: d.larpCity.state, attachable: d.larpCity.attachable } };
    } catch (err) {
      report.checks.adapters = { error: err.message };
    }
    const tmp = makeTempDir('doctor');
    try {
      const dg = new DiskGuard({ rootDir: path.join(tmp.dir, 'data') });
      report.checks.disk_guard = { default_total_budget_bytes: dg.budget.totalBytes, status: dg.status().categories };
    } finally {
      tmp.cleanup();
    }
    printJson(report);
    return report.checks.native_luau_host.present ? 0 : 1;
  }

  if (cmd === 'discover') {
    printJson(await discoverLaunchers());
    return 0;
  }

  if (cmd === 'smoke') {
    const launcher = String(flags.launcher ?? 'vodaka').toLowerCase();
    if (!['vodaka', 'larp-city'].includes(launcher)) throw new ViceKitError('VK_E_ARG', 'usage: vicekit smoke --launcher <vodaka|larp-city>');
    const report = await runLauncherSmoke(launcher, {
      env: process.env,
      includeSystem: true,
      harnessCheck: async () => {
        const h = await createHarness({ kits: ['phone'], launcher: launcher === 'vodaka' ? 'Vodaka' : 'Larp-City', profile: launcher === 'vodaka' ? 'vodaka-series-s' : 'larp-series-s' });
        try {
          const s = h.session({ permissions: ['phone.read'], ai_id: 'smoke', role: 'observer' });
          const st = (await h.read(s.session_id, 'phone.getState')).value;
          const frame = (await h.read(s.session_id, 'phone.renderFrame', { frameMs: 12 })).value;
          return { ok: st.power === 'off' && frame.frame_ms === 8, profile: st.profile, mode: 'harness', note: 'deterministic harness compatibility smoke, not a live game' };
        } finally {
          await h.cleanup();
        }
      },
    });
    console.log(smokeSummaryText(report));
    if (flags.json) printJson(report);
    return report.overall === 'FAIL' ? 1 : 0;
  }

  if (cmd === 'pack') {
    const dir = positional[1];
    const out = flags.o ?? flags.out;
    if (!dir || !out) throw new ViceKitError('VK_E_ARG', 'usage: vicekit pack <mod-dir> -o <out.vckpkg>');
    const packed = packDirectory(dir, { outputPath: out });
    printJson({ ok: true, output: path.resolve(out), package_hash: packed.package_hash, size: packed.size, manifest: packed.manifest, files: packed.files, meta: packed.meta });
    return 0;
  }

  if (cmd === 'inspect') {
    const file = positional[1];
    if (!file) throw new ViceKitError('VK_E_ARG', 'usage: vicekit inspect <pkg>');
    printJson(inspectPackage(fs.readFileSync(file)));
    return 0;
  }

  if (cmd === 'verify-package') {
    const file = positional[1];
    if (!file) throw new ViceKitError('VK_E_ARG', 'usage: vicekit verify-package <pkg>');
    const parsed = readPackage(fs.readFileSync(file));
    printJson({ valid: true, id: parsed.manifest.id, version: parsed.manifest.version, package_hash: parsed.meta.package_hash, files: parsed.files.length });
    return 0;
  }

  if (cmd === 'run') {
    const file = positional[1] ?? flags.package;
    if (!file) throw new ViceKitError('VK_E_ARG', 'usage: vicekit run <pkg> [--grant perm1,perm2] [--ticks N]');
    const launcher = String(flags.launcher ?? 'vodaka').toLowerCase();
    const h = await createHarness({ kits: KIT_NAMES, launcher: launcher === 'larp-city' ? 'Larp-City' : 'Harness', profile: launcher === 'larp-city' ? 'larp-series-s' : 'vodaka-series-s', instance: { instance_id: `cli-run-${launcher}`, mode: 'harness' } });
    const loader = new ModLoader({ runtime: h.runtime });
    try {
      const grants = typeof flags.grant === 'string' ? flags.grant.split(',').map((s) => s.trim()).filter(Boolean) : null;
      const loaded = await loader.loadPackage(file, { grantedPermissions: grants, memoryBytes: flags.memory ? Number(flags.memory) : undefined });
      const onLoad = await loader.callMod(loaded.mod_id, 'on_load', []);
      const ticks = [];
      const tickCount = Math.max(0, Number(flags.ticks ?? 0));
      for (let i = 0; i < tickCount; i++) {
        await h.runtime.tick();
        const res = await loader.tickMods({});
        ticks.push(res[0] ?? null);
      }
      printJson({ ok: onLoad.ok, mode: 'harness', launcherProfile: launcher, loaded: { mod_id: loaded.mod_id, permissions: loaded.permissions, denied_permissions: loaded.denied_permissions, package_hash: loaded.package_hash }, on_load: onLoad, ticks, budgets: loader.budgetStatus(), disk: h.diskGuard.status() });
      return onLoad.ok ? 0 : 1;
    } finally {
      await loader.unloadAll();
      await h.cleanup();
    }
  }

  if (cmd === 'analyze' && sub === 'demo') {
    printJson(await runAnalysisDemo());
    return 0;
  }
  if (cmd === 'hotpatch' && sub === 'demo') {
    printJson(await runHotpatchDemo());
    return 0;
  }
  if (cmd === 'orchestrate' && sub === 'demo') {
    printJson(await runOrchestrationDemo());
    return 0;
  }

  if (cmd === 'matrix') {
    if (sub === 'validate') {
      const res = await validateAll({ silent: false });
      return res.valid ? 0 : 1;
    }
    if (sub === 'coverage') {
      const registry = new UsageMatrixRegistry();
      registry.assertValid();
      const { apiCoverageCheck } = await import('../../usage-matrix/validate.js');
      const api = await apiCoverageCheck(registry);
      const report = buildCoverageReport(registry, api);
      const outPath = path.join(REPO_ROOT, 'coverage-report.md');
      fs.writeFileSync(outPath, `${report}\n`, 'utf8');
      console.log(`wrote ${outPath}`);
      return 0;
    }
    throw new ViceKitError('VK_E_ARG', 'usage: vicekit matrix <validate|coverage>');
  }

  if (cmd === 'docs' && sub === 'check') {
    const { runDocsCheck } = await import('../../docs/check.js');
    const res = await runDocsCheck();
    console.log(`ViceKit docs consistency & security check: ${res.valid ? 'PASS' : 'FAIL'}`);
    console.log(`docs=${res.docsChecked} api_methods=${res.apiMethods} matrix=${JSON.stringify(res.matrix)}`);
    for (const e of res.errors.slice(0, 40)) console.log(`  ERROR: ${e}`);
    return res.valid ? 0 : 1;
  }

  if (cmd === 'api' && sub === 'dump') {
    const h = await createHarness({ kits: KIT_NAMES });
    try {
      printJson(h.runtime.apiCatalog());
    } finally {
      await h.cleanup();
    }
    return 0;
  }

  if (cmd === 'disk') {
    const dir = path.resolve(flags.dir ?? path.join(REPO_ROOT, '.vicekit-data'));
    const dg = new DiskGuard({ rootDir: dir });
    if (sub === 'status') {
      printJson(dg.status());
      return 0;
    }
    if (sub === 'cleanup') {
      const cleaned = dg.cleanupExpired();
      printJson({ cleaned, status: dg.status() });
      return 0;
    }
    throw new ViceKitError('VK_E_ARG', 'usage: vicekit disk <status|cleanup> [--dir <path>]');
  }

  if (cmd === 'test' && sub === 'report') {
    const result = await runTestsAndReport({ writeReport: true });
    console.log(`tests: total=${result.total} pass=${result.pass} fail=${result.fail} skipped=${result.skipped.length}; report written`);
    return result.fail === 0 ? 0 : 1;
  }

  if (cmd === 'coverage') {
    const result = await runKitCoverage();
    printJson(result);
    return result.ok ? 0 : 1;
  }

  console.error(`Unknown command: ${cmd}\n`);
  console.log(HELP);
  return 2;
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((err) => {
    if (err instanceof ViceKitError) {
      console.error(`${err.code}: ${err.message}`);
      if (err.details && Object.keys(err.details).length > 0) console.error(JSON.stringify(err.details, null, 2));
    } else {
      console.error(err?.stack ?? String(err));
    }
    process.exitCode = 1;
  });
