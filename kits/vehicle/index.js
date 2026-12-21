import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

export const meta = {
  name: 'vehicle',
  version: '0.1.0',
  description: 'Simulated vehicle fleet, controls, kinematics telemetry, seats, doors, radio, mods and runtime hotpatch surface. No real game engine or device APIs are touched.',
  permissions: { read: 'vehicle.read', write: 'vehicle.write' },
  errorCodes: [ERROR_CODES.VEHICLE_ARG, ERROR_CODES.VEHICLE_NOT_FOUND, ERROR_CODES.VEHICLE_STATE, ERROR_CODES.VEHICLE_LIMIT],
  probePoints: [
    'vehicle.spawn',
    'vehicle.despawn',
    'vehicle.step',
    'vehicle.control',
    'vehicle.seat',
    'vehicle.damage',
    'vehicle.property',
    'vehicle.door',
    'vehicle.radio',
    'vehicle.player',
    'vehicle.reset',
    'vehicle.condition',
    'vehicle.lock',
  ],
  hotpatchCandidates: [
    { id: 'vehicle.maxSpeedKmh', patch_type: 'config_hot', target: { kit: 'vehicle', key: 'maxSpeedKmh' }, description: 'Adjust simulated top speed used by telemetry and stepVehicle.' },
    { id: 'vehicle.speedCap', patch_type: 'function_hook', target: { kit: 'vehicle', method: 'vehicle.getTelemetry', hook: 'vehicle.speedCap' }, description: 'Clamp telemetry speedKmh to a configurable cap.' },
    { id: 'vehicle.physicsConfig', patch_type: 'memory_bytes', target: { kit: 'vehicle', region: 'vehicle.physics.config', offset: 0 }, description: 'Patch the vehicle fleet limit word in runtime memory.' },
    { id: 'vehicle.physicsDispatch', patch_type: 'vtable', target: { kit: 'vehicle', slot: 'vehicle.physics.dispatch' }, description: 'Swap the vehicle physics dispatch vtable pointer.' },
    { id: 'vehicle.stateTag', patch_type: 'api_intercept', target: { kit: 'vehicle', method: 'vehicle.getState' }, description: 'Intercept vehicle state reads to tag the result.' },
  ],
};

