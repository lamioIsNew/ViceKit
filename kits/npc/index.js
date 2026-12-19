import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

export const meta = {
  name: 'npc',
  version: '0.1.0',
  description: 'Simulated NPC crowd state, behaviours, paths, relationships and events. No real game, navmesh or animation APIs are ever touched.',
  permissions: { read: 'npc.read', write: 'npc.write' },
  errorCodes: [
    ERROR_CODES.NPC_ARG,
    ERROR_CODES.NPC_NOT_FOUND,
    ERROR_CODES.NPC_STATE,
    ERROR_CODES.NPC_LIMIT,
    ERROR_CODES.NPC_PATH,
  ],
  probePoints: ['npc.spawn', 'npc.despawn', 'npc.behavior', 'npc.relationship', 'npc.path', 'npc.event', 'npc.damage', 'npc.advance'],
  hotpatchCandidates: [
    { id: 'npc.maxNpcs', patch_type: 'config_hot', target: { kit: 'npc', key: 'maxNpcs' }, description: 'Change the simulated crowd population cap.' },
    { id: 'npc.speedScale', patch_type: 'function_hook', target: { kit: 'npc', method: 'npc.advanceNpc', hook: 'npc.speedScale' }, description: 'Scale NPC advance dtMs with a function hook.' },
    { id: 'npc.limitsMemory', patch_type: 'memory_bytes', target: { kit: 'npc', region: 'npc.limits.config', offset: 0 }, description: 'Patch the backing maxNpcs word in runtime memory.' },
    { id: 'npc.behaviorDispatch', patch_type: 'vtable', target: { kit: 'npc', slot: 'npc.behavior.dispatch' }, description: 'Swap the NPC behaviour dispatch vtable pointer.' },
    { id: 'npc.getStateIntercept', patch_type: 'api_intercept', target: { kit: 'npc', method: 'npc.getState' }, description: 'Intercept NPC state reads to tag the result.' },
  ],
};

