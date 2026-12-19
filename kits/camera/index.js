import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

const CAMERA_MODES = ['free', 'follow', 'cinematic', 'firstPerson', 'photo', 'scripted'];
const CAMERA_NAMES = {
  free: 'Free',
  follow: 'Follow',
  cinematic: 'Cinematic',
  firstPerson: 'First Person',
  photo: 'Photo',
  scripted: 'Scripted',
};
const ASPECTS = ['16:9', '21:9', '4:3', '16:10'];
const DISPATCH_DEFAULT = 0x7ff600301000;
const DISPATCH_ALTERNATE = 0x7ff600301100;

export const meta = {
  name: 'camera',
  version: '0.1.0',
  description: 'Simulated in-game camera system: modes, poses, follow rig, FOV constraints, DOF, shake, transitions and output profile. No real GPU or camera device APIs are ever touched.',
  permissions: { read: 'camera.read', write: 'camera.write' },
  errorCodes: ['VK_E_CAMERA_STATE', 'VK_E_CAMERA_ARG', 'VK_E_CAMERA_NOT_FOUND', 'VK_E_CAMERA_UNSUPPORTED'],
  probePoints: ['camera.fov', 'camera.transition', 'camera.follow', 'camera.position', 'camera.frame'],
  hotpatchCandidates: [
    { id: 'camera.fovMax', patch_type: 'config_hot', target: { kit: 'camera', key: 'maxFov' }, description: 'Tighten or relax the effective maximum FOV via hot config.' },
    { id: 'camera.fovBias', patch_type: 'function_hook', target: { kit: 'camera', method: 'camera.getState', hook: 'camera.fovBias' }, description: 'Hook camera.getState to apply a FOV bias on read.' },
    { id: 'camera.fovMemory', patch_type: 'memory_bytes', target: { kit: 'camera', region: 'camera.fov.config', offset: 0 }, description: 'Patch the backing maxFov word in runtime memory.' },
    { id: 'camera.updateDispatch', patch_type: 'vtable', target: { kit: 'camera', slot: 'camera.update.dispatch' }, description: 'Swap the camera update dispatch vtable pointer.' },
    { id: 'camera.stateTag', patch_type: 'api_intercept', target: { kit: 'camera', method: 'camera.getState' }, description: 'Intercept camera.getState result to tag/inspect it.' },
  ],
};

