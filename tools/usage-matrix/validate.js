#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { UsageMatrixRegistry, MATRIX_KITS, summarizeMatrix, REPO_ROOT } from '../../core/usage-matrix/registry.js';
import { loadKitModules } from '../../core/runtime/game-runtime.js';
import { ViceKitError } from '../../core/errors.js';

export async function apiCoverageCheck(registry) {
  const modules = await loadKitModules(MATRIX_KITS);
  const missing = [];
  const totalApis = {};
  for (const mod of modules) {
    const kit = typeof mod.createKit === 'function' ? mod.createKit({}) : mod;
    const name = kit.meta?.name ?? mod.meta?.name;
    const methods = Object.keys(kit.methods ?? {});
    totalApis[name] = methods.length;
    for (const m of methods) {
      const mapped = registry.list({ kit: name }).some((item) => Array.isArray(item.api_refs) && item.api_refs.includes(m));
      if (!mapped) missing.push({ kit: name, method: m });
    }
  }
  return { missing, totalApis };
}

export async function validateAll({ silent = false } = {}) {
  const registry = new UsageMatrixRegistry();
  const errors = [...registry.errors];
  const api = await apiCoverageCheck(registry);
  for (const gap of api.missing) errors.push(`public API without matrix mapping: ${gap.kit}.${gap.method}`);
  const summary = summarizeMatrix(registry.list());
  // P0/P1 must never be uncovered.
  for (const item of registry.list()) {
    if ((item.priority === 'P0' || item.priority === 'P1') && item.coverage_status === 'uncovered') {
      errors.push(`P0/P1 item is uncovered: ${item.id}`);
    }
  }
  const result = { valid: errors.length === 0, errors, summary, api, registry };
  if (!silent) {
    console.log(`ViceKit usage-matrix validation: ${result.valid ? 'PASS' : 'FAIL'}`);
    console.log(`items=${summary.total} automated=${summary.by_status.automated} manual=${summary.by_status.manual} uncovered=${summary.by_status.uncovered}`);
    console.log(`by priority: P0=${summary.by_priority.P0} P1=${summary.by_priority.P1} P2=${summary.by_priority.P2}`);
    console.log(`public APIs mapped: ${Object.values(api.totalApis).reduce((a, b) => a + b, 0) - api.missing.length}/${Object.values(api.totalApis).reduce((a, b) => a + b, 0)}`);
    for (const err of errors.slice(0, 30)) console.log(`  ERROR: ${err}`);
    if (errors.length > 30) console.log(`  ... ${errors.length - 30} more`);
  }
  return result;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const res = await validateAll();
    process.exit(res.valid ? 0 : 1);
  } catch (err) {
    console.error(err instanceof ViceKitError ? `${err.code}: ${err.message}` : err);
    process.exit(1);
  }
}