const BEHAVIORS = ['idle', 'wander', 'patrol', 'follow', 'flee', 'combat', 'talk', 'scripted'];
const GROUPS = ['civilian', 'gang', 'police', 'friend'];
const EVENTS = ['greet', 'provoke', 'calm', 'alarm', 'talk_start', 'talk_end', 'combat_start', 'flee_start', 'scripted_start'];
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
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
function clone(v) {
  return structuredClone(v);
}
function nowIso(ctx) {
  return typeof ctx.kernel.clock === 'function' ? ctx.kernel.clock().toISOString() : new Date().toISOString();
}
function parseVec(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (!isFiniteNumber(v.x) || !isFiniteNumber(v.y) || !isFiniteNumber(v.z)) return null;
  return { x: v.x, y: v.y, z: v.z };
}
function validatePath(path, { allowEmpty }) {
  if (!Array.isArray(path)) fail(ERROR_CODES.NPC_PATH, 'path must be an array of waypoints');
  if ((!allowEmpty && path.length < 1) || path.length > 64) {
    fail(ERROR_CODES.NPC_PATH, allowEmpty ? 'path must contain at most 64 waypoints' : 'path must contain 1..64 waypoints', { length: path.length });
  }
  const out = [];
  for (let i = 0; i < path.length; i += 1) {
    const p = parseVec(path[i]);
    if (!p) fail(ERROR_CODES.NPC_PATH, `path waypoint ${i} must have finite x, y, z`, { index: i });
    out.push(p);
  }
  return out;
}
function validateRelationship(input) {
  if (input === undefined) return { value: 0, group: 'civilian', hostile: false };
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(ERROR_CODES.NPC_ARG, 'relationship must be an object');
  const out = { value: 0, group: 'civilian', hostile: false };
  if (input.value !== undefined) {
    if (!Number.isInteger(input.value) || input.value < -100 || input.value > 100) {
      fail(ERROR_CODES.NPC_ARG, 'relationship.value must be an integer in -100..100');
    }
    out.value = input.value;
  }
  if (input.group !== undefined) {
    if (!GROUPS.includes(input.group)) fail(ERROR_CODES.NPC_ARG, `relationship.group must be one of ${GROUPS.join('|')}`);
    out.group = input.group;
  }
  if (input.hostile !== undefined) {
    if (typeof input.hostile !== 'boolean') fail(ERROR_CODES.NPC_ARG, 'relationship.hostile must be boolean');
    out.hostile = input.hostile;
  }
  return out;
}
function stateForBehavior(behavior, pathLength, { followNeedsPath = false } = {}) {
  switch (behavior) {
    case 'idle':
      return 'idle';
    case 'wander':
    case 'patrol':
      return pathLength > 0 ? 'walk' : 'idle';
    case 'follow':
      return followNeedsPath ? (pathLength > 0 ? 'walk' : 'idle') : 'walk';
    case 'flee':
      return 'flee';
    case 'combat':
      return 'combat';
    case 'talk':
      return 'talk';
    case 'scripted':
      return 'scripted';
    default:
      return 'idle';
  }
}
function requireNpc(s, npcId) {
  if (typeof npcId !== 'string' || !hasOwn(s.npcs, npcId)) fail(ERROR_CODES.NPC_NOT_FOUND, `npc not found: ${String(npcId)}`, { npcId });
  return s.npcs[npcId];
}
function behaviorDispatch(ctx) {
  const pointer = ctx.kernel.getVtable('npc.behavior.dispatch').pointer;
  return pointer === 0x7ff600701100 ? 'alternate' : 'default';
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'npc.getState': {
      kind: 'read',
      description: 'Return the complete simulated NPC state, stats, resource version and behaviour dispatch mode.',
      handler: (ctx) => ({
        ...clone(ctx.state),
        behaviorDispatch: behaviorDispatch(ctx),
        resource_version: ctx.version,
        profile: ctx.kernel.profile,
      }),
    },
    'npc.listNpcs': {
      kind: 'read',
      description: 'List spawned NPCs in spawn order.',
      handler: (ctx) => {
        const s = ctx.state;
        return {
          count: s.order.length,
          order: [...s.order],
          npcs: s.order.map((id) => clone(s.npcs[id])),
        };
      },
    },
    'npc.getNpc': {
      kind: 'read',
      description: 'Return a single NPC by id.',
      args: ['npcId'],
      handler: (ctx, args = {}) => clone(requireNpc(ctx.state, args.npcId)),
    },
    'npc.getEvents': {
      kind: 'read',
      description: 'Return the most recent NPC events (newest last), default 50.',
      args: ['limit?'],
      handler: (ctx, args = {}) => {
        const maxEvents = ctx.cfg('maxEvents');
        let limit = 50;
        if (args.limit !== undefined) {
          if (!Number.isInteger(args.limit) || args.limit < 0 || args.limit > maxEvents) {
            fail(ERROR_CODES.NPC_ARG, `limit must be an integer in 0..${maxEvents}`);
          }
          limit = args.limit;
        }
        const events = limit === 0 ? [] : ctx.state.events.slice(-limit);
        return { count: events.length, events: clone(events) };
      },
    },
    'npc.getRuntimeMemory': {
      kind: 'read',
      description: 'Read the simulated NPC limits memory region.',
      handler: (ctx) => {
        const region = ctx.kernel.readMemory('npc.limits.config');
        const maxNpcs = region.readUInt32LE(0);
        const defaultSpeedCm = region.readUInt32LE(4);
        const maxEvents = region.readUInt32LE(8);
        return { maxNpcs, defaultSpeedCm, maxEvents, hex: region.toString('hex') };
      },
    },

    // ------------------------------------------------------------------- writes
    'npc.spawnNpc': {
      kind: 'write',
      description: 'Spawn a simulated NPC with optional explicit id, position, relationship, behaviour, speed, health and path.',
      args: ['npcId?', 'model', 'role?', 'position?', 'relationship?', 'behavior?', 'speed?', 'health?', 'path?'],
      handler: (ctx, args = {}) => {
        const maxHealth = ctx.cfg('maxHealth');
        let explicitId = null;
        if (args.npcId !== undefined) {
          if (typeof args.npcId !== 'string' || !ID_PATTERN.test(args.npcId) || RESERVED_IDS.has(args.npcId)) {
            fail(ERROR_CODES.NPC_ARG, 'npcId must match /^[A-Za-z0-9_-]{1,32}$/ and must not be a reserved property name');
          }
          explicitId = args.npcId;
        }
        if (!isStr(args.model, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'model must be a string of 1..64 chars');
        const role = args.role === undefined ? 'civilian' : args.role;
        if (!isStr(role, 1, 32)) fail(ERROR_CODES.NPC_ARG, 'role must be a string of 1..32 chars');
        const position = args.position === undefined ? { x: 0, y: 0, z: 0 } : parseVec(args.position);
        if (!position) fail(ERROR_CODES.NPC_ARG, 'position must be an object with finite x, y, z');
        const relationship = validateRelationship(args.relationship);
        const behavior = args.behavior === undefined ? 'idle' : args.behavior;
        if (!BEHAVIORS.includes(behavior)) fail(ERROR_CODES.NPC_ARG, `behavior must be one of ${BEHAVIORS.join('|')}`);
        const speed = args.speed === undefined ? ctx.cfg('defaultSpeed') : args.speed;
        if (!isFiniteNumber(speed) || speed < 0.1 || speed > 10) fail(ERROR_CODES.NPC_ARG, 'speed must be a number in 0.1..10');
        const health = args.health === undefined ? maxHealth : args.health;
        if (!isFiniteNumber(health) || health < 1 || health > maxHealth) fail(ERROR_CODES.NPC_ARG, `health must be a number in 1..${maxHealth}`);
        let path = [];
        if (args.path !== undefined) path = validatePath(args.path, { allowEmpty: true });
        if (behavior === 'patrol' && path.length === 0) fail(ERROR_CODES.NPC_PATH, 'patrol behavior requires a non-empty path');

        if (explicitId !== null && hasOwn(ctx.state.npcs, explicitId)) {
          fail(ERROR_CODES.NPC_STATE, `npc already exists: ${explicitId}`, { npcId: explicitId });
        }
        const limit = ctx.cfg('maxNpcs');
        if (ctx.state.order.length >= limit) {
          fail(ERROR_CODES.NPC_LIMIT, `npc limit reached (${limit})`, { limit, count: ctx.state.order.length });
        }

        let created = null;
        const at = nowIso(ctx);
        const next = ctx.mutate((s) => {
          const id = explicitId !== null ? explicitId : `npc_${s.nextNpcId++}`;
          const npc = {
            id,
            model: args.model,
            role,
            position: { ...position },
            rotation: { yaw: 0 },
            health,
            maxHealth,
            state: stateForBehavior(behavior, path.length, { followNeedsPath: true }),
            behavior,
            relationship: { ...relationship },
            path: path.map((p) => ({ ...p })),
            pathIndex: 0,
            speed,
            loop: false,
            waitUntilMs: null,
            spawnedAt: at,
            lastEvent: null,
          };
          s.npcs[id] = npc;
          s.order.push(id);
          s.stats.spawned += 1;
          created = clone(npc);
        });
        ctx.emit('spawn', { npcId: created.id, model: created.model, behavior: created.behavior, state: created.state, count: next.order.length });
        return created;
      },
    },
    'npc.despawnNpc': {
      kind: 'write',
      description: 'Remove a simulated NPC.',
      args: ['npcId'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        requireNpc(ctx.state, npcId);
        let remaining = 0;
        ctx.mutate((s) => {
          delete s.npcs[npcId];
          s.order = s.order.filter((id) => id !== npcId);
          s.stats.despawned += 1;
          remaining = s.order.length;
        });
        ctx.emit('despawn', { npcId, remaining });
        return { npcId, despawned: true, remaining };
      },
    },
    'npc.setBehavior': {
      kind: 'write',
      description: 'Set an NPC behaviour and derive its matching state.',
      args: ['npcId', 'behavior'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (npc.state === 'dead') fail(ERROR_CODES.NPC_STATE, `npc is dead: ${String(npcId)}`, { npcId });
        if (!BEHAVIORS.includes(args.behavior)) fail(ERROR_CODES.NPC_ARG, `behavior must be one of ${BEHAVIORS.join('|')}`);
        if (args.behavior === 'patrol' && npc.path.length === 0) fail(ERROR_CODES.NPC_PATH, 'patrol behavior requires a non-empty path', { npcId });
        let out = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          n.behavior = args.behavior;
          n.state = stateForBehavior(args.behavior, n.path.length);
          out = { npcId, behavior: n.behavior, state: n.state };
        });
        ctx.emit('behavior', { npcId, behavior: out.behavior, state: out.state });
        return out;
      },
    },
    'npc.setRelationship': {
      kind: 'write',
      description: 'Update NPC relationship value (-100..100), group or hostile flag.',
      args: ['npcId', 'value?', 'group?', 'hostile?'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        requireNpc(ctx.state, npcId);
        if (args.value !== undefined && (!Number.isInteger(args.value) || args.value < -100 || args.value > 100)) {
          fail(ERROR_CODES.NPC_ARG, 'value must be an integer in -100..100');
        }
        if (args.group !== undefined && !GROUPS.includes(args.group)) fail(ERROR_CODES.NPC_ARG, `group must be one of ${GROUPS.join('|')}`);
        if (args.hostile !== undefined && typeof args.hostile !== 'boolean') fail(ERROR_CODES.NPC_ARG, 'hostile must be boolean');
        let relationship = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          if (args.value !== undefined) n.relationship.value = args.value;
          if (args.group !== undefined) n.relationship.group = args.group;
          if (args.hostile !== undefined) n.relationship.hostile = args.hostile;
          relationship = { ...n.relationship };
        });
        ctx.emit('relationship', { npcId, relationship });
        return relationship;
      },
    },
    'npc.setPath': {
      kind: 'write',
      description: 'Assign a waypoint path (1..64 waypoints) and optional loop flag to an NPC.',
      args: ['npcId', 'waypoints', 'loop?'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (npc.state === 'dead') fail(ERROR_CODES.NPC_STATE, `npc is dead: ${String(npcId)}`, { npcId });
        const waypoints = validatePath(args.waypoints, { allowEmpty: false });
        if (args.loop !== undefined && typeof args.loop !== 'boolean') fail(ERROR_CODES.NPC_ARG, 'loop must be boolean');
        const loop = args.loop === undefined ? false : args.loop;
        let out = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          n.path = waypoints.map((p) => ({ ...p }));
          n.pathIndex = 0;
          n.loop = loop;
          n.state = 'walk';
          out = { npcId, path: n.path.map((p) => ({ ...p })), pathIndex: n.pathIndex, loop: n.loop, state: n.state };
        });
        ctx.emit('path', { npcId, length: out.path.length, loop: out.loop, state: out.state });
        return out;
      },
    },
    'npc.advanceNpc': {
      kind: 'write',
      description: 'Advance one NPC simulation step by dtMs (0..1000 ms): follow path, flee, face in combat or stay idle.',
      args: ['npcId', 'dtMs'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (!isFiniteNumber(args.dtMs) || args.dtMs < 0 || args.dtMs > 1000) {
          fail(ERROR_CODES.NPC_ARG, 'dtMs must be a number in 0..1000');
        }
        if (npc.state === 'dead') {
          return { npcId, moved: false, state: 'dead', pathIndex: npc.pathIndex, position: { ...npc.position } };
        }
        const dtMs = args.dtMs;
        const pathSpeed = ctx.cfg('pathSpeed');
        let result = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          const before = { x: n.position.x, y: n.position.y, z: n.position.z };
          const beforeIndex = n.pathIndex;
          const beforePathLen = n.path.length;
          const step = n.speed * pathSpeed * (dtMs / 1000);
          let progressed = false;

          if (n.behavior === 'flee' || n.state === 'flee') {
            const len = Math.hypot(n.position.x, n.position.y, n.position.z);
            const dir = len > 0 ? { x: n.position.x / len, y: n.position.y / len, z: n.position.z / len } : { x: 1, y: 0, z: 0 };
            n.position = {
              x: n.position.x + dir.x * step,
              y: n.position.y + dir.y * step,
              z: n.position.z + dir.z * step,
            };
          } else if (n.path.length > 0 && (['patrol', 'wander', 'follow', 'scripted'].includes(n.behavior) || n.state === 'walk')) {
            if (n.pathIndex >= n.path.length) n.pathIndex = 0;
            const target = n.path[n.pathIndex];
            const dx = target.x - n.position.x;
            const dy = target.y - n.position.y;
            const dz = target.z - n.position.z;
            const dist = Math.hypot(dx, dy, dz);
            if (dist > 0) n.rotation = { yaw: (Math.atan2(dx, dz) * 180) / Math.PI };
            if (dist <= step + 0.001) {
              n.position = { x: target.x, y: target.y, z: target.z };
              n.pathIndex += 1;
              if (n.pathIndex >= n.path.length) {
                if (n.loop) {
                  n.pathIndex = 0;
                } else {
                  n.path = [];
                  n.pathIndex = 0;
                  n.state = n.behavior === 'talk' ? 'talk' : 'idle';
                  progressed = true;
                }
              }
            } else {
              const f = step / dist;
              n.position = {
                x: n.position.x + dx * f,
                y: n.position.y + dy * f,
                z: n.position.z + dz * f,
              };
            }
          } else if (n.behavior === 'combat') {
            const dx = 0 - n.position.x;
            const dz = 0 - n.position.z;
            if (Math.hypot(dx, dz) > 0) n.rotation = { yaw: (Math.atan2(dx, dz) * 180) / Math.PI };
          }

          const moved =
            progressed ||
            beforeIndex !== n.pathIndex ||
            beforePathLen !== n.path.length ||
            before.x !== n.position.x ||
            before.y !== n.position.y ||
            before.z !== n.position.z;
          result = {
            npcId,
            moved,
            state: n.state,
            behavior: n.behavior,
            position: { ...n.position },
            pathIndex: n.pathIndex,
            path: n.path.map((p) => ({ ...p })),
          };
        });
        ctx.emit('advance', { npcId, moved: result.moved, state: result.state, behavior: result.behavior });
        return result;
      },
    },
    'npc.triggerEvent': {
      kind: 'write',
      description: 'Trigger a simulated NPC event (greet, provoke, calm, alarm, talk_start, talk_end, combat_start, flee_start, scripted_start).',
      args: ['npcId', 'event', 'data?'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (npc.state === 'dead') fail(ERROR_CODES.NPC_STATE, `npc is dead: ${String(npcId)}`, { npcId });
        const event = args.event;
        if (!EVENTS.includes(event)) fail(ERROR_CODES.NPC_ARG, `unknown event: ${String(event)}`, { allowed: EVENTS });
        const maxEvents = ctx.cfg('maxEvents');
        const at = nowIso(ctx);
        let out = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          const r = n.relationship;
          switch (event) {
            case 'greet':
              r.value = Math.min(100, r.value + 5);
              break;
            case 'provoke':
              r.value = Math.max(-100, r.value - 15);
              r.hostile = true;
              break;
            case 'calm':
              r.value = Math.min(100, r.value + 10);
              if (r.value >= -20) r.hostile = false;
              break;
            case 'alarm':
              r.value = Math.max(-100, r.value - 20);
              r.hostile = true;
              break;
            case 'talk_start':
              n.behavior = 'talk';
              n.state = 'talk';
              break;
            case 'talk_end':
              if (n.behavior === 'talk') {
                n.behavior = 'idle';
                n.state = 'idle';
              }
              break;
            case 'combat_start':
              n.behavior = 'combat';
              n.state = 'combat';
              r.hostile = true;
              break;
            case 'flee_start':
              n.behavior = 'flee';
              n.state = 'flee';
              break;
            case 'scripted_start':
              n.behavior = 'scripted';
              n.state = 'scripted';
              break;
            default:
              fail(ERROR_CODES.NPC_ARG, `unknown event: ${String(event)}`);
          }
          const seq = ++s.eventSeq;
          const ev = { seq, event, npcId, at, data: args.data ?? {} };
          s.events.push(ev);
          if (s.events.length > maxEvents) s.events = s.events.slice(s.events.length - maxEvents);
          n.lastEvent = event;
          s.stats.events += 1;
          out = {
            npcId,
            event,
            npc: { id: n.id, state: n.state, behavior: n.behavior, relationship: { ...n.relationship } },
            seq,
          };
        });
        ctx.emit('event', { npcId, event, seq: out.seq });
        return out;
      },
    },
    'npc.damageNpc': {
      kind: 'write',
      description: 'Apply damage to an NPC; lethal damage kills it, non-lethal damage makes idle-like NPCs flee.',
      args: ['npcId', 'amount'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (npc.state === 'dead') fail(ERROR_CODES.NPC_STATE, `npc is dead: ${String(npcId)}`, { npcId });
        if (!isFiniteNumber(args.amount) || args.amount < 0 || args.amount > 1000) {
          fail(ERROR_CODES.NPC_ARG, 'amount must be a number in 0..1000');
        }
        let out = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          n.health = Math.max(0, n.health - args.amount);
          s.stats.damaged += 1;
          if (n.health === 0) {
            n.state = 'dead';
            n.behavior = 'idle';
            n.path = [];
            n.pathIndex = 0;
          } else if (['idle', 'wander', 'patrol', 'follow', 'talk'].includes(n.behavior)) {
            n.behavior = 'flee';
            n.state = 'flee';
            n.relationship.hostile = true;
            n.relationship.value = Math.max(-100, n.relationship.value - 20);
          }
          out = { npcId, health: n.health, state: n.state, behavior: n.behavior };
        });
        ctx.emit('damage', { npcId, amount: args.amount, health: out.health, state: out.state, behavior: out.behavior });
        return out;
      },
    },
    'npc.reviveNpc': {
      kind: 'write',
      description: 'Revive a dead NPC with optional health (default 50).',
      args: ['npcId', 'health?'],
      handler: (ctx, args = {}) => {
        const npcId = args.npcId;
        const npc = requireNpc(ctx.state, npcId);
        if (npc.state !== 'dead') fail(ERROR_CODES.NPC_STATE, `npc is not dead: ${String(npcId)}`, { npcId, state: npc.state });
        const maxHealth = ctx.cfg('maxHealth');
        const health = args.health === undefined ? 50 : args.health;
        if (!isFiniteNumber(health) || health < 1 || health > maxHealth) {
          fail(ERROR_CODES.NPC_ARG, `health must be a number in 1..${maxHealth}`);
        }
        let out = null;
        ctx.mutate((s) => {
          const n = s.npcs[npcId];
          n.state = 'idle';
          n.behavior = 'idle';
          n.health = health;
          out = { npcId, state: n.state, behavior: n.behavior, health: n.health };
        });
        ctx.emit('behavior', { npcId, behavior: out.behavior, state: out.state, revived: true });
        return out;
      },
    },
    'npc.clearAllNpcs': {
      kind: 'write',
      description: 'Despawn every simulated NPC.',
      handler: (ctx) => {
        let removed = 0;
        ctx.mutate((s) => {
          removed = s.order.length;
          s.npcs = {};
          s.order = [];
        });
        ctx.emit('despawn', { cleared: removed });
        return { removed };
      },
    },
  };

  const hooks = {
    'npc.speedScale': {
      type: 'function_hook',
      target: 'npc.advanceNpc',
      description: 'Scale NPC advance dtMs by params.scale (default 0.5).',
      handler: (ctx, args, params, _meta) => {
        const base = ctx.kernel.getHandler('npc.advanceNpc').fn;
        const scale = typeof params.scale === 'number' ? params.scale : 0.5;
        return { ...base(ctx, { ...args, dtMs: (Number(args.dtMs) || 0) * scale }), hook: 'npc.speedScale' };
      },
    },
  };

  return {
    meta,
    initialState: () => ({
      npcs: {},
      order: [],
      nextNpcId: 1,
      eventSeq: 0,
      events: [],
      stats: { spawned: 0, despawned: 0, events: 0, damaged: 0 },
    }),
    config: {
      maxNpcs: 16,
      pathSpeed: 1.0,
      relationshipDecay: 0.0,
      maxEvents: 100,
      defaultSpeed: 1.4,
      maxHealth: 100,
    },
    memoryRegions: [
      {
        id: 'npc.limits.config',
        name: 'NPC limits config (maxNpcs, defaultSpeedCm, maxEvents, reserved)',
        baseAddress: 0x7ff600700000,
        hex: '100000008c0000006400000000000000',
      },
    ],
    vtables: {
      'npc.behavior.dispatch': 0x7ff600701000,
    },
    methods,
    hooks,
  };
}
