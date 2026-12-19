#!/usr/bin/env node
// Creates (or updates) the GitHub Release for the current version tag and
// uploads every asset in dist/ listed by SHA256SUMS plus RELEASE_NOTES.md and
// SHA256SUMS itself. Authentication is read from GH_TOKEN/GITHUB_TOKEN or the
// local git credential helper; the token is never printed or written anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';
import { sha256 } from '../../core/util.js';
import { checkLocal } from './verify-release.js';

const OWNER = 'lamioIsNew';
const REPO = 'ViceKit';
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const TAG = `v${VERSION}`;
const DIST = path.join(REPO_ROOT, 'dist');
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const UPLOADS = `https://uploads.github.com/repos/${OWNER}/${REPO}`;
const DRY_RUN = process.argv.includes('--dry-run');

function tokenFromGitCredential() {
  try {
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

async function api(method, url, { headers = {}, body = undefined, raw = false } = {}) {
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data && typeof data === 'object' ? data.message ?? text : text;
    const err = new Error(`${method} ${url.replace(UPLOADS, 'https://uploads.github.com/...').replace(API, 'https://api.github.com/...')} -> HTTP ${res.status}: ${String(msg).slice(0, 500)}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return raw ? { res, data } : data;
}

function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.zip' || ext === '.vckpkg') return 'application/zip';
  if (ext === '.md') return 'text/markdown; charset=utf-8';
  return 'application/octet-stream';
}

async function main() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || tokenFromGitCredential();
  if (!token) {
    console.error('No GitHub token available (GH_TOKEN/GITHUB_TOKEN/git credential helper all empty). Not publishing.');
    process.exit(1);
  }
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ViceKit-Release-Publisher', 'X-GitHub-Api-Version': '2022-11-28' };

  const notesPath = path.join(DIST, 'RELEASE_NOTES.md');
  const shaPath = path.join(DIST, 'SHA256SUMS');
  for (const f of [notesPath, shaPath]) if (!fs.existsSync(f)) throw new Error(`missing dist/${path.basename(f)}; run npm run release:assets first`);
  const body = fs.readFileSync(notesPath, 'utf8');

  // Local integrity gate: never publish if checksums/package/source-zip hygiene fails.
  const localCheck = checkLocal();
  if (!localCheck.valid) throw new Error(`local release verification failed; refusing to publish: ${localCheck.errors.join('; ')}`);

  // Strictly parse SHA256SUMS: safe basenames only, path confined to dist/, digest must match local bytes.
  const distRoot = path.resolve(DIST);
  const sums = new Map();
  for (const line of fs.readFileSync(shaPath, 'utf8').trim().split(/\r?\n/)) {
    const m = line.match(/^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9._-]{0,120})$/);
    if (!m) throw new Error(`malformed SHA256SUMS line: ${line.slice(0, 120)}`);
    const [, digest, name] = m;
    if (name === 'SHA256SUMS' || sums.has(name)) throw new Error(`invalid or duplicate asset name in SHA256SUMS: ${name}`);
    if (name !== path.basename(name) || name.includes('/') || name.includes('\\')) throw new Error(`unsafe asset name in SHA256SUMS: ${name}`);
    const full = path.resolve(distRoot, name);
    if (full !== distRoot && !full.startsWith(distRoot + path.sep)) throw new Error(`asset path escapes dist/: ${name}`);
    if (!fs.existsSync(full)) throw new Error(`missing release asset in dist/: ${name}`);
    const data = fs.readFileSync(full);
    const actual = sha256(data);
    if (actual !== digest) throw new Error(`local checksum mismatch for ${name}: SHA256SUMS=${digest}, actual=${actual}`);
    sums.set(name, { digest, size: data.length });
  }
  const assetNames = [...sums.keys(), 'SHA256SUMS'];
  if (!sums.has('RELEASE_NOTES.md')) throw new Error('SHA256SUMS does not cover RELEASE_NOTES.md');

  if (DRY_RUN) {
    console.log(JSON.stringify({ dry_run: true, tag: TAG, repo: `${OWNER}/${REPO}`, assets: assetNames, local_verified: true }, null, 2));
    return;
  }

  // Authenticated identity check (never prints the token).
  const user = await api('GET', 'https://api.github.com/user', { headers });
  console.log(`Authenticated as ${user.login}; publishing release ${TAG} to ${OWNER}/${REPO}`);

  // 1. Create release as a draft so a partial upload never becomes public; reuse existing release.
  let release = null;
  let createdDraft = false;
  try {
    release = await api('POST', `${API}/releases`, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: TAG, target_commitish: 'main', name: `ViceKit ${TAG}`, body, draft: true, prerelease: false }),
    });
    createdDraft = true;
    console.log(`Created draft release id=${release.id}`);
  } catch (err) {
    if (err.status === 422) {
      try {
        release = await api('GET', `${API}/releases/tags/${TAG}`, { headers });
        console.log(`Release already exists for ${TAG}; reusing id=${release.id}`);
        release = await api('PATCH', `${API}/releases/${release.id}`, {
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: `ViceKit ${TAG}`, body }),
        });
      } catch (inner) {
        throw new Error(`GitHub rejected release creation (HTTP 422: ${err.message}); tag ${TAG} may not be pushed yet. Lookup also failed: ${inner.message}`);
      }
    } else {
      throw err;
    }
  }

  // 2. Upload/replace assets, verifying the response metadata and digest for each upload.
  const existing = new Map((release.assets ?? []).map((a) => [a.name, a]));
  const uploaded = [];
  for (const name of assetNames) {
    if (existing.has(name)) await api('DELETE', `${API}/releases/assets/${existing.get(name).id}`, { headers });
    const data = fs.readFileSync(path.join(distRoot, name));
    const expectedDigest = sha256(data);
    if (sums.has(name) && sums.get(name).digest !== expectedDigest) throw new Error(`asset ${name} changed during upload preparation`);
    const res = await api('POST', `${UPLOADS}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, {
      headers: { ...headers, 'Content-Type': contentType(name), 'Content-Length': String(data.length) },
      body: data,
    });
    if (res.name !== name) throw new Error(`upload response name mismatch: expected ${name}, got ${res.name}`);
    if (res.size !== data.length) throw new Error(`upload response size mismatch for ${name}: expected ${data.length}, got ${res.size}`);
    if (res.digest && res.digest.startsWith('sha256:') && res.digest.slice(7) !== expectedDigest) throw new Error(`upload response digest mismatch for ${name}`);
    uploaded.push({ name: res.name, size: res.size, state: res.state, digest: res.digest ?? null, expected_digest: expectedDigest, browser_download_url: res.browser_download_url });
    console.log(`Uploaded ${name} (${res.size} bytes, state=${res.state})`);
  }

  // 3. Verify the release now lists every expected asset with the right size, then publish the draft.
  let final = await api('GET', `${API}/releases/${release.id}`, { headers });
  const onRelease = new Map((final.assets ?? []).map((a) => [a.name, a]));
  for (const name of assetNames) {
    const remote = onRelease.get(name);
    const expectedSize = fs.statSync(path.join(distRoot, name)).size;
    if (!remote) throw new Error(`release verification failed: missing uploaded asset ${name}`);
    if (remote.size !== expectedSize) throw new Error(`release verification failed: size mismatch for ${name}`);
    if (remote.digest && remote.digest.startsWith('sha256:')) {
      const expectedDigest = sums.get(name)?.digest ?? sha256(fs.readFileSync(path.join(distRoot, name)));
      if (remote.digest.slice(7) !== expectedDigest) throw new Error(`release verification failed: digest mismatch for ${name}`);
    }
  }
  if (createdDraft) {
    final = await api('PATCH', `${API}/releases/${release.id}`, {
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: false, prerelease: false }),
    });
    console.log(`Published release ${TAG} (draft=false)`);
  }
  if (final.draft === true) throw new Error('release is still a draft after publish step');
  console.log(JSON.stringify({ ok: true, tag: TAG, release_url: final.html_url, release_id: final.id, uploaded, assets_on_release: (final.assets ?? []).map((a) => a.name) }, null, 2));
}

main().catch((err) => {
  console.error(`Release publish failed: ${err.message}`);
  process.exit(1);
});
