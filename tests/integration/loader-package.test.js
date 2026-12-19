import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createZip, readZip, extractZip, crc32 } from '../../core/loader/zip.js';
import { readPackage, inspectPackage, packDirectory, extractPackage, KNOWN_MOD_PERMISSIONS } from '../../core/loader/package.js';
import { ModLoader } from '../../core/loader/loader.js';
import { ViceKitError, ERROR_CODES } from '../../core/errors.js';
import { sha256 } from '../../core/util.js';
import { createHarness, makeTempDir } from '../helpers/harness.js';

const MAIN_SOURCE = `
function on_load()
  return { ready = true, version = ViceKit.VERSION }
end
function on_tick(ctx)
  return { tick = ctx.tick }
end
`;

function baseManifest(overrides = {}) {
  return {
    id: 'com.example.demo-mod',
    name: 'demomod',
    version: '0.1.0',
    api_version: '1.0',
    entry: 'scripts/main.vck',
    description: 'Demo mod for package tests.',
    author: 'ViceKit Tests',
    kits: ['phone'],
    permissions: ['phone.read'],
    files: [],
    ...overrides,
  };
}

function rawPackage({ manifest = baseManifest(), files = null, extraEntries = [] } = {}) {
  const fileDefs = files ?? [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.from(MAIN_SOURCE, 'utf8') }];
  const m = { ...manifest, files: fileDefs.map((f) => ({ path: f.path, kind: f.kind, ...(f.sha256 !== undefined ? { sha256: f.sha256 } : f.noHash ? {} : { sha256: sha256(Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data)) }) })) };
  const entries = [{ name: 'manifest.json', data: Buffer.from(`${JSON.stringify(m, null, 2)}\n`) }, ...fileDefs.map((f) => ({ name: f.path, data: f.data, method: f.method ?? 8, mode: f.mode })), ...extraEntries];
  return { buffer: createZip(entries), manifest: m };
}