function fail(code, message, details = {}) {
  throw new ViceKitError(code, message, details);
}
function isStr(v, min = 1, max = 4096) {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function requireUnlocked(ctx) {
  if (ctx.cfg('cutsceneLocked') === true) {
    fail(ERROR_CODES.CAMERA_STATE, 'camera is locked by an active cutscene', { cutsceneLocked: true });
  }
}
function effectiveMaxFov(ctx) {
  const stateMax = ctx.state.constraints.maxFov;
  const cfgMax = ctx.cfg('maxFov');
  if (isFiniteNumber(cfgMax)) return Math.min(stateMax, cfgMax);
  return stateMax;
}
function normalizeYaw(yaw) {
  let y = yaw % 360;
  if (y > 180) y -= 360;
  if (y <= -180) y += 360;
  return Number(y.toFixed(6));
}

function createInitialState() {
  return {
    activeCameraId: 'free',
    cameras: Object.fromEntries(CAMERA_MODES.map((id) => [id, { id, name: CAMERA_NAMES[id], available: true }])),
    position: { x: 0, y: 1.7, z: 0 },
    rotation: { pitch: 0, yaw: 0, roll: 0 },
    fov: 60,
    follow: { active: false, targetId: null, offset: { x: 0, y: 1.5, z: -3 }, damping: 0.2 },
    shake: { trauma: 0, decay: 1.5 },
    dof: { enabled: false, focusDistance: 10, aperture: 2.8 },
    mode: 'free',
    transition: { active: false, from: null, to: null, durationMs: 0, elapsedMs: 0, progress: 0 },
    constraints: { minFov: 20, maxFov: 120, minPitch: -80, maxPitch: 80 },
    output: { resolution: '1920x1080', aspect: '16:9', postFx: true, letterbox: false },
    input: { lookSensitivity: 1.0 },
    stats: { positionUpdates: 0, fovUpdates: 0, transitions: 0 },
  };
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'camera.getState': {
      kind: 'read',
      description: 'Return the complete simulated camera state, dispatch variant, resource version and profile.',
      handler: (ctx) => {
        const dispatchPointer = ctx.kernel.getVtable('camera.update.dispatch').pointer;
        return {
          ...ctx.state,
          dispatch: dispatchPointer === DISPATCH_ALTERNATE ? 'alternate' : 'default',
          config: {
            minFov: ctx.cfg('minFov'),
            maxFov: ctx.cfg('maxFov'),
            defaultTransitionMs: ctx.cfg('defaultTransitionMs'),
            shakeDecay: ctx.cfg('shakeDecay'),
            cutsceneLocked: ctx.cfg('cutsceneLocked'),
            maxPitch: ctx.cfg('maxPitch'),
          },
          resource_version: ctx.version,
          profile: ctx.kernel.profile,
        };
      },
    },
    'camera.listCameras': {
      kind: 'read',
      description: 'List the simulated camera rigs and the active camera id.',
      handler: (ctx) => ({
        activeCameraId: ctx.state.activeCameraId,
        mode: ctx.state.mode,
        cameras: CAMERA_MODES.map((id) => ({ ...ctx.state.cameras[id] })),
      }),
    },
    'camera.getTransition': {
      kind: 'read',
      description: 'Return the current transition state (nested and flat) plus mode and active camera id.',
      handler: (ctx) => ({
        ...ctx.state.transition,
        transition: { ...ctx.state.transition },
        mode: ctx.state.mode,
        activeCameraId: ctx.state.activeCameraId,
        stats: { ...ctx.state.stats },
      }),
    },
    'camera.getRuntimeMemory': {
      kind: 'read',
      description: 'Read the simulated FOV config memory region (maxFov, minFov, defaultFov, raw hex).',
      handler: (ctx) => {
        const buf = ctx.kernel.readMemory('camera.fov.config');
        return {
          maxFov: buf.readUInt32LE(0),
          minFov: buf.readUInt32LE(4),
          defaultFov: buf.readUInt32LE(8),
          hex: buf.toString('hex'),
        };
      },
    },

    // ------------------------------------------------------------------ writes
    'camera.setMode': {
      kind: 'write',
      description: 'Set the active camera mode (free, follow, cinematic, firstPerson, photo, scripted).',
      args: ['mode'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!CAMERA_MODES.includes(args.mode)) fail(ERROR_CODES.CAMERA_ARG, `unknown camera mode: ${String(args.mode)}`, { allowed: CAMERA_MODES });
        const next = ctx.mutate((s) => {
          s.mode = args.mode;
        });
        ctx.emit('frame', { mode: next.mode, activeCameraId: next.activeCameraId });
        return { mode: next.mode, activeCameraId: next.activeCameraId };
      },
    },
    'camera.setPosition': {
      kind: 'write',
      description: 'Set the camera world position (finite x, y, z).',
      args: ['x', 'y', 'z'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        for (const k of ['x', 'y', 'z']) {
          if (!isFiniteNumber(args[k])) fail(ERROR_CODES.CAMERA_ARG, `position.${k} must be a finite number`);
        }
        const next = ctx.mutate((s) => {
          s.position = { x: args.x, y: args.y, z: args.z };
        });
        ctx.emit('position', { x: next.position.x, y: next.position.y, z: next.position.z, source: 'set' });
        return { position: { ...next.position }, x: next.position.x, y: next.position.y, z: next.position.z };
      },
    },
    'camera.movePosition': {
      kind: 'write',
      description: 'Move the camera by a relative offset (finite dx, dy, dz), incrementing positionUpdates.',
      args: ['dx', 'dy', 'dz'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        for (const k of ['dx', 'dy', 'dz']) {
          if (!isFiniteNumber(args[k])) fail(ERROR_CODES.CAMERA_ARG, `movePosition.${k} must be a finite number`);
        }
        const next = ctx.mutate((s) => {
          s.position.x += args.dx;
          s.position.y += args.dy;
          s.position.z += args.dz;
          s.stats.positionUpdates += 1;
        });
        ctx.emit('position', { x: next.position.x, y: next.position.y, z: next.position.z, source: 'move' });
        return { position: { ...next.position }, positionUpdates: next.stats.positionUpdates };
      },
    },
    'camera.setRotation': {
      kind: 'write',
      description: 'Set camera rotation. Pitch is clamped to constraints, yaw normalized to (-180,180], roll clamped to -180..180.',
      args: ['pitch?', 'yaw?', 'roll?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        for (const k of ['pitch', 'yaw', 'roll']) {
          if (args[k] !== undefined && !isFiniteNumber(args[k])) fail(ERROR_CODES.CAMERA_ARG, `rotation.${k} must be a finite number`);
        }
        const next = ctx.mutate((s) => {
          if (args.pitch !== undefined) {
            s.rotation.pitch = Math.min(s.constraints.maxPitch, Math.max(s.constraints.minPitch, args.pitch));
          }
          if (args.yaw !== undefined) s.rotation.yaw = normalizeYaw(args.yaw);
          if (args.roll !== undefined) s.rotation.roll = Math.min(180, Math.max(-180, args.roll));
        });
        return { rotation: { ...next.rotation } };
      },
    },
    'camera.setFov': {
      kind: 'write',
      description: 'Set field of view within constraints (and effective config maxFov), incrementing fovUpdates.',
      args: ['fov'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!isFiniteNumber(args.fov)) fail(ERROR_CODES.CAMERA_ARG, 'fov must be a finite number');
        const min = ctx.state.constraints.minFov;
        const max = effectiveMaxFov(ctx);
        if (args.fov < min || args.fov > max) {
          fail(ERROR_CODES.CAMERA_ARG, `fov must be in ${min}..${max}`, { fov: args.fov, min, max });
        }
        const next = ctx.mutate((s) => {
          s.fov = args.fov;
          s.stats.fovUpdates += 1;
        });
        ctx.emit('fov', { fov: next.fov, min, max });
        ctx.metric('fov', next.fov, { min, max });
        return { fov: next.fov, fovUpdates: next.stats.fovUpdates };
      },
    },
    'camera.followTarget': {
      kind: 'write',
      description: 'Attach the camera to a follow target with optional offset and damping.',
      args: ['targetId', 'offset?', 'damping?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!isStr(args.targetId, 1, 64)) fail(ERROR_CODES.CAMERA_ARG, 'targetId must be a string of 1..64 chars');
        if (args.damping !== undefined && (!isFiniteNumber(args.damping) || args.damping < 0 || args.damping > 1)) {
          fail(ERROR_CODES.CAMERA_ARG, 'damping must be a number in 0..1');
        }
        if (args.offset !== undefined) {
          if (!isPlainObject(args.offset)) fail(ERROR_CODES.CAMERA_ARG, 'offset must be an object with x, y, z numbers');
          for (const k of ['x', 'y', 'z']) {
            if (args.offset[k] !== undefined && !isFiniteNumber(args.offset[k])) fail(ERROR_CODES.CAMERA_ARG, `offset.${k} must be a finite number`);
          }
        }
        const next = ctx.mutate((s) => {
          s.follow.active = true;
          s.follow.targetId = args.targetId;
          if (args.offset !== undefined) {
            s.follow.offset = {
              x: args.offset.x !== undefined ? args.offset.x : s.follow.offset.x,
              y: args.offset.y !== undefined ? args.offset.y : s.follow.offset.y,
              z: args.offset.z !== undefined ? args.offset.z : s.follow.offset.z,
            };
          }
          if (args.damping !== undefined) s.follow.damping = args.damping;
          s.mode = 'follow';
          s.activeCameraId = 'follow';
        });
        ctx.emit('follow', { active: true, targetId: next.follow.targetId, damping: next.follow.damping, offset: { ...next.follow.offset } });
        return { follow: { ...next.follow, offset: { ...next.follow.offset } }, mode: next.mode, activeCameraId: next.activeCameraId };
      },
    },
    'camera.clearFollow': {
      kind: 'write',
      description: 'Detach the follow target and return to free mode if follow was active.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        const next = ctx.mutate((s) => {
          s.follow.active = false;
          s.follow.targetId = null;
          if (s.mode === 'follow') s.mode = 'free';
          if (s.activeCameraId === 'follow') s.activeCameraId = 'free';
        });
        ctx.emit('follow', { active: false, targetId: null, mode: next.mode });
        return { follow: { ...next.follow, offset: { ...next.follow.offset } }, mode: next.mode, activeCameraId: next.activeCameraId };
      },
    },
    'camera.setDof': {
      kind: 'write',
      description: 'Configure depth of field: enabled, focusDistance 0.1..100, aperture 1.2..22.',
      args: ['enabled', 'focusDistance?', 'aperture?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (typeof args.enabled !== 'boolean') fail(ERROR_CODES.CAMERA_ARG, 'dof.enabled must be boolean');
        if (args.focusDistance !== undefined && (!isFiniteNumber(args.focusDistance) || args.focusDistance < 0.1 || args.focusDistance > 100)) {
          fail(ERROR_CODES.CAMERA_ARG, 'focusDistance must be a number in 0.1..100');
        }
        if (args.aperture !== undefined && (!isFiniteNumber(args.aperture) || args.aperture < 1.2 || args.aperture > 22)) {
          fail(ERROR_CODES.CAMERA_ARG, 'aperture must be a number in 1.2..22');
        }
        const next = ctx.mutate((s) => {
          s.dof.enabled = args.enabled;
          if (args.focusDistance !== undefined) s.dof.focusDistance = args.focusDistance;
          if (args.aperture !== undefined) s.dof.aperture = args.aperture;
        });
        return { dof: { ...next.dof } };
      },
    },
    'camera.addShake': {
      kind: 'write',
      description: 'Add camera shake trauma (amount 0..1, capped at 1).',
      args: ['amount'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!isFiniteNumber(args.amount) || args.amount < 0 || args.amount > 1) {
          fail(ERROR_CODES.CAMERA_ARG, 'shake amount must be a number in 0..1');
        }
        const next = ctx.mutate((s) => {
          s.shake.trauma = Math.min(1, s.shake.trauma + args.amount);
        });
        return { shake: { ...next.shake } };
      },
    },
    'camera.startTransition': {
      kind: 'write',
      description: 'Start a camera transition to a known camera mode/id. Fails with CAMERA_STATE if one is already active.',
      args: ['to', 'durationMs?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!CAMERA_MODES.includes(args.to)) fail(ERROR_CODES.CAMERA_ARG, `unknown transition target: ${String(args.to)}`, { allowed: CAMERA_MODES });
        const durationMs = args.durationMs === undefined ? ctx.cfg('defaultTransitionMs') : args.durationMs;
        if (!isFiniteNumber(durationMs) || durationMs < 0 || durationMs > 60000) {
          fail(ERROR_CODES.CAMERA_ARG, 'durationMs must be a number in 0..60000');
        }
        if (ctx.state.transition.active) {
          fail(ERROR_CODES.CAMERA_STATE, 'a camera transition is already active', { to: ctx.state.transition.to });
        }
        const next = ctx.mutate((s) => {
          s.transition = { active: true, from: s.mode, to: args.to, durationMs, elapsedMs: 0, progress: 0 };
        });
        ctx.emit('transition', { event: 'start', from: next.transition.from, to: next.transition.to, durationMs });
        return { transition: { ...next.transition }, mode: next.mode };
      },
    },
    'camera.advance': {
      kind: 'write',
      description: 'Advance time for the active transition by dtMs (0..60000), completing it at progress 1.',
      args: ['dtMs'],
      handler: (ctx, args = {}) => {
        if (!isFiniteNumber(args.dtMs) || args.dtMs < 0 || args.dtMs > 60000) {
          fail(ERROR_CODES.CAMERA_ARG, 'dtMs must be a number in 0..60000');
        }
        let complete = false;
        const next = ctx.mutate((s) => {
          if (s.transition.active) {
            s.transition.elapsedMs += args.dtMs;
            const duration = s.transition.durationMs;
            const progress = duration > 0 ? Math.min(1, s.transition.elapsedMs / duration) : 1;
            s.transition.progress = progress;
            if (progress >= 1) {
              complete = true;
              const target = s.transition.to;
              s.mode = target;
              if (s.cameras && s.cameras[target]) s.activeCameraId = target;
              s.transition.active = false;
              s.stats.transitions += 1;
            }
          }
        });
        ctx.emit('transition', {
          event: complete ? 'complete' : 'advance',
          active: next.transition.active,
          to: next.transition.to,
          progress: next.transition.progress,
          elapsedMs: next.transition.elapsedMs,
          complete,
        });
        ctx.emit('frame', { dtMs: args.dtMs, progress: next.transition.progress, mode: next.mode, complete });
        return { transition: { ...next.transition }, mode: next.mode, complete };
      },
    },
    'camera.cancelTransition': {
      kind: 'write',
      description: 'Cancel the active transition; fails with CAMERA_STATE when none is active.',
      handler: (ctx) => {
        if (!ctx.state.transition.active) fail(ERROR_CODES.CAMERA_STATE, 'no active camera transition to cancel');
        const next = ctx.mutate((s) => {
          s.transition = { active: false, from: null, to: null, durationMs: 0, elapsedMs: 0, progress: 0 };
        });
        ctx.emit('transition', { event: 'cancel', active: false, mode: next.mode });
        return { transition: { ...next.transition }, mode: next.mode, active: false };
      },
    },
    'camera.setOutput': {
      kind: 'write',
      description: 'Configure camera output profile: resolution, aspect, postFx, letterbox.',
      args: ['resolution?', 'aspect?', 'postFx?', 'letterbox?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const allowed = ['resolution', 'aspect', 'postFx', 'letterbox'];
        for (const key of Object.keys(args)) {
          if (!allowed.includes(key)) fail(ERROR_CODES.CAMERA_ARG, `unknown output key: ${key}`);
        }
        if (args.resolution !== undefined) {
          if (typeof args.resolution !== 'string' || !/^\d{3,4}x\d{3,4}$/.test(args.resolution)) {
            fail(ERROR_CODES.CAMERA_ARG, 'resolution must match <width>x<height> with 3..4 digits each');
          }
        }
        if (args.aspect !== undefined && !ASPECTS.includes(args.aspect)) {
          fail(ERROR_CODES.CAMERA_ARG, `aspect must be one of ${ASPECTS.join('|')}`, { allowed: ASPECTS });
        }
        for (const k of ['postFx', 'letterbox']) {
          if (args[k] !== undefined && typeof args[k] !== 'boolean') fail(ERROR_CODES.CAMERA_ARG, `${k} must be boolean`);
        }
        const next = ctx.mutate((s) => {
          if (args.resolution !== undefined) s.output.resolution = args.resolution;
          if (args.aspect !== undefined) s.output.aspect = args.aspect;
          if (args.postFx !== undefined) s.output.postFx = args.postFx;
          if (args.letterbox !== undefined) s.output.letterbox = args.letterbox;
        });
        return { output: { ...next.output } };
      },
    },
    'camera.setInput': {
      kind: 'write',
      description: 'Set camera look sensitivity (0.1..5).',
      args: ['lookSensitivity'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!isFiniteNumber(args.lookSensitivity) || args.lookSensitivity < 0.1 || args.lookSensitivity > 5) {
          fail(ERROR_CODES.CAMERA_ARG, 'lookSensitivity must be a number in 0.1..5');
        }
        const next = ctx.mutate((s) => {
          s.input.lookSensitivity = args.lookSensitivity;
        });
        return { input: { ...next.input } };
      },
    },
    'camera.reset': {
      kind: 'write',
      description: 'Reset camera state to factory defaults (allowed even when cutscene-locked for recovery).',
      handler: (ctx) => {
        const next = ctx.mutate(() => createInitialState());
        ctx.emit('frame', { reset: true, mode: next.mode });
        return { reset: true, mode: next.mode, fov: next.fov, activeCameraId: next.activeCameraId };
      },
    },
  };

  const hooks = {
    'camera.fovBias': {
      type: 'function_hook',
      target: 'camera.getState',
      description: 'Return camera.getState with an additive FOV bias.',
      handler: (ctx, args, params) => {
        const base = ctx.kernel.getHandler('camera.getState').fn(ctx, args);
        return { ...base, fov: Number((base.fov + (params?.bias ?? 0)).toFixed(3)), hook: 'camera.fovBias' };
      },
    },
  };

  return {
    meta,
    initialState: () => createInitialState(),
    config: {
      minFov: 20,
      maxFov: 120,
      defaultTransitionMs: 500,
      shakeDecay: 1.5,
      cutsceneLocked: false,
      maxPitch: 80,
    },
    memoryRegions: [
      { id: 'camera.fov.config', name: 'Camera FOV config (maxFov, minFov, defaultFov, reserved)', baseAddress: 0x7ff600300000, hex: '78000000140000003c00000000000000' },
    ],
    vtables: {
      'camera.update.dispatch': DISPATCH_DEFAULT,
    },
    methods,
    hooks,
  };
}
