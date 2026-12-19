#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadKitModules, KIT_NAMES } from '../../core/runtime/game-runtime.js';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';

const outIdx = process.argv.indexOf('--out');
const outFile = outIdx >= 0 ? process.argv[outIdx + 1] : null;
const modules = await loadKitModules(KIT_NAMES);
const kits = [];
for (const mod of modules) {
  const kit = typeof mod.createKit === 'function' ? mod.createKit({}) : mod;
  const meta = kit.meta ?? mod.meta;
  kits.push({
    name: meta.name,
    version: meta.version,
    description: meta.description,
    permissions: meta.permissions,
    errorCodes: meta.errorCodes,
    probePoints: meta.probePoints,
    hotpatchCandidates: meta.hotpatchCandidates,
    methods: Object.entries(kit.methods ?? {}).map(([method, def]) => ({ method, kind: def.kind, permission: def.permission ?? `${meta.name}.${def.kind}`, description: def.description ?? '', args: def.args ?? [] })),
    hooks: Object.entries(kit.hooks ?? {}).map(([hook, def]) => ({ hook: hook.startsWith(`${meta.name}.`) ? hook : `${meta.name}.${hook}`, type: def.type, target: def.target, description: def.description ?? '' })),
    config: kit.config ?? {},
    memoryRegions: (kit.memoryRegions ?? []).map((r) => ({ id: r.id, name: r.name, baseAddress: r.baseAddress, bytes: Buffer.from(r.hex ?? '', 'hex').length })),
    vtables: kit.vtables ?? {},
  });
}
const catalog = { api_version: '1.0', generated_at: new Date().toISOString(), kits };
const text = `${JSON.stringify(catalog, null, 2)}\n`;
if (outFile) {
  const dest = path.resolve(outFile);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text, 'utf8');
  console.log(`wrote ${dest} (${kits.length} kits, ${kits.reduce((n, k) => n + k.methods.length, 0)} methods)`);
} else {
  process.stdout.write(text);
}
