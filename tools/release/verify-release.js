#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZip } from '../../core/loader/zip.js';
import { readPackage } from '../../core/loader/package.js';
import { sha256 } from '../../core/util.js';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';

const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const TAG = `v${VERSION}`;
const DIST = path.join(REPO_ROOT, 'dist');
const SOURCE_ZIP = `vicekit-v${VERSION}.zip`;

function checkLocal() {
  const errors = [];
  const expected = ['SHA256SUMS', 'RELEASE_NOTES.md', 'coverage-report.md', 'test-report.md', 'example-mod.vckpkg', SOURCE_ZIP];
  for (const f of expected) if (!fs.existsSync(path.join(DIST, f))) errors.push(`missing dist asset: ${f}`);
  if (errors.length) return { valid: false, errors, checked: [] };

  // SHA256SUMS must cover every asset except itself and match bytes.
  const sums = new Map();
  for (const line of fs.readFileSync(path.join(DIST, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/)) {
    const m = line.match(/^([a-f0-9]{64})  (.+)$/);
    if (!m) { errors.push(`malformed SHA256SUMS line: ${line}`); continue; }
    sums.set(m[2], m[1]);
  }
  const distFiles = fs.readdirSync(DIST).filter((f) => fs.statSync(path.join(DIST, f)).isFile());
  for (const f of distFiles) {
    if (f === 'SHA256SUMS') continue;
    if (!sums.has(f)) errors.push(`SHA256SUMS does not list ${f}`);
    else {
      const actual = sha256(fs.readFileSync(path.join(DIST, f)));
      if (actual !== sums.get(f)) errors.push(`SHA256SUMS mismatch for ${f}`);
    }
  }

  // .vckpkg must pass full package validation.
  try {
    const pkg = readPackage(fs.readFileSync(path.join(DIST, 'example-mod.vckpkg')));
    if (pkg.manifest.id !== 'com.vicekit.example-mod') errors.push('example-mod.vckpkg has unexpected manifest id');
  } catch (err) {
    errors.push(`example-mod.vckpkg invalid: ${err.message}`);
  }

  // Source zip: no native extensions, no native magic, no forbidden strings.
  const forbidden = [
    new RegExp('127\\.0\\.0\\.1' + ':7897'),
    new RegExp('\\b' + 'VI' + 'SE\\b'),
    new RegExp('Charactor' + 'Kit'),
    new RegExp('\\bVod' + 'ka\\b'),
    new RegExp('Larp' + '\\s+City'),
    new RegExp('Larp' + 'City'),
    new RegExp('[A-Za-z]:[\\\\/](?:AAA_GTA6|BitTorrent|Users[\\\\/]Lamio|Users[\\\\/][^\\\\/]+[\\\\/]AppData[\\\\/]Local[\\\\/]Temp)'),
    new RegExp('ghp' + '_[A-Za-z0-9]{20,}'),
    new RegExp('github' + '_pat_[A-Za-z0-9_]{20,}'),
    new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----'),
  ];
  try {
    const entries = readZip(fs.readFileSync(path.join(DIST, SOURCE_ZIP)), { maxEntries: 10000, maxEntryBytes: 32 * 1024 * 1024, maxUncompressedBytes: 128 * 1024 * 1024, maxPackageBytes: 64 * 1024 * 1024, maxCompressionRatio: 100000 });
    for (const e of entries) {
      const ext = path.extname(e.name).toLowerCase();
      if (['.exe', '.dll', '.so', '.dylib', '.asi', '.sys', '.pdb', '.obj'].includes(ext)) errors.push(`native file in source release: ${e.name}`);
      if (e.data.length >= 2 && e.data[0] === 0x4d && e.data[1] === 0x5a) errors.push(`PE-like bytes in source release: ${e.name}`);
      if (e.data.length >= 4 && e.data[0] === 0x7f && e.data[1] === 0x45 && e.data[2] === 0x4c && e.data[3] === 0x46) errors.push(`ELF-like bytes in source release: ${e.name}`);
      if (e.name.startsWith('.git/') || e.name.startsWith('dist/') || e.name.startsWith('core/vm/native/bin/')) errors.push(`forbidden path in source release: ${e.name}`);
      if (/\.(md|json|js|mjs|luau|vck|proto|ps1|txt|hpp|cpp)$/i.test(e.name) && e.data.length < 2 * 1024 * 1024) {
        const text = e.data.toString('utf8');
        for (const re of forbidden) {
          if (re.test(text)) errors.push(`forbidden content pattern ${re.source.slice(0, 24)}... in ${e.name}`);
        }
      }
    }
    if (!entries.some((e) => e.name === 'package.json')) errors.push('source zip missing package.json');
    if (!entries.some((e) => e.name === 'docs/function.md')) errors.push('source zip missing docs/function.md');
  } catch (err) {
    errors.push(`source zip invalid: ${err.message}`);
  }

  for (const doc of ['coverage-report.md', 'test-report.md']) {
    const text = fs.readFileSync(path.join(DIST, doc), 'utf8');
    if (forbidden[0].test(text) || forbidden[1].test(text)) errors.push(`forbidden content in ${doc}`);
  }
  let tagInfo = null;
  try {
    tagInfo = { tag: TAG, notes_present: fs.readFileSync(path.join(DIST, 'RELEASE_NOTES.md'), 'utf8').includes(TAG) };
    if (!tagInfo.notes_present) errors.push(`RELEASE_NOTES.md does not reference tag ${TAG}`);
  } catch (err) {
    errors.push(`RELEASE_NOTES.md unreadable: ${err.message}`);
  }
  return { valid: errors.length === 0, errors, checked: distFiles, tagInfo, sums: Object.fromEntries(sums) };
}

async function getToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync('git', ['credential', 'fill'], { cwd: REPO_ROOT, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', windowsHide: true });
    if (r.status === 0) {
      const m = (r.stdout || '').match(/^password=(.+)$/m);
      if (m) return m[1].trim();
    }
  } catch {
    // ignore
  }
  return null;
}

async function checkRemote() {
  const token = await getToken();
  const headers = { 'User-Agent': 'ViceKit-Release-Verifier', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const out = { tag: TAG, repo: 'lamioIsNew/ViceKit', release: null, assets: [], errors: [] };
  try {
    const relRes = await fetch(`https://api.github.com/repos/lamioIsNew/ViceKit/releases/tags/${TAG}`, { headers });
    if (!relRes.ok) {
      out.errors.push(`release lookup failed: HTTP ${relRes.status}`);
      return out;
    }
    const rel = await relRes.json();
    out.release = { id: rel.id, html_url: rel.html_url, tag_name: rel.tag_name, name: rel.name, draft: rel.draft, prerelease: rel.prerelease, published_at: rel.published_at };
    out.assets = (rel.assets ?? []).map((a) => ({ name: a.name, size: a.size, digest: a.digest ?? null, browser_download_url: a.browser_download_url }));
    const names = new Set(out.assets.map((a) => a.name));
    for (const expected of ['SHA256SUMS', 'RELEASE_NOTES.md', 'coverage-report.md', 'test-report.md', 'example-mod.vckpkg', SOURCE_ZIP]) {
      if (!names.has(expected)) out.errors.push(`remote release missing asset: ${expected}`);
    }
    // Verify uploaded asset digests when GitHub exposes sha256 digests.
    for (const a of rel.assets ?? []) {
      if (a.digest && a.digest.startsWith('sha256:')) {
        const local = path.join(DIST, a.name);
        if (fs.existsSync(local) && sha256(fs.readFileSync(local)) !== a.digest.slice(7)) out.errors.push(`remote digest mismatch for ${a.name}`);
      }
    }
  } catch (err) {
    out.errors.push(`remote check network error: ${err.message}`);
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const local = checkLocal();
  const wantRemote = process.argv.includes('--remote');
  const remote = wantRemote ? await checkRemote() : null;
  const valid = local.valid && (!remote || remote.errors.length === 0);
  console.log(JSON.stringify({ valid, local, remote }, null, 2));
  // Prefer exitCode over process.exit(): on Windows, exiting while the fetch/undici
  // socket handles are still closing can trip a libuv assertion after successful output.
  process.exitCode = valid ? 0 : 1;
}

export { checkLocal, checkRemote, TAG, SOURCE_ZIP };