const PLATE_RE = /^[A-Z0-9 -]{2,12}$/;
const VEHICLE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const DOORS = ['fl', 'fr', 'rl', 'rr', 'hood', 'trunk'];
const GEARS = ['P', 'R', 'N', 'D', '1', '2', '3', '4', '5', '6'];
const SEAT_TYPES = ['driver', 'passenger', 'passenger', 'passenger'];
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MEMORY_REGION = 'vehicle.physics.config';
const DISPATCH_SLOT = 'vehicle.physics.dispatch';
const DISPATCH_ALTERNATE = 0x7ff600401100;
const ACCEL_KMH_PER_SEC = 60;
const COSMETIC = ['deep_dents', 'heavy_scratches', 'cracked_windshield', 'broken_headlight', 'broken_taillight', 'mismatched_panel', 'rust_patches', 'dent_front_bumper', 'dent_rear_quarter', 'flat_tire', 'torn_interior', 'smoked_engine'];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pickArg(args, ...keys) {
  for (const key of keys) {
    if (args && args[key] !== undefined) return args[key];
  }
  return undefined;
}
function requireVehicleFromArgs(state, args = {}) {
  const vehicleId = pickArg(args, 'vehicle_id', 'vehicleId');
  return requireVehicle(state, { vehicleId });
}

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
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
function isVec3(v) {
  return isPlainObject(v) && isFiniteNumber(v.x) && isFiniteNumber(v.y) && isFiniteNumber(v.z);
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function requireVehicle(state, args = {}) {
  const vehicleId = args.vehicleId;
  if (typeof vehicleId !== 'string' || vehicleId.length === 0 || !hasOwn(state.vehicles, vehicleId)) {
    fail(ERROR_CODES.VEHICLE_NOT_FOUND, `vehicle not found: ${String(vehicleId)}`, { vehicleId: vehicleId ?? null });
  }
  return state.vehicles[vehicleId];
}
function effectiveMaxVehicles(ctx) {
  const region = ctx.kernel.readMemory(MEMORY_REGION);
  const memoryMax = region.readUInt32LE(0);
  const configMax = ctx.cfg('maxVehicles');
  return Math.min(configMax, memoryMax);
}
function telemetryFor(ctx, v) {
  return {
    vehicleId: v.id,
    speedKmh: v.speedKmh,
    position: { ...v.position },
    velocity: { ...v.velocity },
    engineOn: v.engineOn,
    fuel: v.fuel,
    health: v.health,
    state: v.state,
    gear: v.input.gear,
    input: { ...v.input },
    maxSpeedKmh: ctx.cfg('maxSpeedKmh'),
  };
}
function createVehicleRecord(id, model, opts = {}) {
  return {
    id,
    model,
    plate: opts.plate,
    color: opts.color,
    position: { ...opts.position },
    rotation: { ...opts.rotation },
    velocity: { x: 0, y: 0, z: 0 },
    speedKmh: 0,
    engineOn: false,
    health: 1000,
    maxHealth: 1000,
    fuel: 100,
    state: 'normal',
    seats: [0, 1, 2, 3].map((index) => ({ index, type: SEAT_TYPES[index], occupant: null })),
    doors: { fl: false, fr: false, rl: false, rr: false, hood: false, trunk: false },
    lights: false,
    radio: null,
    mods: {},
    locked: true,
    damage: {
      health_percent: 100,
      damage_percent: 0,
      exterior_condition: 'pristine',
      cosmetic_damage: [],
      bait: false,
      listed_health_percent: 100,
      looks_good_on_listing: true,
      condition_rolled: false,
    },
    input: { throttle: 0, brake: 0, steer: 0, handbrake: false, gear: 'P' },
    spawnedAt: new Date().toISOString(),
  };
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'vehicle.getState': {
      kind: 'read',
      description: 'Return the complete simulated vehicle fleet state, resource version and physics dispatch kind.',
      handler: (ctx) => {
        const dispatchPointer = ctx.kernel.getVtable(DISPATCH_SLOT).pointer;
        return {
          ...structuredClone(ctx.state),
          physicsDispatch: dispatchPointer === DISPATCH_ALTERNATE ? 'alternate' : 'default',
          resource_version: ctx.version,
        };
      },
    },
    'vehicle.listVehicles': {
      kind: 'read',
      description: 'List spawned simulated vehicles in spawn order.',
      handler: (ctx) => ({
        vehicles: ctx.state.order.map((id) => structuredClone(ctx.state.vehicles[id])).filter(Boolean),
        order: [...ctx.state.order],
        count: ctx.state.order.length,
        playerVehicleId: ctx.state.playerVehicleId,
      }),
    },
    'vehicle.getVehicle': {
      kind: 'read',
      description: 'Return one simulated vehicle record by id.',
      args: ['vehicleId'],
      handler: (ctx, args = {}) => structuredClone(requireVehicle(ctx.state, args)),
    },
    'vehicle.getTelemetry': {
      kind: 'read',
      description: 'Return telemetry for one vehicle including the configured max speed.',
      args: ['vehicleId'],
      handler: (ctx, args = {}) => telemetryFor(ctx, requireVehicle(ctx.state, args)),
    },
    'vehicle.getRuntimeMemory': {
      kind: 'read',
      description: 'Return the simulated physics config memory word (fleet limit, gravity) and raw hex.',
      handler: (ctx) => {
        const buf = ctx.kernel.readMemory(MEMORY_REGION);
        return {
          maxVehicles: buf.readUInt32LE(0),
          gravity: buf.readUInt32LE(4),
          hex: buf.toString('hex'),
        };
      },
    },
    'vehicle.getCondition': {
      kind: 'read',
      description: 'Return delivery condition, health, state and lock for one vehicle.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const v = requireVehicleFromArgs(ctx.state, args);
        return {
          vehicle_id: v.id,
          health: v.health,
          max_health: v.maxHealth,
          state: v.state,
          locked: v.locked,
          ...structuredClone(v.damage),
        };
      },
    },
    'vehicle.rollDeliveryCondition': {
      kind: 'read',
      description: 'Deterministically roll a delivery bait or normal condition from a seed without mutating state.',
      args: ['seed?', 'bait_chance?'],
      handler: (ctx, args = {}) => {
        let baitChance = pickArg(args, 'bait_chance', 'baitChance');
        if (baitChance === undefined) baitChance = ctx.cfg('deliveryBaitChance');
        if (!isFiniteNumber(baitChance) || baitChance < 0 || baitChance > 1) fail(ERROR_CODES.VEHICLE_ARG, 'bait_chance must be a number in 0..1');
        let seed;
        if (args.seed === undefined) {
          seed = Math.floor(Math.random() * 0x100000000);
        } else {
          if (!Number.isInteger(args.seed)) fail(ERROR_CODES.VEHICLE_ARG, 'seed must be a finite integer');
          seed = args.seed;
        }
        const rng = mulberry32(seed);
        const baitRoll = rng();
        const r2 = rng();
        const r3 = rng();
        rng();
        if (baitRoll < baitChance) {
          const baitHealth = ctx.cfg('baitHealthPercent');
          const listedHealth = 96;
          const count = 5 + Math.floor(r2 * 3);
          const start = Math.floor(r3 * COSMETIC.length);
          const cosmetic = [];
          for (let i = 0; i < count; i += 1) cosmetic.push(COSMETIC[(start + i) % COSMETIC.length]);
          return {
            seed,
            bait_chance: baitChance,
            bait: true,
            listed_health_percent: listedHealth,
            listed_damage_percent: 100 - listedHealth,
            health_percent: baitHealth,
            damage_percent: 100 - baitHealth,
            exterior_condition: 'wrecked',
            cosmetic_damage: cosmetic,
            looks_good_on_listing: true,
            visible_damage: true,
          };
        }
        const healthPercent = 90 + Math.floor(r2 * 11);
        const damagePercent = 100 - healthPercent;
        return {
          seed,
          bait_chance: baitChance,
          bait: false,
          listed_health_percent: healthPercent,
          listed_damage_percent: damagePercent,
          health_percent: healthPercent,
          damage_percent: damagePercent,
          exterior_condition: healthPercent === 100 ? 'pristine' : 'clean',
          cosmetic_damage: [],
          looks_good_on_listing: true,
          visible_damage: false,
        };
      },
    },

    // ------------------------------------------------------------------ writes
    'vehicle.spawnVehicle': {
      kind: 'write',
      description: 'Spawn a simulated vehicle with validated model, optional explicit id, position, rotation, color and plate.',
      args: ['vehicleId?', 'model', 'position?', 'rotation?', 'color?', 'plate?'],
      handler: (ctx, args = {}) => {
        const model = args.model;
        if (!isStr(model, 1, 64)) fail(ERROR_CODES.VEHICLE_ARG, 'model must be a non-empty string of 1..64 chars');
        let position = { x: 0, y: 0, z: 0 };
        if (args.position !== undefined) {
          if (!isVec3(args.position)) fail(ERROR_CODES.VEHICLE_ARG, 'position must be an object with finite x, y and z numbers');
          position = { x: args.position.x, y: args.position.y, z: args.position.z };
        }
        let rotation = { yaw: 0 };
        if (args.rotation !== undefined) {
          if (!isPlainObject(args.rotation) || !isFiniteNumber(args.rotation.yaw)) fail(ERROR_CODES.VEHICLE_ARG, 'rotation must be an object with finite yaw');
          rotation = { yaw: args.rotation.yaw };
        }
        let color = 'white';
        if (args.color !== undefined) {
          if (!isStr(args.color, 1, 32)) fail(ERROR_CODES.VEHICLE_ARG, 'color must be a string of 1..32 chars');
          color = args.color;
        }
        let plate;
        if (args.plate !== undefined) {
          if (typeof args.plate !== 'string' || !PLATE_RE.test(args.plate)) fail(ERROR_CODES.VEHICLE_ARG, 'plate must match /^[A-Z0-9 -]{2,12}$/');
          plate = args.plate;
        }
        let explicitId = null;
        if (args.vehicleId !== undefined) {
          if (typeof args.vehicleId !== 'string' || !VEHICLE_ID_RE.test(args.vehicleId) || RESERVED_KEYS.has(args.vehicleId)) {
            fail(ERROR_CODES.VEHICLE_ARG, 'vehicleId must match /^[A-Za-z0-9_-]{1,32}$/');
          }
          explicitId = args.vehicleId;
        }
        if (explicitId !== null && hasOwn(ctx.state.vehicles, explicitId)) {
          fail(ERROR_CODES.VEHICLE_STATE, `vehicle already exists: ${explicitId}`, { vehicleId: explicitId });
        }
        const max = effectiveMaxVehicles(ctx);
        if (ctx.state.order.length >= max) {
          fail(ERROR_CODES.VEHICLE_LIMIT, `vehicle limit reached (${max})`, { limit: max, count: ctx.state.order.length });
        }
        let allocatedId = explicitId;
        const next = ctx.mutate((s) => {
          let id = explicitId;
          let finalPlate = plate;
          if (id === null) {
            while (hasOwn(s.vehicles, `veh_${s.nextId}`)) s.nextId += 1;
            const seq = s.nextId;
            id = `veh_${seq}`;
            s.nextId += 1;
            if (finalPlate === undefined) finalPlate = `VK${String(seq).padStart(4, '0')}`;
          } else if (finalPlate === undefined) {
            finalPlate = `VK${String(s.nextId).padStart(4, '0')}`;
          }
          if (!PLATE_RE.test(finalPlate)) {
            fail(ERROR_CODES.VEHICLE_ARG, 'generated plate failed validation');
          }
          allocatedId = id;
          const record = createVehicleRecord(id, model, { position, rotation, color, plate: finalPlate });
          s.vehicles[id] = record;
          s.order.push(id);
          s.stats.spawned += 1;
        });
        const record = next.vehicles[allocatedId];
        ctx.emit('spawn', { vehicleId: allocatedId, model, plate: record.plate, count: next.order.length });
        return { id: allocatedId, vehicleId: allocatedId, model, plate: record.plate, color, state: record.state };
      },
    },
    'vehicle.despawnVehicle': {
      kind: 'write',
      description: 'Despawn a simulated vehicle; the current player vehicle requires force=true.',
      args: ['vehicleId', 'force?'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        if (ctx.state.playerVehicleId === v.id && args.force !== true) {
          fail(ERROR_CODES.VEHICLE_STATE, `cannot despawn player vehicle ${v.id} without force`, { vehicleId: v.id });
        }
        ctx.mutate((s) => {
          delete s.vehicles[v.id];
          s.order = s.order.filter((id) => id !== v.id);
          if (s.playerVehicleId === v.id) s.playerVehicleId = null;
          s.stats.despawned += 1;
        });
        ctx.emit('despawn', { vehicleId: v.id, count: ctx.state.order.length });
        return { vehicleId: v.id, despawned: true, remaining: ctx.state.order.length };
      },
    },
    'vehicle.setVehicleProperty': {
      kind: 'write',
      description: 'Set a validated vehicle property: color, plate, engineOn, lights, health, fuel, radio or mods.',
      args: ['vehicleId', 'property', 'value'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        const { property, value } = args;
        switch (property) {
          case 'color':
            if (!isStr(value, 1, 32)) fail(ERROR_CODES.VEHICLE_ARG, 'color must be a string of 1..32 chars');
            break;
          case 'plate':
            if (typeof value !== 'string' || !PLATE_RE.test(value)) fail(ERROR_CODES.VEHICLE_ARG, 'plate must match /^[A-Z0-9 -]{2,12}$/');
            break;
          case 'engineOn':
            if (typeof value !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'engineOn must be boolean');
            if (v.state === 'destroyed' && value === true) fail(ERROR_CODES.VEHICLE_STATE, 'cannot start engine of a destroyed vehicle', { vehicleId: v.id });
            break;
          case 'lights':
            if (typeof value !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'lights must be boolean');
            break;
          case 'health':
            if (!isFiniteNumber(value) || value < 0 || value > v.maxHealth) fail(ERROR_CODES.VEHICLE_ARG, `health must be a number in 0..${v.maxHealth}`);
            break;
          case 'fuel':
            if (!isFiniteNumber(value) || value < 0 || value > 100) fail(ERROR_CODES.VEHICLE_ARG, 'fuel must be a number in 0..100');
            break;
          case 'radio':
            if (value !== null && !isStr(value, 1, 64)) fail(ERROR_CODES.VEHICLE_ARG, 'radio must be a string of 1..64 chars or null');
            break;
          case 'mods': {
            if (!isPlainObject(value)) fail(ERROR_CODES.VEHICLE_ARG, 'mods must be a plain object');
            const keys = Object.keys(value);
            const maxMods = ctx.cfg('maxMods') ?? 16;
            if (keys.length > maxMods) fail(ERROR_CODES.VEHICLE_ARG, `mods supports at most ${maxMods} keys`, { count: keys.length, max: maxMods });
            for (const key of keys) {
              if (key.length === 0 || key.length > 64 || RESERVED_KEYS.has(key)) fail(ERROR_CODES.VEHICLE_ARG, `invalid mod key: ${key}`);
              const modValue = value[key];
              if (!['string', 'number', 'boolean'].includes(typeof modValue)) fail(ERROR_CODES.VEHICLE_ARG, `mod '${key}' value must be string, number or boolean`);
              if (typeof modValue === 'number' && !Number.isFinite(modValue)) fail(ERROR_CODES.VEHICLE_ARG, `mod '${key}' value must be finite`);
            }
            break;
          }
          default:
            fail(ERROR_CODES.VEHICLE_ARG, `unknown vehicle property: ${String(property)}`);
        }
        const stored = property === 'mods' ? { ...value } : value;
        ctx.mutate((s) => {
          const target = s.vehicles[v.id];
          target[property] = stored;
          if (property === 'health' && value <= 0) target.state = 'destroyed';
        });
        ctx.emit('property', { vehicleId: v.id, property, value: stored });
        return { vehicleId: v.id, property, value: stored, state: ctx.state.vehicles[v.id].state };
      },
    },
    'vehicle.setSeat': {
      kind: 'write',
      description: 'Place or clear an occupant in seat 0..3; the same occupant is removed from other seats first.',
      args: ['vehicleId', 'seat', 'occupant'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        const seat = args.seat;
        if (!Number.isInteger(seat) || seat < 0 || seat > 3) fail(ERROR_CODES.VEHICLE_ARG, 'seat must be an integer in 0..3');
        const occupant = args.occupant === undefined ? null : args.occupant;
        if (occupant !== null && !isStr(occupant, 1, 64)) fail(ERROR_CODES.VEHICLE_ARG, 'occupant must be null or a string of 1..64 chars');
        ctx.mutate((s) => {
          const target = s.vehicles[v.id];
          if (occupant !== null) {
            for (const seatObj of target.seats) {
              if (seatObj.index !== seat && seatObj.occupant === occupant) seatObj.occupant = null;
            }
          }
          target.seats[seat].occupant = occupant;
        });
        const seats = structuredClone(ctx.state.vehicles[v.id].seats);
        ctx.emit('seat', { vehicleId: v.id, seat, occupant, type: seats[seat].type });
        return { vehicleId: v.id, seat, occupant, type: seats[seat].type, seats };
      },
    },
    'vehicle.setControl': {
      kind: 'write',
      description: 'Set driver controls (throttle, brake, steer, handbrake, gear). Requires a normal vehicle, driver in seat 0, and engine on for throttle/brake.',
      args: ['vehicleId', 'throttle?', 'brake?', 'steer?', 'handbrake?', 'gear?'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        if (args.throttle !== undefined && (!isFiniteNumber(args.throttle) || args.throttle < 0 || args.throttle > 1)) fail(ERROR_CODES.VEHICLE_ARG, 'throttle must be a number in 0..1');
        if (args.brake !== undefined && (!isFiniteNumber(args.brake) || args.brake < 0 || args.brake > 1)) fail(ERROR_CODES.VEHICLE_ARG, 'brake must be a number in 0..1');
        if (args.steer !== undefined && (!isFiniteNumber(args.steer) || args.steer < -1 || args.steer > 1)) fail(ERROR_CODES.VEHICLE_ARG, 'steer must be a number in -1..1');
        if (args.handbrake !== undefined && typeof args.handbrake !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'handbrake must be boolean');
        if (args.gear !== undefined && !GEARS.includes(args.gear)) fail(ERROR_CODES.VEHICLE_ARG, `gear must be one of ${GEARS.join('|')}`);
        if (v.state !== 'normal') fail(ERROR_CODES.VEHICLE_STATE, `cannot control vehicle in state ${v.state}`, { state: v.state });
        if (!v.seats[0] || v.seats[0].occupant === null) fail(ERROR_CODES.VEHICLE_STATE, 'cannot control vehicle without a driver in seat 0');
        const nextInput = {
          throttle: args.throttle !== undefined ? args.throttle : v.input.throttle,
          brake: args.brake !== undefined ? args.brake : v.input.brake,
          steer: args.steer !== undefined ? args.steer : v.input.steer,
          handbrake: args.handbrake !== undefined ? args.handbrake : v.input.handbrake,
          gear: args.gear !== undefined ? args.gear : v.input.gear,
        };
        if ((nextInput.throttle > 0 || nextInput.brake > 0) && !v.engineOn) {
          fail(ERROR_CODES.VEHICLE_STATE, 'throttle/brake require engineOn=true');
        }
        ctx.mutate((s) => {
          s.vehicles[v.id].input = { ...nextInput };
        });
        ctx.emit('control', { vehicleId: v.id, input: nextInput });
        return { ...ctx.state.vehicles[v.id].input };
      },
    },
    'vehicle.stepVehicle': {
      kind: 'write',
      description: 'Advance simulated vehicle kinematics by dtMs (0..1000) using config-driven speed, fuel and steering.',
      args: ['vehicleId', 'dtMs'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        const dtMs = args.dtMs;
        const maxStep = ctx.cfg('stepMaxMs') ?? 1000;
        if (!isFiniteNumber(dtMs) || dtMs < 0 || dtMs > maxStep) fail(ERROR_CODES.VEHICLE_ARG, `dtMs must be a number in 0..${maxStep}`);
        if (v.state !== 'normal') fail(ERROR_CODES.VEHICLE_STATE, `cannot step vehicle in state ${v.state}`, { state: v.state });
        const controlResponse = ctx.cfg('controlResponse');
        const maxSpeedKmh = ctx.cfg('maxSpeedKmh');
        const fuelBurnPerSec = ctx.cfg('fuelBurnPerSec');
        ctx.mutate((s) => {
          const target = s.vehicles[v.id];
          const dt = (dtMs / 1000) * controlResponse;
          const input = target.input;
          const driverPresent = target.seats[0].occupant !== null;
          let engineOn = target.engineOn;
          let fuel = target.fuel;
          if (engineOn && driverPresent) {
            fuel = Math.max(0, fuel - dt * fuelBurnPerSec * (0.2 + input.throttle));
            if (fuel <= 0) {
              fuel = 0;
              engineOn = false;
            }
          }
          let desired = 0;
          if (engineOn && driverPresent) {
            let raw = input.throttle * maxSpeedKmh * controlResponse - input.brake * 40;
            if (raw < 0) raw = 0;
            if (input.gear === 'P' || input.gear === 'N') raw = 0;
            desired = input.gear === 'R' ? -raw : raw;
          }
          if (input.handbrake) desired = 0;
          let speed = target.speedKmh;
          if (input.handbrake) {
            speed = 0;
          } else {
            const maxDelta = ACCEL_KMH_PER_SEC * dt;
            if (speed < desired) speed = Math.min(desired, speed + maxDelta);
            else if (speed > desired) speed = Math.max(desired, speed - maxDelta);
          }
          const velocityX = speed / 3.6;
          const velocityZ = input.steer * velocityX * 0.2;
          const position = {
            x: target.position.x + velocityX * dt + input.steer * 0.5 * dt,
            y: target.position.y,
            z: target.position.z + input.steer * velocityX * dt * 0.2,
          };
          const yaw = target.rotation.yaw + input.steer * 30 * dt * Math.min(1, Math.abs(speed) / 30);
          target.speedKmh = speed;
          target.engineOn = engineOn;
          target.fuel = fuel;
          target.velocity = { x: velocityX, y: 0, z: velocityZ };
          target.position = position;
          target.rotation = { ...target.rotation, yaw };
          s.stats.steps += 1;
        });
        const updated = ctx.state.vehicles[v.id];
        const telemetry = telemetryFor(ctx, updated);
        ctx.emit('step', { vehicleId: v.id, speedKmh: telemetry.speedKmh, position: telemetry.position, steps: ctx.state.stats.steps });
        return telemetry;
      },
    },
    'vehicle.setPlayerVehicle': {
      kind: 'write',
      description: 'Set the active player vehicle id or clear it with null.',
      args: ['vehicleId|null'],
      handler: (ctx, args = {}) => {
        const vehicleId = args.vehicleId;
        if (vehicleId === null) {
          ctx.mutate((s) => {
            s.playerVehicleId = null;
          });
          ctx.emit('player', { vehicleId: null });
          return { playerVehicleId: null };
        }
        if (typeof vehicleId !== 'string') fail(ERROR_CODES.VEHICLE_ARG, 'vehicleId must be a string or null');
        requireVehicle(ctx.state, args);
        ctx.mutate((s) => {
          s.playerVehicleId = vehicleId;
        });
        ctx.emit('player', { vehicleId });
        return { playerVehicleId: vehicleId };
      },
    },
    'vehicle.repairVehicle': {
      kind: 'write',
      description: 'Repair a vehicle to full health, fuel 100 and state normal.',
      args: ['vehicleId'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        ctx.mutate((s) => {
          const target = s.vehicles[v.id];
          target.health = target.maxHealth;
          target.fuel = 100;
          target.state = 'normal';
        });
        const updated = ctx.state.vehicles[v.id];
        ctx.emit('damage', { vehicleId: v.id, repaired: true, health: updated.health, fuel: updated.fuel, state: updated.state });
        return { vehicleId: v.id, health: updated.health, maxHealth: updated.maxHealth, fuel: updated.fuel, state: updated.state };
      },
    },
    'vehicle.setDoor': {
      kind: 'write',
      description: 'Open or close a vehicle door/panel (fl, fr, rl, rr, hood, trunk).',
      args: ['vehicleId', 'door', 'open'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        if (!DOORS.includes(args.door)) fail(ERROR_CODES.VEHICLE_ARG, `door must be one of ${DOORS.join('|')}`);
        if (typeof args.open !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'open must be boolean');
        ctx.mutate((s) => {
          s.vehicles[v.id].doors[args.door] = args.open;
        });
        const doors = { ...ctx.state.vehicles[v.id].doors };
        ctx.emit('door', { vehicleId: v.id, door: args.door, open: args.open });
        return { vehicleId: v.id, door: args.door, open: args.open, doors };
      },
    },
    'vehicle.setRadio': {
      kind: 'write',
      description: 'Set the simulated radio station (string 1..64 chars) or turn it off with null.',
      args: ['vehicleId', 'station'],
      handler: (ctx, args = {}) => {
        const v = requireVehicle(ctx.state, args);
        const station = args.station === undefined ? null : args.station;
        if (station !== null && !isStr(station, 1, 64)) fail(ERROR_CODES.VEHICLE_ARG, 'station must be a string of 1..64 chars or null');
        ctx.mutate((s) => {
          s.vehicles[v.id].radio = station;
        });
        ctx.emit('radio', { vehicleId: v.id, station });
        return { vehicleId: v.id, station, radio: ctx.state.vehicles[v.id].radio };
      },
    },
    'vehicle.resetVehicles': {
      kind: 'write',
      description: 'Clear all vehicles, order, player vehicle selection, counters and id sequence.',
      handler: (ctx) => {
        ctx.mutate((s) => {
          s.vehicles = {};
          s.order = [];
          s.playerVehicleId = null;
          s.nextId = 1;
          s.stats = { spawned: 0, despawned: 0, steps: 0 };
        });
        ctx.emit('reset', { vehicles: 0 });
        return { cleared: true, vehicles: 0, order: [], playerVehicleId: null, nextId: 1 };
      },
    },
    'vehicle.applyDeliveryCondition': {
      kind: 'write',
      description: 'Apply a validated delivery condition to a vehicle: health, state and damage metadata.',
      args: ['vehicle_id', 'condition'],
      handler: (ctx, args = {}) => {
        const v = requireVehicleFromArgs(ctx.state, args);
        const condition = args.condition;
        if (!isPlainObject(condition)) fail(ERROR_CODES.VEHICLE_ARG, 'condition must be a plain object');
        const healthPercent = condition.health_percent;
        if (!isFiniteNumber(healthPercent) || healthPercent < 0 || healthPercent > 100) fail(ERROR_CODES.VEHICLE_ARG, 'condition.health_percent must be a number in 0..100');
        let damagePercent = condition.damage_percent;
        if (damagePercent === undefined) damagePercent = 100 - healthPercent;
        if (!isFiniteNumber(damagePercent) || damagePercent < 0 || damagePercent > 100) fail(ERROR_CODES.VEHICLE_ARG, 'condition.damage_percent must be a number in 0..100');
        const exterior = condition.exterior_condition;
        if (!isStr(exterior, 1, 32)) fail(ERROR_CODES.VEHICLE_ARG, 'condition.exterior_condition must be a string of 1..32 chars');
        let cosmetic = [];
        if (condition.cosmetic_damage !== undefined) {
          if (!Array.isArray(condition.cosmetic_damage) || condition.cosmetic_damage.length > 16) {
            fail(ERROR_CODES.VEHICLE_ARG, 'condition.cosmetic_damage must be an array of at most 16 strings');
          }
          cosmetic = condition.cosmetic_damage.map((item, index) => {
            if (!isStr(item, 1, 32)) fail(ERROR_CODES.VEHICLE_ARG, `condition.cosmetic_damage[${index}] must be a string of 1..32 chars`);
            return item;
          });
        }
        let bait = false;
        if (condition.bait !== undefined) {
          if (typeof condition.bait !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'condition.bait must be boolean');
          bait = condition.bait;
        }
        let listedHealth = healthPercent;
        if (condition.listed_health_percent !== undefined) {
          if (!isFiniteNumber(condition.listed_health_percent) || condition.listed_health_percent < 0 || condition.listed_health_percent > 100) {
            fail(ERROR_CODES.VEHICLE_ARG, 'condition.listed_health_percent must be a number in 0..100');
          }
          listedHealth = condition.listed_health_percent;
        }
        let looksGood = true;
        if (condition.looks_good_on_listing !== undefined) {
          if (typeof condition.looks_good_on_listing !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'condition.looks_good_on_listing must be boolean');
          looksGood = condition.looks_good_on_listing;
        }
        let out = null;
        ctx.mutate((s) => {
          const target = s.vehicles[v.id];
          const health = Math.max(0, Math.min(target.maxHealth, Math.round((target.maxHealth * healthPercent) / 100)));
          target.health = health;
          target.state = health <= 0 ? 'destroyed' : 'normal';
          target.damage = {
            health_percent: healthPercent,
            damage_percent: damagePercent,
            exterior_condition: exterior,
            cosmetic_damage: [...cosmetic],
            bait,
            listed_health_percent: listedHealth,
            looks_good_on_listing: looksGood,
            condition_rolled: true,
          };
          out = {
            vehicle_id: target.id,
            health: target.health,
            max_health: target.maxHealth,
            ...structuredClone(target.damage),
          };
        });
        ctx.emit('condition', { vehicleId: v.id, health: out.health, state: ctx.state.vehicles[v.id].state, bait: out.bait, exterior_condition: out.exterior_condition });
        return out;
      },
    },
    'vehicle.setLocked': {
      kind: 'write',
      description: 'Lock or unlock a vehicle.',
      args: ['vehicle_id', 'locked'],
      handler: (ctx, args = {}) => {
        const v = requireVehicleFromArgs(ctx.state, args);
        if (typeof args.locked !== 'boolean') fail(ERROR_CODES.VEHICLE_ARG, 'locked must be boolean');
        ctx.mutate((s) => {
          s.vehicles[v.id].locked = args.locked;
        });
        ctx.emit('lock', { vehicleId: v.id, locked: args.locked });
        return { vehicle_id: v.id, locked: args.locked };
      },
    },
  };

  const hooks = {
    'vehicle.speedCap': {
      type: 'function_hook',
      target: 'vehicle.getTelemetry',
      description: 'Clamp telemetry speedKmh to params.cap (default 30 km/h).',
      handler: (ctx, args, params = {}) => {
        const base = ctx.kernel.getHandler('vehicle.getTelemetry').fn(ctx, args);
        return {
          ...base,
          speedKmh: Math.min(base.speedKmh, params.cap ?? 30),
          hook: 'vehicle.speedCap',
        };
      },
    },
  };

  return {
    meta,
    initialState: () => ({
      vehicles: {},
      order: [],
      playerVehicleId: null,
      nextId: 1,
      stats: { spawned: 0, despawned: 0, steps: 0 },
    }),
    config: {
      maxVehicles: 16,
      maxSpeedKmh: 220,
      controlResponse: 1.0,
      fuelBurnPerSec: 0.05,
      stepMaxMs: 1000,
      maxMods: 16,
      deliveryBaitChance: 0.01,
      listingMinHealthPercent: 90,
      baitHealthPercent: 20,
    },
    memoryRegions: [
      { id: MEMORY_REGION, name: 'Vehicle physics config (maxVehicles, gravity, reserved, reserved)', baseAddress: 0x7ff600400000, hex: '10000000620000000000000000000000' },
    ],
    vtables: {
      [DISPATCH_SLOT]: 0x7ff600401000,
    },
    methods,
    hooks,
  };
}
