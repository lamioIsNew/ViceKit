import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../tests/helpers/harness.js';
import { meta } from '../../kits/camera/index.js';

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

async function withCamera(fn) {
  const h = await createHarness({ kits: ['camera'] });
  try {
    return await fn(h);
  } finally {
    await h.cleanup();
  }
}

test('CameraKit', async (t) => {
  await t.test('initial state, camera list, transition and runtime memory', async () => {
    await withCamera(async (h) => {
      const s = h.session({ permissions: ['camera.read'] });
      const st = await h.read(s.session_id, 'camera.getState');
      const state = st.value;
      assert.equal(state.activeCameraId, 'free');
      assert.equal(state.mode, 'free');
      assert.equal(state.fov, 60);
      assert.deepEqual(state.position, { x: 0, y: 1.7, z: 0 });
      assert.deepEqual(state.rotation, { pitch: 0, yaw: 0, roll: 0 });
      assert.deepEqual(state.follow, { active: false, targetId: null, offset: { x: 0, y: 1.5, z: -3 }, damping: 0.2 });
      assert.deepEqual(state.shake, { trauma: 0, decay: 1.5 });
      assert.deepEqual(state.dof, { enabled: false, focusDistance: 10, aperture: 2.8 });
      assert.deepEqual(state.transition, { active: false, from: null, to: null, durationMs: 0, elapsedMs: 0, progress: 0 });
      assert.deepEqual(state.constraints, { minFov: 20, maxFov: 120, minPitch: -80, maxPitch: 80 });
      assert.deepEqual(state.output, { resolution: '1920x1080', aspect: '16:9', postFx: true, letterbox: false });
      assert.deepEqual(state.input, { lookSensitivity: 1.0 });
      assert.deepEqual(state.stats, { positionUpdates: 0, fovUpdates: 0, transitions: 0 });
      assert.equal(state.dispatch, 'default');
      assert.equal(Object.keys(state.cameras).length, 6);
      assert.equal(state.cameras.firstPerson.name, 'First Person');
      assert.equal(state.cameras.photo.available, true);

      const list = await h.read(s.session_id, 'camera.listCameras');
      assert.equal(list.value.cameras.length, 6);
      assert.deepEqual(list.value.cameras.map((c) => c.id), ['free', 'follow', 'cinematic', 'firstPerson', 'photo', 'scripted']);
      assert.equal(list.value.activeCameraId, 'free');

      const tr = await h.read(s.session_id, 'camera.getTransition');
      assert.equal(tr.value.active, false);
      assert.equal(tr.value.transition.active, false);
      assert.equal(tr.value.mode, 'free');

      const mem = await h.read(s.session_id, 'camera.getRuntimeMemory');
      assert.deepEqual(mem.value, { maxFov: 120, minFov: 20, defaultFov: 60, hex: '78000000140000003c00000000000000' });
      assert.equal(h.kernel.getVersion('camera'), 1);
    });
  });

  await t.test('setFov boundaries 20/120 accepted and 19/121 rejected', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        const low = await h.write(session_id, 'camera.setFov', { fov: 20 });
        assert.equal(low.value.fov, 20);
        assert.equal(low.value.fovUpdates, 1);
        const high = await h.write(session_id, 'camera.setFov', { fov: 120 });
        assert.equal(high.value.fov, 120);
        assert.equal(high.value.fovUpdates, 2);
        const vBefore = h.kernel.getVersion('camera');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: 19 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: 121 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: Number.NaN }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: '60' }), 'VK_E_CAMERA_ARG');
        assert.equal(h.kernel.getVersion('camera'), vBefore);
        const state = h.kernel.getState('camera');
        assert.equal(state.fov, 120);
        assert.equal(state.stats.fovUpdates, 2);
      });
    });
  });

  await t.test('setMode, position, movePosition and rotation clamping/normalization', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        await h.write(session_id, 'camera.setMode', { mode: 'cinematic' });
        assert.equal(h.kernel.getState('camera').mode, 'cinematic');
        await expectCode(h.write(session_id, 'camera.setMode', { mode: 'orbital' }), 'VK_E_CAMERA_ARG');

        const pos = await h.write(session_id, 'camera.setPosition', { x: 10, y: 2, z: -4 });
        assert.deepEqual(pos.value.position, { x: 10, y: 2, z: -4 });
        const moved = await h.write(session_id, 'camera.movePosition', { dx: 1.5, dy: -0.5, dz: 2 });
        assert.deepEqual(moved.value.position, { x: 11.5, y: 1.5, z: -2 });
        assert.equal(moved.value.positionUpdates, 1);
        await expectCode(h.write(session_id, 'camera.setPosition', { x: 1, y: '2', z: 3 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.movePosition', { dx: 1, dy: 2 }), 'VK_E_CAMERA_ARG');

        const rot = await h.write(session_id, 'camera.setRotation', { pitch: 100, yaw: 190, roll: 200 });
        assert.deepEqual(rot.value.rotation, { pitch: 80, yaw: -170, roll: 180 });
        const rot2 = await h.write(session_id, 'camera.setRotation', { yaw: -180 });
        assert.equal(rot2.value.rotation.yaw, 180);
        const rot3 = await h.write(session_id, 'camera.setRotation', { pitch: -999, roll: -999 });
        assert.equal(rot3.value.rotation.pitch, -80);
        assert.equal(rot3.value.rotation.roll, -180);
        await expectCode(h.write(session_id, 'camera.setRotation', { pitch: Number.POSITIVE_INFINITY }), 'VK_E_CAMERA_ARG');
        assert.equal(h.kernel.getState('camera').stats.positionUpdates, 1);
      });
    });
  });

  await t.test('transition start/advance/complete/cancel and double-start CAMERA_STATE', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        await expectCode(h.write(session_id, 'camera.cancelTransition', {}), 'VK_E_CAMERA_STATE');
        await expectCode(h.write(session_id, 'camera.startTransition', { to: 'nowhere', durationMs: 100 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.startTransition', { to: 'photo', durationMs: 60001 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.startTransition', { to: 'photo', durationMs: -1 }), 'VK_E_CAMERA_ARG');

        const started = await h.write(session_id, 'camera.startTransition', { to: 'photo', durationMs: 1000 });
        assert.equal(started.value.transition.active, true);
        assert.equal(started.value.transition.from, 'free');
        assert.equal(started.value.transition.to, 'photo');
        await expectCode(h.write(session_id, 'camera.startTransition', { to: 'cinematic', durationMs: 100 }), 'VK_E_CAMERA_STATE');

        const a1 = await h.write(session_id, 'camera.advance', { dtMs: 400 });
        assert.equal(a1.value.complete, false);
        assert.equal(a1.value.transition.progress, 0.4);
        assert.equal(a1.value.mode, 'free');
        const a2 = await h.write(session_id, 'camera.advance', { dtMs: 600 });
        assert.equal(a2.value.complete, true);
        assert.equal(a2.value.transition.progress, 1);
        assert.equal(a2.value.transition.active, false);
        assert.equal(a2.value.mode, 'photo');
        assert.equal(h.kernel.getState('camera').activeCameraId, 'photo');
        assert.equal(h.kernel.getState('camera').stats.transitions, 1);
        await expectCode(h.write(session_id, 'camera.cancelTransition', {}), 'VK_E_CAMERA_STATE');

        await h.write(session_id, 'camera.startTransition', { to: 'cinematic', durationMs: 0 });
        const zero = await h.write(session_id, 'camera.advance', { dtMs: 0 });
        assert.equal(zero.value.complete, true);
        assert.equal(zero.value.transition.progress, 1);
        assert.equal(zero.value.mode, 'cinematic');
        assert.equal(h.kernel.getState('camera').stats.transitions, 2);

        await h.write(session_id, 'camera.startTransition', { to: 'scripted', durationMs: 500 });
        const cancelled = await h.write(session_id, 'camera.cancelTransition', {});
        assert.equal(cancelled.value.active, false);
        assert.equal(cancelled.value.transition.active, false);
        assert.equal(h.kernel.getState('camera').mode, 'cinematic');
        const tr = await h.read(session_id, 'camera.getTransition');
        assert.equal(tr.value.active, false);
        await expectCode(h.write(session_id, 'camera.advance', { dtMs: 60001 }), 'VK_E_CAMERA_ARG');
      });
    });
  });

  await t.test('followTarget and clearFollow', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        const res = await h.write(session_id, 'camera.followTarget', {
          targetId: 'npc_marina_01',
          offset: { x: 1, y: 2, z: -5 },
          damping: 0.5,
        });
        assert.equal(res.value.follow.active, true);
        assert.equal(res.value.follow.targetId, 'npc_marina_01');
        assert.deepEqual(res.value.follow.offset, { x: 1, y: 2, z: -5 });
        assert.equal(res.value.follow.damping, 0.5);
        assert.equal(res.value.mode, 'follow');
        assert.equal(res.value.activeCameraId, 'follow');
        assert.equal(h.kernel.getState('camera').activeCameraId, 'follow');

        await expectCode(h.write(session_id, 'camera.followTarget', { targetId: '' }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.followTarget', { targetId: 'x'.repeat(65) }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.followTarget', { targetId: 'npc_1', damping: 1.2 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.followTarget', { targetId: 'npc_1', offset: { x: 'bad' } }), 'VK_E_CAMERA_ARG');

        const cleared = await h.write(session_id, 'camera.clearFollow', {});
        assert.equal(cleared.value.follow.active, false);
        assert.equal(cleared.value.follow.targetId, null);
        assert.equal(cleared.value.mode, 'free');
        assert.equal(cleared.value.activeCameraId, 'free');
      });
    });
  });

  await t.test('DOF, shake, output, input validation and reset', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        const dof = await h.write(session_id, 'camera.setDof', { enabled: true, focusDistance: 0.1, aperture: 22 });
        assert.deepEqual(dof.value.dof, { enabled: true, focusDistance: 0.1, aperture: 22 });
        await expectCode(h.write(session_id, 'camera.setDof', { enabled: 'yes' }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setDof', { enabled: true, focusDistance: 0.09 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setDof', { enabled: true, aperture: 22.1 }), 'VK_E_CAMERA_ARG');

        const s1 = await h.write(session_id, 'camera.addShake', { amount: 0.6 });
        assert.equal(s1.value.shake.trauma, 0.6);
        const s2 = await h.write(session_id, 'camera.addShake', { amount: 0.6 });
        assert.equal(s2.value.shake.trauma, 1);
        await expectCode(h.write(session_id, 'camera.addShake', { amount: -0.1 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.addShake', { amount: 1.1 }), 'VK_E_CAMERA_ARG');

        const out = await h.write(session_id, 'camera.setOutput', { resolution: '3840x2160', aspect: '21:9', postFx: false, letterbox: true });
        assert.deepEqual(out.value.output, { resolution: '3840x2160', aspect: '21:9', postFx: false, letterbox: true });
        await expectCode(h.write(session_id, 'camera.setOutput', { resolution: '1920' }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setOutput', { aspect: '5:4' }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setOutput', { postFx: 'yes' }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setOutput', { unknownKey: 1 }), 'VK_E_CAMERA_ARG');

        const in1 = await h.write(session_id, 'camera.setInput', { lookSensitivity: 0.1 });
        assert.equal(in1.value.input.lookSensitivity, 0.1);
        const in2 = await h.write(session_id, 'camera.setInput', { lookSensitivity: 5 });
        assert.equal(in2.value.input.lookSensitivity, 5);
        await expectCode(h.write(session_id, 'camera.setInput', { lookSensitivity: 0.09 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setInput', { lookSensitivity: 5.01 }), 'VK_E_CAMERA_ARG');

        await h.write(session_id, 'camera.setPosition', { x: 5, y: 6, z: 7 });
        await h.write(session_id, 'camera.movePosition', { dx: 1, dy: 1, dz: 1 });
        await h.write(session_id, 'camera.setFov', { fov: 90 });
        const reset = await h.write(session_id, 'camera.reset', {});
        assert.equal(reset.value.reset, true);
        assert.equal(reset.value.fov, 60);
        assert.equal(reset.value.mode, 'free');
        const st = await h.read(session_id, 'camera.getState');
        assert.deepEqual(st.value.position, { x: 0, y: 1.7, z: 0 });
        assert.deepEqual(st.value.dof, { enabled: false, focusDistance: 10, aperture: 2.8 });
        assert.deepEqual(st.value.shake, { trauma: 0, decay: 1.5 });
        assert.deepEqual(st.value.stats, { positionUpdates: 0, fovUpdates: 0, transitions: 0 });
        assert.equal(st.value.output.resolution, '1920x1080');
        assert.equal(st.value.input.lookSensitivity, 1.0);
      });
    });
  });

  await t.test('fovBias function hook override adds bias to getState and removal restores', async () => {
    await withCamera(async (h) => {
      const s = h.session({ permissions: ['camera.read'] });
      const hook = h.runtime.hotpatchManager.hooks['camera.fovBias'];
      assert.ok(hook, 'camera.fovBias hook must be registered');
      assert.equal(hook.type, 'function_hook');
      assert.equal(hook.target, 'camera.getState');
      const before = await h.read(s.session_id, 'camera.getState');
      assert.equal(before.value.fov, 60);
      assert.equal(before.value.hook, undefined);

      h.kernel.createHandlerOverride(
        'camera.getState',
        (ctx, args) => hook.handler(ctx, args, { bias: 5 }),
        { patchId: 'test-fov-bias' },
      );
      const biased = await h.read(s.session_id, 'camera.getState');
      assert.equal(biased.value.fov, 65);
      assert.equal(biased.value.hook, 'camera.fovBias');
      assert.equal(h.kernel.getState('camera').fov, 60, 'read hook must not mutate state');
      assert.equal(h.kernel.getVersion('camera'), 1);

      const removed = h.kernel.removeHandlerOverride('camera.getState', { patchId: 'test-fov-bias' });
      assert.equal(removed.had, true);
      const after = await h.read(s.session_id, 'camera.getState');
      assert.equal(after.value.fov, 60);
      assert.equal(after.value.hook, undefined);
    });
  });

  await t.test('config maxFov hot override limits setFov and rollback restores', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        await h.write(session_id, 'camera.setFov', { fov: 110 });
        assert.equal(h.kernel.getState('camera').fov, 110);

        h.kernel.setConfigOverride('camera', 'maxFov', 100, { patchId: 'test-max-fov' });
        assert.equal(h.kernel.getConfig('camera', 'maxFov'), 100);
        const vBefore = h.kernel.getVersion('camera');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: 110 }), 'VK_E_CAMERA_ARG');
        await expectCode(h.write(session_id, 'camera.setFov', { fov: 101 }), 'VK_E_CAMERA_ARG');
        assert.equal(h.kernel.getVersion('camera'), vBefore);
        const atMax = await h.write(session_id, 'camera.setFov', { fov: 100 });
        assert.equal(atMax.value.fov, 100);

        h.kernel.clearConfigOverride('camera', 'maxFov');
        const restored = await h.write(session_id, 'camera.setFov', { fov: 110 });
        assert.equal(restored.value.fov, 110);
      });
    });
  });

  await t.test('runtime memory region and dispatch vtable are read and patchable', async () => {
    await withCamera(async (h) => {
      const s = h.session({ permissions: ['camera.read'] });
      const info = h.kernel.getMemoryInfo('camera.fov.config');
      assert.equal(info.baseAddress, 0x7ff600300000);
      assert.equal(info.bytes, 16);

      const initialMem = await h.read(s.session_id, 'camera.getRuntimeMemory');
      assert.equal(initialMem.value.maxFov, 120);
      assert.equal(initialMem.value.minFov, 20);
      assert.equal(initialMem.value.defaultFov, 60);
      assert.equal(initialMem.value.hex.length, 32);

      h.kernel.writeMemory('camera.fov.config', 0, Buffer.from('8c000000', 'hex'), { patchId: 'test-mem' });
      const patchedMem = await h.read(s.session_id, 'camera.getRuntimeMemory');
      assert.equal(patchedMem.value.maxFov, 140);
      assert.equal(patchedMem.value.minFov, 20);
      assert.equal(patchedMem.value.hex, '8c000000140000003c00000000000000');
      h.kernel.writeMemory('camera.fov.config', 0, Buffer.from('78000000', 'hex'), { patchId: null });

      const st1 = await h.read(s.session_id, 'camera.getState');
      assert.equal(st1.value.dispatch, 'default');
      assert.equal(h.kernel.getVtable('camera.update.dispatch').pointer, 0x7ff600301000);
      h.kernel.setVtable('camera.update.dispatch', 0x7ff600301100, { patchId: 'test-vtable' });
      const st2 = await h.read(s.session_id, 'camera.getState');
      assert.equal(st2.value.dispatch, 'alternate');
      h.kernel.setVtable('camera.update.dispatch', 0x7ff600301000, { patchId: null });
      const st3 = await h.read(s.session_id, 'camera.getState');
      assert.equal(st3.value.dispatch, 'default');
    });
  });

  await t.test('permission denied and write without window rejected through harness', async () => {
    await withCamera(async (h) => {
      const readOnly = h.session({ permissions: ['camera.read'] });
      const okRead = await h.read(readOnly.session_id, 'camera.getState');
      assert.equal(okRead.ok, true);
      await expectCode(h.write(readOnly.session_id, 'camera.setFov', { fov: 75 }), 'VK_E_PERMISSION');

      const nothing = h.session({ permissions: [] });
      await expectCode(h.read(nothing.session_id, 'camera.getState'), 'VK_E_PERMISSION');

      const noWindow = h.session({ permissions: ['camera.read', 'camera.write'] });
      await expectCode(h.write(noWindow.session_id, 'camera.setFov', { fov: 75 }), 'VK_E_WRITE_WINDOW');

      const st = await h.read(readOnly.session_id, 'camera.getState');
      assert.equal(st.value.fov, 60, 'denied writes must not mutate state');
      assert.equal(h.kernel.getVersion('camera'), 1);
    });
  });

  await t.test('probes emitted for fov, transition, follow, position and frame', async () => {
    await withCamera(async (h) => {
      h.runtime.probeRegistry.registerProbe({ probe_id: 'cam_fov', kit: 'camera', point: 'camera.fov' });
      h.runtime.probeRegistry.registerProbe({ probe_id: 'cam_transition', kit: 'camera', point: 'camera.transition' });
      h.runtime.probeRegistry.registerProbe({ probe_id: 'cam_follow', kit: 'camera', point: 'camera.follow' });
      h.runtime.probeRegistry.registerProbe({ probe_id: 'cam_position', kit: 'camera', point: 'camera.position' });
      h.runtime.probeRegistry.registerProbe({ probe_id: 'cam_frame', kit: 'camera', point: 'camera.frame' });

      await h.withWrite(['camera'], async ({ session_id }) => {
        await h.write(session_id, 'camera.setFov', { fov: 75 });
        await h.write(session_id, 'camera.setPosition', { x: 1, y: 2, z: 3 });
        await h.write(session_id, 'camera.movePosition', { dx: 1, dy: 0, dz: 0 });
        await h.write(session_id, 'camera.followTarget', { targetId: 'npc_probe' });
        await h.write(session_id, 'camera.startTransition', { to: 'photo', durationMs: 100 });
        await h.write(session_id, 'camera.advance', { dtMs: 50 });
        await h.write(session_id, 'camera.advance', { dtMs: 50 });
        await h.write(session_id, 'camera.clearFollow', {});
      });

      const fovSamples = h.runtime.probeRegistry.getSamples('cam_fov');
      assert.equal(fovSamples.length, 1);
      assert.equal(fovSamples[0].point, 'camera.fov');
      assert.equal(fovSamples[0].data.fov, 75);

      const trSamples = h.runtime.probeRegistry.getSamples('cam_transition');
      assert.equal(trSamples.length, 3);
      assert.deepEqual(trSamples.map((x) => x.data.event), ['start', 'advance', 'complete']);
      assert.equal(trSamples[2].data.complete, true);

      const followSamples = h.runtime.probeRegistry.getSamples('cam_follow');
      assert.equal(followSamples.length, 2);
      assert.equal(followSamples[0].data.active, true);
      assert.equal(followSamples[0].data.targetId, 'npc_probe');
      assert.equal(followSamples[1].data.active, false);

      const posSamples = h.runtime.probeRegistry.getSamples('cam_position');
      assert.equal(posSamples.length, 2);
      assert.equal(posSamples[0].data.source, 'set');
      assert.equal(posSamples[1].data.source, 'move');
      assert.equal(posSamples[1].data.x, 2);

      const frameSamples = h.runtime.probeRegistry.getSamples('cam_frame');
      assert.equal(frameSamples.length, 2);
      assert.equal(frameSamples[1].data.complete, true);
    });
  });

  await t.test('meta, config keys, hotpatch candidates and all methods registered', async () => {
    await withCamera(async (h) => {
      assert.equal(meta.name, 'camera');
      assert.equal(meta.version, '0.1.0');
      assert.deepEqual(meta.permissions, { read: 'camera.read', write: 'camera.write' });
      assert.deepEqual([...meta.errorCodes].sort(), ['VK_E_CAMERA_ARG', 'VK_E_CAMERA_NOT_FOUND', 'VK_E_CAMERA_STATE', 'VK_E_CAMERA_UNSUPPORTED']);
      for (const p of ['camera.fov', 'camera.transition', 'camera.follow', 'camera.position', 'camera.frame']) {
        assert.ok(meta.probePoints.includes(p), `probe point ${p}`);
      }
      const types = meta.hotpatchCandidates.map((c) => c.patch_type).sort();
      assert.deepEqual(types, ['api_intercept', 'config_hot', 'function_hook', 'memory_bytes', 'vtable']);

      const config = {
        minFov: 20,
        maxFov: 120,
        defaultTransitionMs: 500,
        shakeDecay: 1.5,
        cutsceneLocked: false,
        maxPitch: 80,
      };
      for (const [k, v] of Object.entries(config)) {
        assert.equal(h.kernel.getConfig('camera', k), v, `config ${k}`);
      }

      const expectedMethods = [
        'camera.getState', 'camera.listCameras', 'camera.getTransition', 'camera.getRuntimeMemory',
        'camera.setMode', 'camera.setPosition', 'camera.movePosition', 'camera.setRotation', 'camera.setFov',
        'camera.followTarget', 'camera.clearFollow', 'camera.setDof', 'camera.addShake',
        'camera.startTransition', 'camera.advance', 'camera.cancelTransition',
        'camera.setOutput', 'camera.setInput', 'camera.reset',
      ];
      const api = h.runtime.getKitApi('camera');
      const names = api.methods.map((m) => m.name).sort();
      assert.deepEqual(names, [...expectedMethods].sort());
      const readNames = api.methods.filter((m) => m.kind === 'read').map((m) => m.name).sort();
      assert.deepEqual(readNames, ['camera.getRuntimeMemory', 'camera.getState', 'camera.getTransition', 'camera.listCameras']);
      assert.deepEqual(api.hooks, ['camera.fovBias']);
      assert.equal(h.runtime.probeRegistry.listProbes().length, 0);
    });
  });

  await t.test('cutsceneLocked blocks writes with CAMERA_STATE while reset remains available', async () => {
    await withCamera(async (h) => {
      await h.withWrite(['camera'], async ({ session_id }) => {
        await h.write(session_id, 'camera.setFov', { fov: 80 });
        h.kernel.setConfigOverride('camera', 'cutsceneLocked', true, { patchId: 'test-cutscene' });
        await expectCode(h.write(session_id, 'camera.setFov', { fov: 90 }), 'VK_E_CAMERA_STATE');
        await expectCode(h.write(session_id, 'camera.setPosition', { x: 1, y: 2, z: 3 }), 'VK_E_CAMERA_STATE');
        const reset = await h.write(session_id, 'camera.reset', {});
        assert.equal(reset.value.fov, 60);
        h.kernel.clearConfigOverride('camera', 'cutsceneLocked');
        const ok = await h.write(session_id, 'camera.setFov', { fov: 90 });
        assert.equal(ok.value.fov, 90);
      });
    });
  });
});
