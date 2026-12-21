import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runDocsCheck } from '../../tools/docs/check.js';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';
import { loadKitModules, KIT_NAMES } from '../../core/runtime/game-runtime.js';

test('documentation consistency and hygiene: required docs, all public APIs, matrix/coverage sync, no secrets/local paths', async () => {
  const res = await runDocsCheck();
  assert.deepEqual(res.errors, [], `docs check errors:\n${res.errors.slice(0, 30).join('\n')}`);
  assert.equal(res.valid, true);
  assert.ok(res.apiMethods >= 120, `expected >=120 public kit methods, got ${res.apiMethods}`);
  assert.ok(res.matrix.total >= 650);
  assert.ok(res.matrix.uncovered > 0);
});

test('CharacterKit, Vodaka and Larp-City spellings are consistent in code and docs', async () => {
  const modules = await loadKitModules(KIT_NAMES);
  const names = modules.map((m) => m.meta?.name).sort();
  assert.deepEqual(names, ['camera', 'character', 'game', 'map', 'npc', 'phone', 'texture', 'vehicle']);
  assert.ok(!names.includes('charactor'));
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  for (const rel of ['docs/docs.md', 'docs/function.md', 'README.md', 'docs/multi-ai-orchestration.md', 'docs/hotpatch.md']) {
    const text = read(rel);
    assert.ok(text.includes('Vodaka'), `${rel} must use Vodaka spelling`);
    assert.ok(text.includes('Larp-City'), `${rel} must use Larp-City spelling`);
  }
  assert.ok(read('kits/character/index.js').includes("name: 'character'"));
  assert.ok(read('sdk/luau/characterkit.luau').includes('CharacterKit'));
  assert.ok(read('sdk/luau/npckit.luau').includes('NPCKit'));
});

test('no proxy endpoint or tokens are stored in runtime, SDK, schemas, protocols, examples or mods', () => {
  const dirs = ['core', 'kits', 'sdk', 'protocols', 'examples', 'mods', 'agents', 'docs', 'tools'];
  const skip = new Set([path.join(REPO_ROOT, 'tools', 'docs', 'check.js')]);
  const forbidden = [new RegExp('127\\.0\\.0\\.1' + ':7897'), new RegExp('ghp' + '_[A-Za-z0-9]{20,}'), new RegExp('github' + '_pat_'), new RegExp('-----BEGIN [A-Z ]*' + 'PRIVATE KEY-----')];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (['build', 'bin', 'native', 'node_modules', '.git'].includes(ent.name) && d.endsWith(`${path.sep}n`)) continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'build' || ent.name === 'bin' || ent.name === 'native' || ent.name === 'node_modules') continue;
        walk(full);
      } else if (skip.has(full)) continue;
      else if (/\.(js|json|luau|vck|md|proto|ps1|ya?ml|txt)$/i.test(ent.name)) {
        const text = fs.readFileSync(full, 'utf8');
        for (const re of forbidden) assert.ok(!re.test(text), `forbidden pattern ${re.source.slice(0, 20)} in ${path.relative(REPO_ROOT, full)}`);
      }
    }
  };
  for (const d of dirs) walk(path.join(REPO_ROOT, d));
});

test('release notes and coverage report explicitly list uncovered items and residual risks', () => {
  const notes = fs.readFileSync(path.join(REPO_ROOT, 'RELEASE_NOTES.md'), 'utf8');
  assert.match(notes, /v0\.1\.1/);
  assert.match(notes, /uncovered/i);
  assert.match(notes, /residual risk/i);
  assert.match(notes, /SHA256SUMS/);
  assert.match(notes, /Larp-City/);
  assert.match(notes, /Vodaka/);
  assert.match(notes, /not 100% coverage/i);
  assert.ok(!/(achieved|claims?|is)\s+100%\s*coverage/i.test(notes));
  const cov = fs.readFileSync(path.join(REPO_ROOT, 'coverage-report.md'), 'utf8');
  assert.match(cov, /Uncovered Items/);
  assert.match(cov, /Residual Risks/);
  assert.ok(!cov.includes('100% covered'));
});

test('runtime and SDK contain no process-spawning or filesystem access from mod scripts', () => {
  const native = fs.readFileSync(path.join(REPO_ROOT, 'core/vm/native/vicekit_luau_host.cpp'), 'utf8');
  for (const banned of ['system(', 'ShellExecute', 'popen(', 'CreateProcess', 'WinExec', 'fopen(', 'std::ifstream', 'std::ofstream']) {
    assert.ok(!native.includes(banned), `native Luau host must not reference ${banned}`);
  }
  assert.ok(native.includes('removeGlobal(L, "os")') || native.includes('"os", "io", "debug"'));
  const sdk = fs.readFileSync(path.join(REPO_ROOT, 'sdk/luau/vicekit.luau'), 'utf8');
  for (const banned of ['io.open', 'os.execute', 'os.remove', 'loadstring(', 'require(']) {
    assert.ok(!sdk.includes(banned), `SDK must not expose ${banned}`);
  }
  const pkg = fs.readFileSync(path.join(REPO_ROOT, 'core/loader/package.js'), 'utf8');
  for (const ext of ['.exe', '.dll', '.so', '.dylib', '.asi']) assert.ok(pkg.includes(ext), `native extension blocker missing ${ext}`);
});
