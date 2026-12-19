import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createHarness } from '../../tests/helpers/harness.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function expectCode(fn, code) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected rejection with ${code}`);
  assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
  return err;
}

async function withHarness(fn) {
  const h = await createHarness({ kits: ['texture'] });
  try {
    return await fn(h);
  } finally {
    await h.cleanup();
  }
}

async function withWrite(fn, opts = {}) {
  return withHarness((h) => h.withWrite(['texture'], (w) => fn(h, w), opts));
}

test('TextureKit unit behaviour', async (t) => {
  await t.test('load rgba8 computes bytes/handle/stats and reads state', async () => {
    await withWrite(async (h, w) => {
      const res = await h.write(w.session_id, 'texture.loadTexture', {
        textureId: 'hero',
        width: 4,
        height: 2,
        format: 'rgba8',
      });
      const v = res.value;
      assert.equal(v.id, 'hero');
      assert.equal(v.textureId, 'hero');
      assert.equal(v.width, 4);
      assert.equal(v.height, 2);
      assert.equal(v.format, 'rgba8');
      assert.equal(v.mipLevels, 1);
      assert.equal(v.bytes, 32);
      assert.equal(v.dataBytes, 32);
      assert.equal(v.checksum, null);
      assert.equal(v.handle, 'texh_1');
      assert.equal(v.refs, 0);
      assert.equal(v.status, 'loaded');
      assert.equal(v.streamProgress, 1);
      assert.equal(v.totalBytes, 32);

      const got = await h.read(w.session_id, 'texture.getTexture', { textureId: 'hero' });
      assert.equal(got.value.id, 'hero');
      assert.equal(got.value.bytes, 32);
      assert.equal(got.value.handle, 'texh_1');

      const state = await h.read(w.session_id, 'texture.getState', {});
      assert.equal(state.value.uploadDispatch, 'default');
      assert.equal(state.value.totalBytes, 32);
      assert.equal(state.value.nextHandle, 2);
      assert.equal(state.value.textures.hero.status, 'loaded');
      assert.equal(state.value.handles.texh_1, 'hero');
      assert.equal(state.value.stats.loaded, 1);
      assert.equal(state.value.stats.peakBytes, 32);

      const stats = await h.read(w.session_id, 'texture.getStats', { includeHandles: true });
      assert.deepEqual(stats.value.counts, { total: 1, loaded: 1, streaming: 0, unloaded: 0 });
      assert.equal(stats.value.stats.loaded, 1);
      assert.equal(stats.value.stats.peakBytes, 32);
      assert.equal(stats.value.totalBytes, 32);
      assert.equal(stats.value.budgetBytes, 33554432);
      assert.equal(stats.value.maxTextureBytes, 33554432);
      assert.equal(stats.value.handleCount, 1);
      assert.equal(stats.value.liveHandles, 1);
      assert.deepEqual(stats.value.handles, [{ handle: 'texh_1', textureId: 'hero', refs: 0, status: 'loaded' }]);

      const table = await h.read(w.session_id, 'texture.getHandleTable', {});
      assert.deepEqual(table.value, [{ handle: 'texh_1', textureId: 'hero', refs: 0, status: 'loaded' }]);
    });
  });

  await t.test('invalid format is rejected with TEXTURE_FORMAT and validateTexture reports invalid', async () => {
    await withWrite(async (h, w) => {
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'badfmt', width: 4, height: 4, format: 'dxt1' }),
        'VK_E_TEXTURE_FORMAT',
      );
      const v = await h.read(w.session_id, 'texture.validateTexture', { width: 4, height: 4, format: 'dxt1' });
      assert.equal(v.value.valid, false);
      assert.equal(v.value.bytes, null);
      assert.match(v.value.reason, /unsupported texture format/);
      const ok = await h.read(w.session_id, 'texture.validateTexture', { width: 4, height: 4, format: 'rgba8' });
      assert.deepEqual(ok.value, { valid: true, bytes: 64, reason: null });
      await expectCode(() => h.read(w.session_id, 'texture.validateTexture', { width: 4, height: 4 }), 'VK_E_TEXTURE_ARG');
    });
  });

  await t.test('BC formats require power-of-two dimensions and use block byte formula', async () => {
    await withWrite(async (h, w) => {
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'npot1', width: 6, height: 4, format: 'bc1' }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'npot7', width: 10, height: 8, format: 'bc7' }),
        'VK_E_TEXTURE_ARG',
      );
      const bc1 = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'b1', width: 8, height: 8, format: 'bc1' });
      assert.equal(bc1.value.bytes, 32);
      const bc7 = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'b7', width: 16, height: 8, format: 'bc7' });
      assert.equal(bc7.value.bytes, 128);
      const bc5 = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'b5', width: 4, height: 4, format: 'bc5' });
      assert.equal(bc5.value.bytes, 16);
      const stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.totalBytes, 176);
    });
  });

  await t.test('8192 boundary accepted, 8193 rejected', async () => {
    await withWrite(async (h, w) => {
      const v1 = await h.read(w.session_id, 'texture.validateTexture', { width: 8192, height: 8192, format: 'r8' });
      assert.deepEqual(v1.value, { valid: true, bytes: 67108864, reason: null });
      const v2 = await h.read(w.session_id, 'texture.validateTexture', { width: 8193, height: 8192, format: 'r8' });
      assert.equal(v2.value.valid, false);
      assert.match(v2.value.reason, /width must be an integer in 1\.\.8192/);
      const v3 = await h.read(w.session_id, 'texture.validateTexture', { width: 8192, height: 8193, format: 'r8' });
      assert.equal(v3.value.valid, false);
      const ok = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'wide', width: 8192, height: 1, format: 'r8' });
      assert.equal(ok.value.bytes, 8192);
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'too_wide', width: 8193, height: 1, format: 'r8' }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'zero', width: 0, height: 1, format: 'r8' }),
        'VK_E_TEXTURE_ARG',
      );
    });
  });

  await t.test('duplicate textureId while loaded is TEXTURE_STATE', async () => {
    await withWrite(async (h, w) => {
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 'dup', width: 4, height: 4, format: 'r8' });
      const err = await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'dup', width: 4, height: 4, format: 'rgba8' }),
        'VK_E_TEXTURE_STATE',
      );
      assert.equal(err.details.status, 'loaded');
      const stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.counts.total, 1);
      assert.equal(stats.value.totalBytes, 16);
    });
  });

  await t.test('budget limits block loads and cannot be set below totalBytes', async () => {
    await withWrite(async (h, w) => {
      const b1 = await h.write(w.session_id, 'texture.setBudget', { budgetBytes: 1024 });
      assert.equal(b1.value.budgetBytes, 1024);
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'big', width: 64, height: 64, format: 'rgba8' }),
        'VK_E_TEXTURE_LIMIT',
      );
      const small = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'small', width: 4, height: 4, format: 'rgba8' });
      assert.equal(small.value.bytes, 64);
      await expectCode(() => h.write(w.session_id, 'texture.setBudget', { budgetBytes: 32 }), 'VK_E_TEXTURE_LIMIT');
      await expectCode(() => h.write(w.session_id, 'texture.setBudget', { budgetBytes: 0 }), 'VK_E_TEXTURE_ARG');
      await expectCode(() => h.write(w.session_id, 'texture.setBudget', { budgetBytes: 1.5 }), 'VK_E_TEXTURE_ARG');
      await expectCode(() => h.write(w.session_id, 'texture.setBudget', { budgetBytes: 268435457 }), 'VK_E_TEXTURE_ARG');
      await h.write(w.session_id, 'texture.setBudget', { budgetBytes: 1024 });
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'over_remaining', width: 32, height: 16, format: 'rgba8' }),
        'VK_E_TEXTURE_LIMIT',
      );
      const max = await h.write(w.session_id, 'texture.setBudget', { budgetBytes: 268435456 });
      assert.equal(max.value.budgetBytes, 268435456);
      const raised = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'too_big_now', width: 64, height: 64, format: 'rgba8' });
      assert.equal(raised.value.bytes, 16384);
      await expectCode(() => h.write(w.session_id, 'texture.setBudget', { budgetBytes: 63 }), 'VK_E_TEXTURE_LIMIT');
    });
  });

  await t.test('dataBase64 validation, size mismatch and checksum', async () => {
    await withWrite(async (h, w) => {
      const buf16 = Buffer.alloc(16, 0x41);
      const ok = await h.write(w.session_id, 'texture.loadTexture', {
        textureId: 'exact',
        width: 2,
        height: 2,
        format: 'rgba8',
        dataBase64: buf16.toString('base64'),
      });
      assert.equal(ok.value.bytes, 16);
      assert.equal(ok.value.dataBytes, 16);
      assert.equal(ok.value.checksum, sha256(buf16));
      await expectCode(
        () =>
          h.write(w.session_id, 'texture.loadTexture', {
            textureId: 'over',
            width: 2,
            height: 2,
            format: 'rgba8',
            dataBase64: Buffer.alloc(17, 0x41).toString('base64'),
          }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () =>
          h.write(w.session_id, 'texture.loadTexture', {
            textureId: 'badb64',
            width: 2,
            height: 2,
            format: 'rgba8',
            dataBase64: 'not base64!!',
          }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () =>
          h.write(w.session_id, 'texture.loadTexture', {
            textureId: 'badb64len',
            width: 2,
            height: 2,
            format: 'rgba8',
            dataBase64: 'AAA',
          }),
        'VK_E_TEXTURE_ARG',
      );
    });
  });

  await t.test('replaceTexture updates bytes/checksum, keeps handle stable and validates state', async () => {
    await withWrite(async (h, w) => {
      const first = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'hero', width: 4, height: 4, format: 'rgba8' });
      assert.equal(first.value.handle, 'texh_1');
      assert.equal(first.value.bytes, 64);
      const buf = Buffer.alloc(192, 0x33);
      const rep = await h.write(w.session_id, 'texture.replaceTexture', {
        textureId: 'hero',
        width: 8,
        height: 8,
        format: 'rgb8',
        mipLevels: 4,
        dataBase64: buf.toString('base64'),
      });
      assert.equal(rep.value.handle, 'texh_1');
      assert.equal(rep.value.bytes, 192);
      assert.equal(rep.value.dataBytes, 192);
      assert.equal(rep.value.checksum, sha256(buf));
      assert.equal(rep.value.width, 8);
      assert.equal(rep.value.height, 8);
      assert.equal(rep.value.format, 'rgb8');
      assert.equal(rep.value.mipLevels, 4);
      assert.equal(rep.value.status, 'loaded');
      assert.equal(rep.value.totalBytes, 192);

      const stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.totalBytes, 192);
      assert.equal(stats.value.stats.replaced, 1);
      assert.equal(stats.value.stats.loaded, 1);

      await expectCode(
        () => h.write(w.session_id, 'texture.replaceTexture', { textureId: 'hero', format: 'dxt1' }),
        'VK_E_TEXTURE_FORMAT',
      );
      await expectCode(
        () => h.write(w.session_id, 'texture.replaceTexture', { textureId: 'missing', width: 4 }),
        'VK_E_TEXTURE_NOT_FOUND',
      );
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 'tmp', width: 4, height: 4, format: 'r8' });
      await h.write(w.session_id, 'texture.unloadTexture', { textureId: 'tmp' });
      await expectCode(
        () => h.write(w.session_id, 'texture.replaceTexture', { textureId: 'tmp', width: 8 }),
        'VK_E_TEXTURE_STATE',
      );
    });
  });

  await t.test('streamTexture progress transitions and streamChunk hook scaling', async () => {
    await withWrite(async (h, w) => {
      const loaded = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'anim', width: 8, height: 8, format: 'rgba8' });
      assert.equal(loaded.value.bytes, 256);
      const s1 = await h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 0.25 });
      assert.deepEqual(s1.value, { textureId: 'anim', status: 'streaming', streamProgress: 0.25, handle: 'texh_1' });
      let stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.stats.streaming, 1);
      assert.equal(stats.value.counts.streaming, 1);
      const s2 = await h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 1 });
      assert.equal(s2.value.status, 'loaded');
      assert.equal(s2.value.streamProgress, 1);
      stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.counts.loaded, 1);
      await expectCode(() => h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 1.2 }), 'VK_E_TEXTURE_ARG');
      await expectCode(() => h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: -0.1 }), 'VK_E_TEXTURE_ARG');
      await expectCode(() => h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 'x' }), 'VK_E_TEXTURE_ARG');
      await expectCode(() => h.write(w.session_id, 'texture.streamTexture', { textureId: 'nope', progress: 0.5 }), 'VK_E_TEXTURE_NOT_FOUND');

      const hook = h.runtime.hotpatchManager.hooks['texture.streamChunk'];
      assert.ok(hook);
      assert.equal(hook.type, 'function_hook');
      assert.equal(hook.target, 'texture.streamTexture');
      h.kernel.createHandlerOverride('texture.streamTexture', async (ctx, args) => hook.handler(ctx, args, { scale: 0.5 }, {}), { patchId: 'unit-hook' });
      const hooked = await h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 0.9 });
      assert.equal(hooked.value.streamProgress, 0.45);
      assert.equal(hooked.value.status, 'streaming');
      assert.equal(hooked.value.hook, 'texture.streamChunk');
      assert.equal(hooked.value.originalProgress, 0.9);
      assert.equal(hooked.value.handle, 'texh_1');
      h.kernel.removeHandlerOverride('texture.streamTexture', { patchId: 'unit-hook' });
      const plain = await h.write(w.session_id, 'texture.streamTexture', { textureId: 'anim', progress: 0.8 });
      assert.equal(plain.value.streamProgress, 0.8);
      assert.equal(plain.value.hook, undefined);
    });
  });

  await t.test('unload respects refs, force frees handle and reloads with new handle', async () => {
    await withWrite(async (h, w) => {
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 'tex', width: 4, height: 4, format: 'rgba8' });
      const ref = await h.write(w.session_id, 'texture.addRef', { textureId: 'tex' });
      assert.equal(ref.value.refs, 1);
      const blocked = await expectCode(() => h.write(w.session_id, 'texture.unloadTexture', { textureId: 'tex' }), 'VK_E_TEXTURE_STATE');
      assert.equal(blocked.details.refs, 1);

      const forced = await h.write(w.session_id, 'texture.unloadTexture', { textureId: 'tex', force: true });
      assert.equal(forced.value.freedBytes, 64);
      assert.equal(forced.value.totalBytes, 0);
      const got = await h.read(w.session_id, 'texture.getTexture', { textureId: 'tex' });
      assert.equal(got.value.status, 'unloaded');
      assert.equal(got.value.handle, null);
      assert.equal(got.value.streamProgress, 0);
      assert.equal(got.value.refs, 0);
      const state = await h.read(w.session_id, 'texture.getState', {});
      assert.deepEqual(state.value.handles, {});
      const table = await h.read(w.session_id, 'texture.getHandleTable', {});
      assert.deepEqual(table.value, []);

      await expectCode(() => h.write(w.session_id, 'texture.unloadTexture', { textureId: 'tex' }), 'VK_E_TEXTURE_STATE');
      await expectCode(() => h.write(w.session_id, 'texture.addRef', { textureId: 'tex' }), 'VK_E_TEXTURE_STATE');
      await expectCode(() => h.write(w.session_id, 'texture.releaseRef', { textureId: 'tex' }), 'VK_E_TEXTURE_STATE');

      const reloaded = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'tex', width: 4, height: 4, format: 'r8' });
      assert.equal(reloaded.value.handle, 'texh_2');
      assert.equal(reloaded.value.bytes, 16);
      assert.equal(reloaded.value.status, 'loaded');
    });
  });

  await t.test('addRef/releaseRef accounting and error paths', async () => {
    await withWrite(async (h, w) => {
      await expectCode(() => h.write(w.session_id, 'texture.addRef', { textureId: 'ghost' }), 'VK_E_TEXTURE_NOT_FOUND');
      await expectCode(() => h.write(w.session_id, 'texture.releaseRef', { textureId: 'ghost' }), 'VK_E_TEXTURE_NOT_FOUND');
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 't', width: 4, height: 4, format: 'r8' });
      await expectCode(() => h.write(w.session_id, 'texture.releaseRef', { textureId: 't' }), 'VK_E_TEXTURE_STATE');
      const r1 = await h.write(w.session_id, 'texture.addRef', { textureId: 't' });
      assert.deepEqual(r1.value, { textureId: 't', refs: 1, handle: 'texh_1' });
      const r2 = await h.write(w.session_id, 'texture.addRef', { textureId: 't' });
      assert.equal(r2.value.refs, 2);
      const table = await h.read(w.session_id, 'texture.getHandleTable', {});
      assert.equal(table.value[0].refs, 2);
      const r3 = await h.write(w.session_id, 'texture.releaseRef', { textureId: 't' });
      assert.equal(r3.value.refs, 1);
      const r4 = await h.write(w.session_id, 'texture.releaseRef', { textureId: 't' });
      assert.equal(r4.value.refs, 0);
      await expectCode(() => h.write(w.session_id, 'texture.releaseRef', { textureId: 't' }), 'VK_E_TEXTURE_STATE');
      await h.write(w.session_id, 'texture.unloadTexture', { textureId: 't' });
      await expectCode(() => h.write(w.session_id, 'texture.releaseRef', { textureId: 't' }), 'VK_E_TEXTURE_STATE');
      await expectCode(() => h.write(w.session_id, 'texture.addRef', { textureId: 't' }), 'VK_E_TEXTURE_STATE');
    });
  });

  await t.test('collectGarbage removes unloaded records only', async () => {
    await withWrite(async (h, w) => {
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 'a', width: 4, height: 4, format: 'r8' });
      await h.write(w.session_id, 'texture.loadTexture', { textureId: 'b', width: 4, height: 4, format: 'r8' });
      await h.write(w.session_id, 'texture.unloadTexture', { textureId: 'a' });
      const gc = await h.write(w.session_id, 'texture.collectGarbage', {});
      assert.equal(gc.value.removed, 1);
      assert.equal(gc.value.freedRecords, 1);
      assert.deepEqual(gc.value.removedIds, ['a']);
      await expectCode(() => h.read(w.session_id, 'texture.getTexture', { textureId: 'a' }), 'VK_E_TEXTURE_NOT_FOUND');
      const b = await h.read(w.session_id, 'texture.getTexture', { textureId: 'b' });
      assert.equal(b.value.status, 'loaded');
      const gone = await h.write(w.session_id, 'texture.collectGarbage', {});
      assert.equal(gone.value.removed, 0);
      assert.equal(gone.value.freedRecords, 0);
      const stats = await h.read(w.session_id, 'texture.getStats', {});
      assert.equal(stats.value.counts.total, 1);
      assert.equal(stats.value.counts.unloaded, 0);
    });
  });

  await t.test('hotpatch surfaces: maxTextureBytes config, memory region, vtable', async () => {
    await withWrite(async (h, w) => {
      h.kernel.setConfigOverride('texture', 'maxTextureBytes', 1048576, { patchId: 'unit-config' });
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'big', width: 1024, height: 1024, format: 'rgba8' }),
        'VK_E_TEXTURE_LIMIT',
      );
      h.kernel.clearConfigOverride('texture', 'maxTextureBytes');
      const ok = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'big', width: 1024, height: 1024, format: 'rgba8' });
      assert.equal(ok.value.bytes, 4194304);
      assert.equal(ok.value.handle, 'texh_1');

      const initial = await h.read(w.session_id, 'texture.getRuntimeMemory', {});
      assert.deepEqual(initial.value, {
        streamChunkBytes: 1048576,
        maxStreams: 2,
        maxTextureBytes: 33554432,
        hex: '00001000020000000000000200000000',
      });
      h.kernel.writeMemory('texture.stream.config', 0, Buffer.from('00000800', 'hex'), { patchId: 'unit-mem' });
      const patched = await h.read(w.session_id, 'texture.getRuntimeMemory', {});
      assert.equal(patched.value.streamChunkBytes, 524288);
      h.kernel.writeMemory('texture.stream.config', 0, Buffer.from('00001000', 'hex'), { patchId: 'unit-mem' });
      const restored = await h.read(w.session_id, 'texture.getRuntimeMemory', {});
      assert.equal(restored.value.streamChunkBytes, 1048576);

      assert.equal((await h.read(w.session_id, 'texture.getState', {})).value.uploadDispatch, 'default');
      h.kernel.setVtable('texture.upload.dispatch', 0x7ff600501100, { patchId: 'unit-vt' });
      assert.equal((await h.read(w.session_id, 'texture.getState', {})).value.uploadDispatch, 'alternate');
      h.kernel.setVtable('texture.upload.dispatch', 0x7ff600501000, { patchId: 'unit-vt' });
      assert.equal((await h.read(w.session_id, 'texture.getState', {})).value.uploadDispatch, 'default');
    });
  });

  await t.test('permission and missing write-window denial', async () => {
    await withHarness(async (h) => {
      const ro = h.session({ permissions: ['texture.read'] });
      const state = await h.read(ro.session_id, 'texture.getState', {});
      assert.equal(state.value.uploadDispatch, 'default');
      await expectCode(
        () => h.write(ro.session_id, 'texture.loadTexture', { textureId: 'denied', width: 4, height: 4, format: 'rgba8' }),
        'VK_E_PERMISSION',
      );
      const rw = h.session({ permissions: ['texture.read', 'texture.write'] });
      await expectCode(
        () => h.write(rw.session_id, 'texture.loadTexture', { textureId: 'no_window', width: 4, height: 4, format: 'rgba8' }),
        'VK_E_WRITE_WINDOW',
      );
      const writeOnly = h.session({ permissions: ['texture.write'] });
      await expectCode(() => h.read(writeOnly.session_id, 'texture.getState', {}), 'VK_E_PERMISSION');
    });
  });

  await t.test('mipLevels validation does not change base-level bytes', async () => {
    await withWrite(async (h, w) => {
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'm0', width: 4, height: 4, format: 'r8', mipLevels: 0 }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'm17', width: 4, height: 4, format: 'r8', mipLevels: 17 }),
        'VK_E_TEXTURE_ARG',
      );
      await expectCode(
        () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'm15', width: 4, height: 4, format: 'r8', mipLevels: 1.5 }),
        'VK_E_TEXTURE_ARG',
      );
      const ok = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'm16', width: 4, height: 4, format: 'r8', mipLevels: 16 });
      assert.equal(ok.value.mipLevels, 16);
      assert.equal(ok.value.bytes, 16);
    });
  });

  await t.test('max texture records limit is 64 and GC frees slots', async () => {
    await withWrite(
      async (h, w) => {
        for (let i = 0; i < 64; i += 1) {
          const res = await h.write(w.session_id, 'texture.loadTexture', { textureId: `m${i}`, width: 1, height: 1, format: 'r8' });
          assert.equal(res.value.handle, `texh_${i + 1}`);
        }
        await expectCode(
          () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'm64', width: 1, height: 1, format: 'r8' }),
          'VK_E_TEXTURE_LIMIT',
        );
        await h.write(w.session_id, 'texture.unloadTexture', { textureId: 'm0' });
        await expectCode(
          () => h.write(w.session_id, 'texture.loadTexture', { textureId: 'm64', width: 1, height: 1, format: 'r8' }),
          'VK_E_TEXTURE_LIMIT',
        );
        await h.write(w.session_id, 'texture.collectGarbage', {});
        const ok = await h.write(w.session_id, 'texture.loadTexture', { textureId: 'm64', width: 1, height: 1, format: 'r8' });
        assert.equal(ok.value.handle, 'texh_65');
        const stats = await h.read(w.session_id, 'texture.getStats', {});
        assert.equal(stats.value.counts.total, 64);
        assert.equal(stats.value.handleCount, 64);
      },
      { ttl_ms: 30000, window_ttl_ms: 30000 },
    );
  });
});