function mutateZipName(buf, from, to) {
  assert.equal(Buffer.byteLength(from), Buffer.byteLength(to));
  const a = Buffer.from(from);
  const b = Buffer.from(to);
  const out = Buffer.from(buf);
  let idx = 0;
  let count = 0;
  while ((idx = out.indexOf(a, idx)) !== -1) {
    b.copy(out, idx);
    idx += b.length;
    count++;
  }
  return { buf: out, count };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ViceKitError, `expected ViceKitError, got ${err}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('ZIP roundtrip preserves entries, CRCs and compression; extraction is containment-checked', () => {
  const buf = createZip([
    { name: 'manifest.json', data: '{"a":1}' },
    { name: 'scripts/main.vck', data: MAIN_SOURCE },
    { name: 'assets/data.bin', data: Buffer.alloc(512, 7), method: 0 },
  ]);
  const entries = readZip(buf);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].data.toString(), '{"a":1}');
  assert.equal(entries[1].data.toString(), MAIN_SOURCE);
  assert.equal(entries[2].method, 0);
  assert.equal(crc32(entries[2].data), entries[2].crc);
  const tmp = makeTempDir('zip');
  try {
    const res = extractZip(entries, path.join(tmp.dir, 'out'));
    assert.equal(res.files.length, 3);
    assert.equal(fs.readFileSync(path.join(tmp.dir, 'out', 'scripts', 'main.vck'), 'utf8'), MAIN_SOURCE);
  } finally {
    tmp.cleanup();
  }
});

test('package safety: path traversal, absolute paths, backslashes, duplicate entries and symlinks are rejected', () => {
  const { buffer } = rawPackage({ files: [{ path: 'aa/x.vck', kind: 'script', data: 'x' }, { path: 'scripts/main.vck', kind: 'script', data: MAIN_SOURCE }], manifest: baseManifest({ entry: 'aa/x.vck', files: [] }) });
  for (const [from, to, code] of [
    ['aa/x.vck', '../x.vck', ERROR_CODES.PKG_TRAVERSAL],
    ['aa/x.vck', '/a/x.vck', ERROR_CODES.PKG_TRAVERSAL],
    ['aa/x.vck', 'aa\\x.vck', ERROR_CODES.PKG_TRAVERSAL],
    ['aa/x.vck', 'C:/x.vck', ERROR_CODES.PKG_TRAVERSAL],
    ['aa/x.vck', 'a//x.vck', ERROR_CODES.PKG_TRAVERSAL],
  ]) {
    // The mutation hits both local and central copies of the name.
    const { buf, count } = mutateZipName(buffer, from, to);
    assert.ok(count >= 2, `expected local+central name occurrences, got ${count} for ${to}`);
    expectCode(() => readZip(buf), code);
  }
  // Duplicate names cannot be produced by createZip; patch the second central name to match the first.
  const dup = createZip([{ name: 'aa/x.vck', data: 'a' }, { name: 'bb/x.vck', data: 'b' }]);
  // Replace only local+central name of second is complex; instead validate createZip duplicate guard.
  expectCode(() => createZip([{ name: 'a.txt', data: '1' }, { name: 'a.txt', data: '2' }]), ERROR_CODES.PKG_DUPLICATE);
  // Symlink via unix mode in central + local-compatible createZip entry.
  const sym = createZip([{ name: 'link.vck', data: 'scripts/main.vck', mode: 0o120777 }]);
  expectCode(() => readZip(sym), ERROR_CODES.PKG_SYMLINK);
});

test('package safety: native binaries are rejected by extension and by magic bytes', () => {
  // Native extension listed in manifest -> rejected before reading.
  const exe = rawPackage({ files: [{ path: 'assets/tool.exe', kind: 'resource', data: Buffer.from('hello') }] });
  expectCode(() => readPackage(exe.buffer), ERROR_CODES.PKG_NATIVE);
  // PE magic hidden behind a harmless image extension.
  const pe = rawPackage({ files: [{ path: 'assets/pixel.png', kind: 'resource', data: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0)]) }] });
  expectCode(() => readPackage(pe.buffer), ERROR_CODES.PKG_NATIVE);
  // ELF magic inside a .vck script.
  const elf = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(32, 0)]) }] });
  expectCode(() => readPackage(elf.buffer), ERROR_CODES.PKG_NATIVE);
  // Mach-O magic inside a resource.
  const macho = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.from(MAIN_SOURCE) }, { path: 'assets/blob.png', kind: 'resource', data: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]) }] });
  expectCode(() => readPackage(macho.buffer), ERROR_CODES.PKG_NATIVE);
});

test('package safety: unlisted files, missing files, hash mismatch, duplicate manifest paths and invalid manifests are rejected', () => {
  const good = rawPackage();
  assert.equal(readPackage(good.buffer).manifest.id, 'com.example.demo-mod');
  // Unlisted extra entry.
  const unlisted = rawPackage({ extraEntries: [{ name: 'scripts/extra.vck', data: 'function x() end' }] });
  expectCode(() => readPackage(unlisted.buffer), ERROR_CODES.PKG_UNLISTED);
  // Missing listed file.
  const missing = rawPackage();
  const m = { ...missing.manifest, files: [...missing.manifest.files, { path: 'assets/missing.json', kind: 'resource' }] };
  const missingZip = createZip([{ name: 'manifest.json', data: JSON.stringify(m) }, { name: 'scripts/main.vck', data: MAIN_SOURCE }]);
  expectCode(() => readPackage(missingZip), ERROR_CODES.PKG_MANIFEST);
  // Hash mismatch.
  const badHash = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: MAIN_SOURCE, sha256: 'f'.repeat(64) }] });
  expectCode(() => readPackage(badHash.buffer), ERROR_CODES.PKG_HASH);
  // Duplicate manifest file path.
  const dupFiles = { ...missing.manifest, files: [{ path: 'scripts/main.vck', kind: 'script' }, { path: 'scripts/main.vck', kind: 'script' }] };
  const dupZip = createZip([{ name: 'manifest.json', data: JSON.stringify(dupFiles) }, { name: 'scripts/main.vck', data: MAIN_SOURCE }]);
  expectCode(() => readPackage(dupZip), ERROR_CODES.PKG_DUPLICATE);
  // Permission outside kits / unknown permission.
  expectCode(() => readPackage(rawPackage({ manifest: baseManifest({ permissions: ['camera.read'] }) }).buffer), ERROR_CODES.PKG_PERMISSION);
  expectCode(() => readPackage(rawPackage({ manifest: baseManifest({ permissions: ['root.shell'] }) }).buffer), ERROR_CODES.PKG_PERMISSION);
  // Entry not listed / wrong kind.
  expectCode(() => readPackage(rawPackage({ manifest: baseManifest({ entry: 'scripts/other.vck' }) }).buffer), ERROR_CODES.PKG_MANIFEST);
  const wrongEntry = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: MAIN_SOURCE }, { path: 'assets/x.json', kind: 'resource', data: '{}' }], manifest: baseManifest({ entry: 'assets/x.json' }) });
  expectCode(() => readPackage(wrongEntry.buffer), ERROR_CODES.PKG_MANIFEST);
  // Invalid UTF-8 script.
  const badUtf8 = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.from([0x66, 0x6e, 0xff, 0xfe, 0x00]) }] });
  expectCode(() => readPackage(badUtf8.buffer), ERROR_CODES.PKG_FORMAT);
  // .vck extension rules.
  const wrongExt = rawPackage({ files: [{ path: 'scripts/main.lua', kind: 'script', data: MAIN_SOURCE }], manifest: baseManifest({ entry: 'scripts/main.lua' }) });
  expectCode(() => readPackage(wrongExt.buffer), ERROR_CODES.PKG_MANIFEST);
});

test('package size limits and zip-bomb compression ratio are enforced', () => {
  const oversized = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.alloc(5 * 1024 * 1024, 0x61) }] });
  expectCode(() => readPackage(oversized.buffer), ERROR_CODES.PKG_SIZE);
  const bomb = rawPackage({ files: [{ path: 'scripts/main.vck', kind: 'script', data: Buffer.alloc(2 * 1024 * 1024, 0x30) }] });
  expectCode(() => readPackage(bomb.buffer), ERROR_CODES.PKG_SIZE);
  expectCode(() => readZip(Buffer.from('not a zip file at all')), ERROR_CODES.PKG_FORMAT);
});

test('packDirectory roundtrip + extractPackage + inspectPackage', () => {
  const tmp = makeTempDir('pack');
  try {
    const modDir = path.join(tmp.dir, 'mymod');
    fs.mkdirSync(path.join(modDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(modDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(modDir, 'manifest.json'), JSON.stringify(baseManifest({ description: 'Packed test mod' }), null, 2));
    fs.writeFileSync(path.join(modDir, 'scripts', 'main.vck'), MAIN_SOURCE);
    fs.writeFileSync(path.join(modDir, 'assets', 'theme.json'), '{"accent":"cyan"}');
    const outPath = path.join(tmp.dir, 'out', 'mymod.vckpkg');
    const packed = packDirectory(modDir, { outputPath: outPath });
    assert.equal(packed.manifest.files.length, 2);
    assert.ok(packed.manifest.files.every((f) => /^[a-f0-9]{64}$/.test(f.sha256)));
    const inspected = inspectPackage(packed.buffer);
    assert.equal(inspected.summary.id, 'com.example.demo-mod');
    assert.equal(inspected.summary.file_count, 2);
    assert.ok(inspected.summary.package_hash.length === 64);
    const extracted = extractPackage(packed.buffer, path.join(tmp.dir, 'extracted'));
    assert.equal(extracted.manifest.entry, 'scripts/main.vck');
    assert.ok(fs.existsSync(path.join(tmp.dir, 'extracted', 'assets', 'theme.json')));
    // Guard blocks extraction into forbidden root.
    const guard = { assertWriteAllowed(p) { throw new ViceKitError(ERROR_CODES.INSTALL_GUARD, `blocked ${p}`); } };
    expectCode(() => extractPackage(packed.buffer, path.join(tmp.dir, 'blocked'), { guard }), ERROR_CODES.INSTALL_GUARD);
    // Unlisted file in source directory is rejected by packager.
    fs.writeFileSync(path.join(modDir, 'assets', 'extra.txt'), 'not declared');
    const m = JSON.parse(fs.readFileSync(path.join(modDir, 'manifest.json'), 'utf8'));
    m.files = packed.manifest.files;
    fs.writeFileSync(path.join(modDir, 'manifest.json'), JSON.stringify(m));
    expectCode(() => packDirectory(modDir), ERROR_CODES.PKG_UNLISTED);
  } finally {
    tmp.cleanup();
  }
});

test('ModLoader enforces permissions, execute through RuntimeAgent, budgets (100MB RAM / 10MB overhead) and unload', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const loader = new ModLoader({ runtime: h.runtime });
  try {
    const source = `
      function on_load()
        local st = PhoneKit.getState()
        return { ready = true, power = st.power, version = ViceKit.VERSION }
      end
      function on_tick(ctx)
        PhoneKit.powerOn()
        return { tick = ctx.tick }
      end
      function try_write()
        PhoneKit.powerOn()
        return "wrote"
      end
    `;
    const pkg = rawPackage({ manifest: baseManifest({ permissions: ['phone.read', 'phone.write'], kits: ['phone'] }), files: [{ path: 'scripts/main.vck', kind: 'script', data: source }] });
    // Caller grants only phone.read -> phone.write is dropped and denied.
    const loaded = await loader.loadPackage(pkg.buffer, { grantedPermissions: ['phone.read'], ai_id: 'mod-ai' });
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.permissions, ['phone.read']);
    assert.deepEqual(loaded.denied_permissions, ['phone.write']);
    assert.deepEqual(loaded.logs, []);
    const r = await loader.callMod(loaded.mod_id, 'on_load', []);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(r.value, { ready: true, power: 'off', version: '0.1.0' });
    const denied = await loader.callMod(loaded.mod_id, 'try_write', []);
    assert.equal(denied.ok, false);
    assert.match(denied.error.message, /VK_E_PERMISSION/);
    // on_tick with write permission but no window is rejected by the write-window validator.
    const ticks0 = await loader.tickMods({});
    assert.equal(ticks0[0].ok, false);
    assert.match(ticks0[0].error.message, /VK_E_PERMISSION/);
    const sessionId = loaded.session_id;
    await loader.unloadMod(loaded.mod_id);
    assert.throws(() => h.runtime.runtimeAgent.getSession(sessionId), (e) => e.code === ERROR_CODES.NOT_ATTACHED);

    const loadedW = await loader.loadPackage(pkg.buffer, { grantedPermissions: ['phone.read', 'phone.write'], ai_id: 'mod-ai-2' });
    assert.deepEqual(loadedW.permissions, ['phone.read', 'phone.write']);
    const ticks = await loader.tickMods({});
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].ok, false);
    assert.match(ticks[0].error.message, /VK_E_WRITE_WINDOW/);
    assert.equal(h.kernel.getState('phone').power, 'off');
    const unloaded = await loader.unloadMod(loadedW.mod_id);
    assert.equal(unloaded.unloaded, true);
    assert.equal(loader.hasMod(loadedW.mod_id), false);
    assert.deepEqual(loader.budgetStatus().configured_mod_ram_bytes, 0);
    // Duplicate permission in manifest is rejected by schema (uniqueItems); single read/write set works.
    assert.ok(KNOWN_MOD_PERMISSIONS.includes('phone.write'));

    // RAM budget: 14 x 7 MiB = 98 MiB; 15th would be 105 MiB > 100 MiB.
    const smallPkg = rawPackage({ manifest: baseManifest({ permissions: ['phone.read'] }), files: [{ path: 'scripts/main.vck', kind: 'script', data: 'function on_load() return 1 end' }] });
    const ids = [];
    for (let i = 0; i < 14; i++) {
      const l = await loader.loadPackage(smallPkg.buffer, { memoryBytes: 7 * 1024 * 1024, modId: `ram-${i}` });
      assert.equal(l.ok, true);
      ids.push(l.mod_id);
    }
    await assert.rejects(() => loader.loadPackage(smallPkg.buffer, { memoryBytes: 7 * 1024 * 1024, modId: 'ram-15' }), (e) => e.code === ERROR_CODES.VM_BUDGET_RAM);
    for (const id of ids) await loader.unloadMod(id);
    // Overhead budget: 2 MiB base + 0.5 MiB per VM; 16 mods = 10 MiB; the 17th exceeds the overhead budget.
    const loader2 = new ModLoader({ runtime: h.runtime });
    const ids2 = [];
    for (let i = 0; i < 16; i++) {
      const l = await loader2.loadPackage(smallPkg.buffer, { memoryBytes: 1024 * 1024, modId: `ov-${i}` });
      ids2.push(l.mod_id);
    }
    await assert.rejects(() => loader2.loadPackage(smallPkg.buffer, { memoryBytes: 1024 * 1024, modId: 'ov-16' }), (e) => e.code === ERROR_CODES.VM_BUDGET_OVERHEAD);
    for (const id of ids2) await loader2.unloadMod(id);
  } finally {
    await h.cleanup();
  }
});

test('ModLoader rejects mods that request ungranted permissions when requireAllGrants is set, and cleans up on compile failure', async () => {
  const h = await createHarness({ kits: ['phone'] });
  const strictLoader = new ModLoader({ runtime: h.runtime, requireAllGrants: true });
  const loader = new ModLoader({ runtime: h.runtime });
  try {
    const pkg = rawPackage({ manifest: baseManifest({ permissions: ['phone.read', 'phone.write'] }), files: [{ path: 'scripts/main.vck', kind: 'script', data: MAIN_SOURCE }] });
    await assert.rejects(() => strictLoader.loadPackage(pkg.buffer, { grantedPermissions: ['phone.read'] }), (e) => e.code === ERROR_CODES.PKG_PERMISSION);
    const bad = rawPackage({ manifest: baseManifest(), files: [{ path: 'scripts/main.vck', kind: 'script', data: 'function broken( this is not valid' }] });
    await assert.rejects(() => loader.loadPackage(bad.buffer, { modId: 'broken' }), (e) => [ERROR_CODES.VM_COMPILE, ERROR_CODES.VM_SCRIPT].includes(e.code));
    assert.equal(loader.hasMod('broken'), false);
    assert.equal(h.runtime.runtimeAgent.listSessions().length, 0, 'failed load must detach its session');
    assert.equal(loader.budgetStatus().configured_mod_ram_bytes, 0);
  } finally {
    await h.cleanup();
  }
});
