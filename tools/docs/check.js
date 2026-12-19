#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, UsageMatrixRegistry, MATRIX_KITS, summarizeMatrix } from '../../core/usage-matrix/registry.js';
import { loadKitModules } from '../../core/runtime/game-runtime.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'third_party', 'build', 'bin', 'coverage', '.vicekit-data', 'test-results']);
const TEXT_EXT = new Set(['.md', '.json', '.js', '.mjs', '.cjs', '.luau', '.vck', '.proto', '.ps1', '.yml', '.yaml', '.txt']);

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (TEXT_EXT.has(path.extname(ent.name).toLowerCase()) || ent.name === 'LICENSE' || ent.name === 'SHA256SUMS') out.push(full);
  }
  return out;
}

function buildForbiddenPatterns() {
  return [
    { name: 'hardcoded local proxy endpoint', re: new RegExp('127\\.0\\.0\\.1' + ':7897') },
    { name: 'forbidden legacy framework mention', re: new RegExp('\\b' + 'VI' + 'SE\\b') },
    { name: 'misspelled CharacterKit', re: new RegExp('Charactor' + 'Kit') },
    { name: 'misspelled Vodaka', re: new RegExp('\\bVod' + 'ka\\b') },
    { name: 'misspelled Larp-City (space variant)', re: new RegExp('Larp' + '\\s+City') },
    { name: 'misspelled Larp-City (no-hyphen variant)', re: new RegExp('Larp' + 'City') },
    { name: 'machine-specific absolute path', re: new RegExp('[A-Za-z]:[\\\\/](?:AAA_GTA6|BitTorrent|Users[\\\\/]Lamio|Users[\\\\/][^\\\\/]+[\\\\/]AppData[\\\\/]Local[\\\\/]Temp)') },
    { name: 'GitHub classic token literal', re: new RegExp('ghp' + '_[A-Za-z0-9]{20,}') },
    { name: 'GitHub fine-grained token literal', re: new RegExp('github' + '_pat_[A-Za-z0-9_]{20,}') },
    { name: 'private key literal', re: new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----') },
  ];
}

export async function runDocsCheck() {
  const errors = [];
  const warnings = [];
  const requiredDocs = [
    'README.md', 'LICENSE', 'RELEASE_NOTES.md',
    'docs/architecture.md', 'docs/scripting.md', 'docs/security.md', 'docs/module-api.md', 'docs/dynamic-analysis.md',
    'docs/hotpatch.md', 'docs/multi-ai-orchestration.md', 'docs/function.md', 'docs/docs.md',
    'coverage-report.md', 'docs/test-report.md',
  ];
  for (const rel of requiredDocs) {
    if (!fs.existsSync(path.join(REPO_ROOT, rel))) errors.push(`missing required documentation file: ${rel}`);
  }
  for (const kit of MATRIX_KITS) {
    for (const ext of ['json', 'md']) {
      const rel = `docs/usage-matrix/${kit}.${ext}`;
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) errors.push(`missing usage matrix file: ${rel}`);
    }
  }
  for (const role of ['planner', 'observer', 'analyzer', 'builder', 'verifier', 'reviewer']) {
    for (const f of ['role.json', 'README.md']) {
      const rel = `agents/${role}/${f}`;
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) errors.push(`missing agent role definition: ${rel}`);
    }
  }

  // Forbidden text scan over the repository (excluding third_party and generated dirs/checker itself).
  const patterns = buildForbiddenPatterns();
  const selfExcluded = new Set([path.join(REPO_ROOT, 'tools', 'docs', 'check.js'), path.join(REPO_ROOT, 'tests', 'integration', 'docs-security.test.js')]);
  for (const file of walk(REPO_ROOT)) {
    if (selfExcluded.has(file)) continue;
    let text;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const p of patterns) {
      const m = text.match(p.re);
      if (m) {
        const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
        const line = text.slice(0, text.indexOf(m[0])).split('\n').length;
        errors.push(`forbidden content (${p.name}) in ${rel}:${line}`);
      }
    }
  }

  // Function/tutorial documentation coverage against the real API catalog.
  let apiMethods = [];
  try {
    const modules = await loadKitModules(MATRIX_KITS);
    for (const mod of modules) {
      const kit = typeof mod.createKit === 'function' ? mod.createKit({}) : mod;
      const name = kit.meta?.name ?? mod.meta?.name;
      for (const method of Object.keys(kit.methods ?? {})) apiMethods.push({ kit: name, method });
    }
  } catch (err) {
    errors.push(`cannot load kit modules for API doc check: ${err.message}`);
  }
  const fnDoc = fs.existsSync(path.join(REPO_ROOT, 'docs/function.md')) ? fs.readFileSync(path.join(REPO_ROOT, 'docs/function.md'), 'utf8') : '';
  const tutorial = fs.existsSync(path.join(REPO_ROOT, 'docs/docs.md')) ? fs.readFileSync(path.join(REPO_ROOT, 'docs/docs.md'), 'utf8') : '';
  if (fnDoc) {
    for (const m of apiMethods) {
      if (!fnDoc.includes(m.method)) errors.push(`docs/function.md is missing public API documentation: ${m.method}`);
    }
    for (const token of ['core/loader', 'core/runtime', 'core/vm', 'core/sandbox', 'core/bridge', 'core/platform', 'core/orchestrator', 'core/session', 'core/analysis', 'core/hotpatch', 'core/launcher-adapter', 'core/command-bus', 'core/disk-guard', 'core/usage-matrix', 'core/protocol', 'core/schema', 'agents/', 'tools/', 'sdk/schema', 'sdk/luau', 'protocols/', 'uncovered', 'residual risk', 'coverage-report.md']) {
      if (!fnDoc.includes(token)) errors.push(`docs/function.md is missing required section/topic token: ${token}`);
    }
    for (const kit of MATRIX_KITS) {
      if (!fnDoc.includes(kit)) errors.push(`docs/function.md does not cover kit: ${kit}`);
      if (!fnDoc.includes(`docs/usage-matrix/${kit}.md`)) errors.push(`docs/function.md does not link matrix for ${kit}`);
    }
  }
  if (tutorial) {
    for (const token of ['Vodaka', 'Larp-City', '.vck', '.vckpkg', 'permissions', 'dynamic analysis', 'hotpatch', 'write window', 'rollback', 'disk budget', 'Release', 'HTTPS_PROXY', 'troubleshooting']) {
      if (!tutorial.toLowerCase().includes(token.toLowerCase())) errors.push(`docs/docs.md tutorial is missing topic: ${token}`);
    }
  }

  // Coverage report and matrix consistency.
  let matrixSummary = null;
  try {
    const registry = new UsageMatrixRegistry();
    if (registry.errors.length > 0) errors.push(...registry.errors.map((e) => `matrix: ${e}`));
    matrixSummary = summarizeMatrix(registry.list());
    const covPath = path.join(REPO_ROOT, 'coverage-report.md');
    if (fs.existsSync(covPath)) {
      const cov = fs.readFileSync(covPath, 'utf8');
      if (!cov.includes(`| Total enumerated matrix items | ${matrixSummary.total} |`)) errors.push('coverage-report.md total does not match the usage-matrix registry (run tools/usage-matrix/coverage.js)');
      if (!/does not claim 100% coverage/i.test(cov)) errors.push('coverage-report.md must explicitly state it does not claim 100% coverage');
      for (const kit of MATRIX_KITS) if (!cov.includes(`| ${kit} |`)) errors.push(`coverage-report.md missing kit row: ${kit}`);
    }
  } catch (err) {
    errors.push(`coverage report check failed: ${err.message}`);
  }

  // Native binary should not be tracked / present in docs or release assets; build output is gitignored.
  const gitignore = fs.existsSync(path.join(REPO_ROOT, '.gitignore')) ? fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8') : '';
  for (const token of ['core/vm/native/bin/', 'dist/', '.vicekit-data/', '.env']) {
    if (!gitignore.includes(token)) errors.push(`.gitignore missing expected entry: ${token}`);
  }

  return { valid: errors.length === 0, errors, warnings, docsChecked: requiredDocs.length, apiMethods: apiMethods.length, matrix: matrixSummary ? { total: matrixSummary.total, automated: matrixSummary.by_status.automated, manual: matrixSummary.by_status.manual, uncovered: matrixSummary.by_status.uncovered } : null };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runDocsCheck().then((r) => {
    console.log(`ViceKit docs consistency & security check: ${r.valid ? 'PASS' : 'FAIL'}`);
    console.log(`docs=${r.docsChecked} api_methods=${r.apiMethods} matrix=${JSON.stringify(r.matrix)}`);
    for (const e of r.errors.slice(0, 40)) console.log(`  ERROR: ${e}`);
    if (r.errors.length > 40) console.log(`  ... ${r.errors.length - 40} more`);
    process.exit(r.valid ? 0 : 1);
  }).catch((err) => { console.error(err); process.exit(1); });
}
