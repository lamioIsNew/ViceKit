import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTempDir } from '../helpers/harness.js';
import { readPackage } from '../../core/loader/package.js';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';

const CLI = path.join(REPO_ROOT, 'tools', 'vicekit-cli', 'bin', 'vicekit.js');
function runCli(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true, ...opts });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('CLI: pack -> inspect -> verify-package -> run example mod in sandbox (read-only), artifacts stay bounded', () => {
  const tmp = makeTempDir('cli');
  try {
    const out = path.join(tmp.dir, 'out', 'example-mod.vckpkg');
    const pack = runCli(['pack', 'mods/example-mod', '-o', out]);
    assert.equal(pack.status, 0, pack.stderr);
    const packedJson = JSON.parse(pack.stdout);
    assert.equal(packedJson.ok, true);
    assert.equal(packedJson.manifest.id, 'com.vicekit.example-mod');
    assert.equal(packedJson.files.length, 2);
    assert.ok(fs.existsSync(out));
    const pkg = readPackage(fs.readFileSync(out));
    assert.equal(pkg.manifest.permissions.length, 1);
    assert.equal(pkg.manifest.permissions[0], 'phone.read');

    const inspect = runCli(['inspect', out]);
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.equal(JSON.parse(inspect.stdout).summary.id, 'com.vicekit.example-mod');

    const verify = runCli(['verify-package', out]);
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(JSON.parse(verify.stdout).valid, true);

    const run = runCli(['run', out, '--ticks', '2']);
    assert.equal(run.status, 0, run.stderr);
    const runJson = JSON.parse(run.stdout);
    assert.equal(runJson.ok, true);
    assert.equal(runJson.mode, 'harness');
    assert.equal(runJson.loaded.permissions.includes('phone.read'), true);
    assert.equal(runJson.on_load.value.power, 'off');
    assert.equal(runJson.on_load.value.appCount >= 8, true);
    assert.equal(runJson.ticks.length, 2);
    assert.equal(runJson.ticks[0].ok, true);
    assert.ok(runJson.disk.usedBytes <= runJson.disk.budget.totalBytes);

    // Denied permission path: --grant without phone.read => load succeeds but calls fail VK_E_PERMISSION.
    const runDenied = runCli(['run', out, '--grant', 'camera.read']);
    assert.equal(runDenied.status, 1);
    const deniedJson = JSON.parse(runDenied.stdout);
    assert.equal(deniedJson.ok, false);
    assert.equal(deniedJson.loaded.denied_permissions.includes('phone.read'), true);
    assert.match(deniedJson.on_load.error.message, /VK_E_PERMISSION/);
  } finally {
    tmp.cleanup();
  }
});

test('CLI: pack rejects mods with native files or unlisted extras without leaving a package', () => {
  const tmp = makeTempDir('cli-bad');
  try {
    const modDir = path.join(tmp.dir, 'badmod');
    fs.mkdirSync(path.join(modDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'manifest.json'), JSON.stringify({ id: 'com.example.bad-mod', name: 'badmod', version: '0.1.0', api_version: '1.0', entry: 'scripts/main.vck', description: 'Bad mod', author: 'test', kits: ['phone'], permissions: ['phone.read'] }));
    fs.writeFileSync(path.join(modDir, 'scripts', 'main.vck'), 'function on_load() return 1 end');
    fs.writeFileSync(path.join(modDir, 'tool.exe'), 'MZ fake native');
    const out = path.join(tmp.dir, 'bad.vckpkg');
    const r = runCli(['pack', modDir, '-o', out]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /VK_E_PKG_NATIVE/);
    assert.equal(fs.existsSync(out), false);
  } finally {
    tmp.cleanup();
  }
});

test('CLI: matrix validate, docs check and disk status commands run against the repository', () => {
  const mv = runCli(['matrix', 'validate']);
  assert.equal(mv.status, 0, mv.stdout + mv.stderr);
  assert.match(mv.stdout, /usage-matrix validation: PASS/);
  const dc = runCli(['docs', 'check']);
  assert.equal(dc.status, 0, dc.stdout + dc.stderr);
  assert.match(dc.stdout, /docs consistency & security check: PASS/);
  const tmp = makeTempDir('cli-disk');
  try {
    const ds = runCli(['disk', 'status', '--dir', path.join(tmp.dir, 'data')]);
    assert.equal(ds.status, 0, ds.stderr);
    const status = JSON.parse(ds.stdout);
    assert.equal(status.usedBytes, 0);
    assert.equal(status.budget.totalBytes, 8 * 1024 * 1024);
  } finally {
    tmp.cleanup();
  }
});
