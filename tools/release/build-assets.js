#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZip, readZip } from '../../core/loader/zip.js';
import { packDirectory, readPackage } from '../../core/loader/package.js';
import { sha256 } from '../../core/util.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.vicekit-data', 'coverage', 'test-results', '.vscode', '.idea', '.specs']);
const SKIP_EXTS = new Set(['.exe', '.dll', '.so', '.dylib', '.pdb', '.obj', '.ilk', '.asi', '.sys', '.zip', '.vckpkg', '.log']);

function collectSourceFiles(dir, rel = '', out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${ent.name}` : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (relPath === 'core/vm/native/build' || relPath === 'core/vm/native/bin') continue;
      collectSourceFiles(full, relPath, out);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      if (ent.name.endsWith('.tmp')) continue;
      if (ent.name === '.env' || ent.name.startsWith('.env.') || ['.pem', '.key', '.pat'].includes(ext)) continue;
      out.push(relPath);
    }
  }
  return out;
}

function crcSafeSort(a, b) {
  return a.localeCompare(b);
}

export function buildReleaseAssets({ version = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version } = {}) {
  const distDir = path.join(REPO_ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  // Remove stale files so dist/ exactly matches SHA256SUMS and verify-release passes.
  for (const name of fs.readdirSync(distDir)) {
    const full = path.join(distDir, name);
    if (fs.statSync(full).isFile()) fs.rmSync(full, { force: true });
  }
  const built = [];

  // 1. Example .vckpkg (built and validated through the real packager).
  const pkgPath = path.join(distDir, 'example-mod.vckpkg');
  const packed = packDirectory(path.join(REPO_ROOT, 'mods', 'example-mod'), { outputPath: pkgPath });
  readPackage(fs.readFileSync(pkgPath)); // re-validate from disk
  built.push('example-mod.vckpkg');

  // 2. Source distribution zip (no native executables, no build outputs, no .git).
  const sourceName = `vicekit-v${version}.zip`;
  const files = collectSourceFiles(REPO_ROOT).sort(crcSafeSort);
  for (const required of ['package.json', 'README.md', 'LICENSE', 'docs/function.md', 'docs/docs.md', 'coverage-report.md', 'RELEASE_NOTES.md', 'sdk/schema/mod.schema.json', 'protocols/orchestrator.proto', 'core/vm/native/vicekit_luau_host.cpp', 'core/vm/native/build.ps1']) {
    if (!files.includes(required)) throw new Error(`required release source file missing: ${required}`);
  }
  const entries = files.map((rel) => ({ name: rel, data: fs.readFileSync(path.join(REPO_ROOT, ...rel.split('/'))), method: 8 }));
  const zip = createZip(entries, { mtime: new Date('2026-12-20T00:00:00Z') });
  // Defensive re-parse of what we are about to publish.
  const parsed = readZip(zip, { maxEntries: 10000, maxEntryBytes: 32 * 1024 * 1024, maxUncompressedBytes: 128 * 1024 * 1024, maxPackageBytes: 64 * 1024 * 1024, maxCompressionRatio: 100000 });
  for (const e of parsed) {
    if (SKIP_EXTS.has(path.extname(e.name).toLowerCase())) throw new Error(`refusing to publish native/archive entry in source zip: ${e.name}`);
    if (e.data.length >= 2 && e.data[0] === 0x4d && e.data[1] === 0x5a) throw new Error(`refusing to publish PE-like bytes: ${e.name}`);
    if (e.data.length >= 4 && e.data[0] === 0x7f && e.data[1] === 0x45 && e.data[2] === 0x4c && e.data[3] === 0x46) throw new Error(`refusing to publish ELF-like bytes: ${e.name}`);
  }
  const sourcePath = path.join(distDir, sourceName);
  fs.writeFileSync(sourcePath, zip);
  built.push(sourceName);

  // 3. Copy required documents.
  for (const name of ['RELEASE_NOTES.md', 'coverage-report.md', 'docs/test-report.md']) {
    const src = path.join(REPO_ROOT, ...name.split('/'));
    if (!fs.existsSync(src)) throw new Error(`required release document missing: ${name}`);
    const outName = name === 'docs/test-report.md' ? 'test-report.md' : name;
    fs.copyFileSync(src, path.join(distDir, outName));
    built.push(outName);
  }

  // 4. SHA256SUMS (checksums for all other assets).
  const lines = [];
  for (const name of [...built].sort(crcSafeSort)) {
    lines.push(`${sha256(fs.readFileSync(path.join(distDir, name)))}  ${name}`);
  }
  const sumsPath = path.join(distDir, 'SHA256SUMS');
  fs.writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');
  const assets = fs.readdirSync(distDir).filter((f) => !f.endsWith('.tmp')).sort(crcSafeSort);
  return {
    version,
    tag: `v${version}`,
    distDir,
    assets: assets.map((name) => ({ name, bytes: fs.statSync(path.join(distDir, name)).size, sha256: sha256(fs.readFileSync(path.join(distDir, name))) })),
    source_file_count: files.length,
    source_zip_bytes: zip.length,
    example_package: { size: packed.size, package_hash: packed.package_hash },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = buildReleaseAssets();
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`release asset build failed: ${err.message}`);
    process.exit(1);
  }
}
