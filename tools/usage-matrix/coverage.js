#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UsageMatrixRegistry, MATRIX_KITS, MATRIX_DIMENSIONS, MATRIX_PRIORITIES, MATRIX_STATUSES, summarizeMatrix, REPO_ROOT } from '../../core/usage-matrix/registry.js';

const pct = (n, d) => (d === 0 ? '0.0%' : `${((n / d) * 100).toFixed(1)}%`);

function table(headers, rows) {
  const out = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) out.push(`| ${row.join(' | ')} |`);
  return out.join('\n');
}

export function buildCoverageReport(registry, apiInfo = { missing: [], totalApis: {} }, { generatedAt = new Date().toISOString() } = {}) {
  const items = registry.list();
  const s = summarizeMatrix(items);
  const lines = [];
  lines.push('# ViceKit Coverage Report');
  lines.push('');
  lines.push(`Generated: ${generatedAt}`);
  lines.push('');
  lines.push('> This report is generated from `docs/usage-matrix/*.json` by `node tools/usage-matrix/coverage.js`.');
  lines.push('> **ViceKit does not claim 100% coverage.** Automated coverage runs against the deterministic in-process compatibility-layer harness (Vodaka semantics), not against a live GTA VI process. Live-game, GPU/hardware, real input devices and real Vodaka/Larp-City attach remain manual or uncovered and are listed explicitly below.');
  lines.push('');
  lines.push('## 1. Overall metrics');
  lines.push('');
  const total = s.total;
  const auto = s.by_status.automated;
  const manual = s.by_status.manual;
  const uncovered = s.by_status.uncovered;
  lines.push(table(['Metric', 'Value'], [
    ['Total enumerated matrix items', String(total)],
    ['Automated (executed by `tests/usage-matrix/matrix-items.test.js`)', `${auto} (${pct(auto, total)})`],
    ['Manual (explicit steps, not auto-executed)', `${manual} (${pct(manual, total)})`],
    ['Uncovered (explicit reason + residual risk)', `${uncovered} (${pct(uncovered, total)})`],
    ['Automated + manual (documented coverage)', `${auto + manual} (${pct(auto + manual, total)})`],
    ['P0/P1 automated or manual', `${s.by_priority_status.P0.automated + s.by_priority_status.P0.manual + s.by_priority_status.P1.automated + s.by_priority_status.P1.manual}/${s.by_priority.P0 + s.by_priority.P1} (${pct(s.by_priority_status.P0.automated + s.by_priority_status.P0.manual + s.by_priority_status.P1.automated + s.by_priority_status.P1.manual, s.by_priority.P0 + s.by_priority.P1)})`],
    ['P0/P1 uncovered (must be 0)', String(s.by_priority_status.P0.uncovered + s.by_priority_status.P1.uncovered)],
  ]));
  lines.push('');
  lines.push('Coverage rates are item-count based, not code line coverage. Passing test counts are recorded in `docs/test-report.md` from the actual `node --test` run.');
  lines.push('');
  lines.push('## 2. By Kit');
  lines.push('');
  lines.push(table(['Kit', 'Total', 'Automated', 'Manual', 'Uncovered', 'Automated %', 'P0', 'P1', 'P2'], MATRIX_KITS.map((kit) => {
    const k = s.by_kit[kit] ?? { total: 0, automated: 0, manual: 0, uncovered: 0, p0: 0, p1: 0, p2: 0 };
    return [kit, k.total, k.automated, k.manual, k.uncovered, pct(k.automated, k.total), k.p0, k.p1, k.p2];
  })));
  lines.push('');
  lines.push('## 3. By Priority');
  lines.push('');
  lines.push(table(['Priority', 'Total', 'Automated', 'Manual', 'Uncovered', 'Automated %', 'Documented %'], MATRIX_PRIORITIES.map((p) => {
    const row = s.by_priority_status[p];
    const tot = s.by_priority[p];
    return [p, tot, row.automated, row.manual, row.uncovered, pct(row.automated, tot), pct(row.automated + row.manual, tot)];
  })));
  lines.push('');
  lines.push('## 4. By Dimension');
  lines.push('');
  const dims = Object.keys(s.by_dimension).sort((a, b) => MATRIX_DIMENSIONS.indexOf(a) - MATRIX_DIMENSIONS.indexOf(b) || a.localeCompare(b));
  lines.push(table(['Dimension', 'Total', 'Automated', 'Manual', 'Uncovered', 'Automated %'], dims.map((d) => {
    const row = s.by_dimension[d];
    return [d, row.total, row.automated, row.manual, row.uncovered, pct(row.automated, row.total)];
  })));
  lines.push('');
  lines.push('## 5. Public API → Matrix Traceability');
  lines.push('');
  const totalApis = Object.values(apiInfo.totalApis ?? {}).reduce((a, b) => a + b, 0);
  lines.push(`Public kit APIs mapped to at least one matrix item: **${totalApis - (apiInfo.missing?.length ?? 0)} / ${totalApis}**. Unmapped APIs are a merge blocker (validated by \`npm run matrix:validate\`).`);
  lines.push('');
  if (apiInfo.totalApis) {
    lines.push(table(['Kit', 'Public API methods', 'Unmapped'], MATRIX_KITS.map((kit) => [kit, apiInfo.totalApis[kit] ?? 0, (apiInfo.missing ?? []).filter((m) => m.kit === kit).length])));
    lines.push('');
  }
  lines.push('## 6. Hotpatch → Matrix Traceability');
  lines.push('');
  const hp = items.filter((i) => i.hotpatch === true);
  lines.push(`Hotpatch-related matrix items: **${hp.length}** (automated: ${hp.filter((i) => i.coverage_status === 'automated').length}, manual: ${hp.filter((i) => i.coverage_status === 'manual').length}, uncovered: ${hp.filter((i) => i.coverage_status === 'uncovered').length}).`);
  lines.push('');
  if (hp.length > 0) {
    lines.push(table(['Matrix ID', 'Kit', 'Scenario', 'Priority', 'Status', 'API refs'], hp.map((i) => [i.id, i.kit, i.scenario.replace(/\|/g, '/'), i.priority, i.coverage_status, (i.api_refs ?? []).join(', ')])));
    lines.push('');
  }
  lines.push('## 7. Uncovered Items (explicit)');
  lines.push('');
  const unc = items.filter((i) => i.coverage_status === 'uncovered');
  if (unc.length === 0) {
    lines.push('No uncovered items were declared. This is **not** evidence of complete coverage: manual items and harness-only automation still carry residual risk listed in §9.');
  } else {
    lines.push(table(['Matrix ID', 'Kit', 'Dimension', 'Priority', 'Scenario', 'Reason', 'Residual risk'], unc.map((i) => [i.id, i.kit, i.dimension, i.priority, i.scenario.replace(/\|/g, '/'), (i.uncovered_reason ?? '').replace(/\|/g, '/'), (i.residual_risk ?? '').replace(/\|/g, '/')])));
  }
  lines.push('');
  lines.push('## 8. Manual Verification Items');
  lines.push('');
  const man = items.filter((i) => i.coverage_status === 'manual');
  lines.push(table(['Matrix ID', 'Kit', 'Dimension', 'Priority', 'Scenario', 'Manual steps summary', 'Residual risk'], man.map((i) => [i.id, i.kit, i.dimension, i.priority, i.scenario.replace(/\|/g, '/'), (i.manual_steps ?? []).join(' / ').replace(/\|/g, '/').slice(0, 240), (i.residual_risk ?? '').replace(/\|/g, '/')])));
  lines.push('');
  lines.push('## 9. Coverage Boundaries & Residual Risks');
  lines.push('');
  lines.push('- **Runtime under test:** the Node in-process RuntimeKernel harness with Vodaka/Larp-City profiles. It models single-instance state, permissions, write windows, probes and memory hotpatches; it is not the real GTA VI process.');
  lines.push('- **Live attach:** real Vodaka/Larp-City sessions require a running game and an authorized `VICEKIT_BRIDGE_ENDPOINT`; when absent, live attach is reported SKIPPED/BLOCKED (never PASS). Live in-game hotpatch verification, real renderer output, HDR/DPI, real controller/IME/audio and real texture upload are therefore manual or uncovered.');
  lines.push('- **Luau sandbox:** automated tests execute the real native Luau 0.751 VM (memory ceiling, instruction budget, stripped globals, whitelisted host bridge). The parent process, adapter and kernel remain trusted computing base.');
  lines.push('- **Disk guard:** artifacts are bounded, compressed and rotated under an 8 MiB default budget; full memory dumps are rejected. Real game-memory snapshot spill is not exercised against a live title.');
  lines.push('- **Compatibility profiles:** Vodaka and Larp-City matrix items use the same kernel with profile differences (e.g. Larp-City PiP/split-screen unsupported); actual backend/driver differences are not simulated.');
  lines.push('- **Version drift:** game/compat-layer versions beyond 1.0.2.1 / Vodaka 0.7.7 are not dynamically tested.');
  lines.push('- **Residual risk:** unknown game updates, anti-cheat behaviour, GPU driver defects, real controller/IME edge cases, and unenumerated usage possibilities remain. Treat coverage numbers as bounded evidence, not proof of completeness.');
  lines.push('');
  lines.push('## 10. Reproduce');
  lines.push('');
  lines.push('```powershell');
  lines.push('node tools/usage-matrix/validate.js');
  lines.push('node --test --test-concurrency=1 tests/usage-matrix/matrix-items.test.js');
  lines.push('node tools/usage-matrix/coverage.js');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const registry = new UsageMatrixRegistry();
  if (registry.errors.length > 0) {
    console.error('Matrix registry errors:');
    for (const e of registry.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const { apiCoverageCheck } = await import('./validate.js');
  const api = await apiCoverageCheck(registry);
  const report = buildCoverageReport(registry, api);
  const outPath = path.join(REPO_ROOT, 'coverage-report.md');
  fs.writeFileSync(outPath, `${report}\n`, 'utf8');
  const s = summarizeMatrix(registry.list());
  console.log(`coverage-report.md written: items=${s.total} automated=${s.by_status.automated} manual=${s.by_status.manual} uncovered=${s.by_status.uncovered}`);
  if (api.missing.length > 0) {
    console.error(`Unmapped APIs: ${api.missing.map((m) => `${m.kit}.${m.method}`).join(', ')}`);
    process.exit(1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main().catch((err) => { console.error(err); process.exit(1); });
