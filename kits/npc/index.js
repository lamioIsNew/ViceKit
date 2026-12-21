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
    ERROR_CODES.NPC_HANDOVER ?? 'VK_E_NPC_HANDOVER',
    ERROR_CODES.NPC_EXPIRED ?? 'VK_E_NPC_EXPIRED',
    ERROR_CODES.NPC_NOT_NEAR ?? 'VK_E_NPC_NOT_NEAR',
  ],
  probePoints: ['npc.spawn', 'npc.despawn', 'npc.behavior', 'npc.relationship', 'npc.path', 'npc.event', 'npc.damage', 'npc.advance', 'npc.handover'],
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

// ----------------------------------------------------------- handover helpers
const ERR_NPC_HANDOVER = ERROR_CODES.NPC_HANDOVER ?? 'VK_E_NPC_HANDOVER';
const ERR_NPC_EXPIRED = ERROR_CODES.NPC_EXPIRED ?? 'VK_E_NPC_EXPIRED';
const ERR_NPC_NOT_NEAR = ERROR_CODES.NPC_NOT_NEAR ?? 'VK_E_NPC_NOT_NEAR';
const HANDOVER_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const HANDOVER_KINDS = ['vehicle', 'weapon', 'ammo', 'armor', 'general'];
const HANDOVER_STATUSES = ['scheduled', 'npc_spawned', 'awaiting_choice', 'unattended', 'accepted', 'completed', 'declined', 'cancelled', 'expired'];
const HANDOVER_EXPIRABLE = ['scheduled', 'npc_spawned', 'awaiting_choice', 'unattended', 'accepted'];
const HANDOVER_CLOSED = ['completed', 'declined', 'cancelled', 'expired'];
const HANDOVER_ENDED = ['completed', 'declined', 'cancelled'];
const PAYMENT_METHODS = ['buckme', 'cash'];
const HANDOVER_EXPIRED_REASON = 'expired_one_game_day';

export const WEAPON_HANDOVER_LINE = 'Bro, please keep your mouth shut. I nearly lost my life getting this piece of shit out of here. Will you?';
const VEHICLE_HANDOVER_LINE = "Here are your keys. Registration's handled. Pleasure doing business.";
const OTHER_HANDOVER_LINE = "Delivery's all yours. Keep it quiet.";
const WEAPON_HANDOVER_OPTIONS = [
  { id: 'accept', label: 'Accept', key: 'SPACE' },
  { id: 'decline', label: 'Decline', key: 'R' },
];

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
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
function roll01(seed) {
  return mulberry32(seed)();
}
function handoverSeedFromId(seq) {
  return (Math.imul(seq >>> 0, 2654435761) ^ 0x9e3779b9) >>> 0;
}
function pickArg(args, ...keys) {
  for (const key of keys) {
    if (args && args[key] !== undefined) return args[key];
  }
  return undefined;
}
function requireHandover(state, handoverId) {
  if (typeof handoverId !== 'string' || !hasOwn(state.handovers, handoverId)) {
    fail(ERROR_CODES.NPC_NOT_FOUND, `handover not found: ${String(handoverId)}`, { handover_id: handoverId ?? null });
  }
  return state.handovers[handoverId];
}
function handoverExpiredAt(h, gameTimeSeconds) {
  if (h.status === 'expired' || h.expired_at_s !== null) return true;
  return gameTimeSeconds !== undefined && gameTimeSeconds >= h.expires_at_s;
}
function handoverAvailable(h, expired) {
  return !expired && !['completed', 'declined', 'cancelled', 'expired'].includes(h.status);
}
function cloneHandoverView(h, gameTimeSeconds) {
  const expired = handoverExpiredAt(h, gameTimeSeconds);
  return { ...clone(h), expired, npc_available: handoverAvailable(h, expired) };
}
function defaultHandoverDialogue(kind) {
  if (kind === 'weapon') {
    return { line: WEAPON_HANDOVER_LINE, speaker: 'Courier', options: clone(WEAPON_HANDOVER_OPTIONS) };
  }
  return { line: kind === 'vehicle' ? VEHICLE_HANDOVER_LINE : OTHER_HANDOVER_LINE, speaker: 'Courier', options: [] };
}
function validateHandoverDialogue(input, kind) {
  const base = defaultHandoverDialogue(kind);
  if (input === undefined) return base;
  if (!isPlainObject(input)) fail(ERROR_CODES.NPC_ARG, 'dialogue must be an object');
  const line = input.line === undefined ? base.line : input.line;
  if (!isStr(line, 1, 512)) fail(ERROR_CODES.NPC_ARG, 'dialogue.line must be a string of 1..512 chars');
  const speaker = input.speaker === undefined ? base.speaker : input.speaker;
  if (!isStr(speaker, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'dialogue.speaker must be a string of 1..64 chars');
  let options;
  if (input.options === undefined) {
    options = base.options;
  } else {
    if (!Array.isArray(input.options) || input.options.length > 8) {
      fail(ERROR_CODES.NPC_ARG, 'dialogue.options must be an array of at most 8 options');
    }
    options = input.options.map((opt, index) => {
      if (!isPlainObject(opt)) fail(ERROR_CODES.NPC_ARG, `dialogue.options[${index}] must be an object`);
      if (!isStr(opt.id, 1, 32)) fail(ERROR_CODES.NPC_ARG, `dialogue.options[${index}].id must be a string of 1..32 chars`);
      if (!isStr(opt.label, 1, 64)) fail(ERROR_CODES.NPC_ARG, `dialogue.options[${index}].label must be a string of 1..64 chars`);
      const out = { id: opt.id, label: opt.label };
      if (opt.key !== undefined) {
        if (!isStr(opt.key, 1, 16)) fail(ERROR_CODES.NPC_ARG, `dialogue.options[${index}].key must be a string of 1..16 chars`);
        out.key = opt.key;
      }
      return out;
    });
  }
  return { line, speaker, options };
}
function despawnHandoverNpcState(s, h) {
  if (!h.npc_id || !hasOwn(s.npcs, h.npc_id)) return false;
  const npcId = h.npc_id;
  delete s.npcs[npcId];
  s.order = s.order.filter((id) => id !== npcId);
  s.stats.despawned += 1;
  h.npc_despawned = true;
  return true;
}
function expireHandoverState(s, h, gameTimeSeconds) {
  h.status = 'expired';
  h.expired_at_s = gameTimeSeconds;
  despawnHandoverNpcState(s, h);
  s.stats.handoversExpired += 1;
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
    'npc.listHandovers': {
      kind: 'read',
      description: 'List handover appointments in creation order with computed expiry and NPC availability.',
      args: ['status?', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const s = ctx.state;
        const statusFilter = args.status;
        if (statusFilter !== undefined && !HANDOVER_STATUSES.includes(statusFilter)) {
          fail(ERROR_CODES.NPC_ARG, `status must be one of ${HANDOVER_STATUSES.join('|')}`);
        }
        let gameTime;
        if (args.game_time_s !== undefined) {
          if (!isFiniteNumber(args.game_time_s) || args.game_time_s < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
          gameTime = args.game_time_s;
        }
        const handovers = s.handover_order
          .filter((id) => hasOwn(s.handovers, id))
          .map((id) => cloneHandoverView(s.handovers[id], gameTime))
          .filter((h) => statusFilter === undefined || h.status === statusFilter);
        return { count: handovers.length, handovers };
      },
    },
    'npc.getHandover': {
      kind: 'read',
      description: 'Return one handover appointment with computed expiry and NPC availability.',
      args: ['handover_id', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const handoverId = pickArg(args, 'handover_id', 'handoverId');
        const h = requireHandover(ctx.state, handoverId);
        let gameTime;
        if (args.game_time_s !== undefined) {
          if (!isFiniteNumber(args.game_time_s) || args.game_time_s < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
          gameTime = args.game_time_s;
        }
        return cloneHandoverView(h, gameTime);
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
    'npc.createHandover': {
      kind: 'write',
      description: 'Create a scheduled handover appointment with deterministic appearance roll, dialogue and expiry.',
      args: ['handoverId?', 'orderId?', 'kind', 'itemId', 'displayName?', 'point', 'radius_m?', 'gameTimeSeconds', 'paymentMethod?', 'price?', 'seed?', 'appearance_chance?', 'model?', 'dialogue?', 'metadata?'],
      handler: (ctx, args = {}) => {
        const rawId = pickArg(args, 'handoverId', 'handover_id');
        let handoverId = null;
        if (rawId !== undefined) {
          if (typeof rawId !== 'string' || !HANDOVER_ID_PATTERN.test(rawId) || RESERVED_IDS.has(rawId)) {
            fail(ERROR_CODES.NPC_ARG, 'handoverId must match /^[A-Za-z0-9_-]{1,40}$/ and must not be a reserved property name');
          }
          handoverId = rawId;
        }
        if (handoverId !== null && hasOwn(ctx.state.handovers, handoverId)) {
          fail(ERROR_CODES.NPC_STATE, `handover already exists: ${handoverId}`, { handover_id: handoverId });
        }
        const orderId = pickArg(args, 'orderId', 'order_id');
        if (orderId !== undefined && orderId !== null && !isStr(orderId, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'orderId must be a string of 1..64 chars');
        const kind = args.kind;
        if (!HANDOVER_KINDS.includes(kind)) fail(ERROR_CODES.NPC_ARG, `kind must be one of ${HANDOVER_KINDS.join('|')}`);
        const itemId = pickArg(args, 'itemId', 'item_id');
        if (!isStr(itemId, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'itemId must be a string of 1..64 chars');
        let displayName = pickArg(args, 'displayName', 'display_name');
        if (displayName === undefined) displayName = itemId;
        if (!isStr(displayName, 1, 80)) fail(ERROR_CODES.NPC_ARG, 'displayName must be a string of 1..80 chars');
        const point = parseVec(args.point);
        if (!point) fail(ERROR_CODES.NPC_ARG, 'point must be an object with finite x, y, z');
        let pointLabel = null;
        if (args.point.label !== undefined) {
          if (!isStr(args.point.label, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'point.label must be a string of 1..64 chars');
          pointLabel = args.point.label;
        }
        let radiusM = ctx.cfg('handoverInteractRadiusM');
        if (args.radius_m !== undefined) {
          if (!isFiniteNumber(args.radius_m) || args.radius_m < 1 || args.radius_m > 100) fail(ERROR_CODES.NPC_ARG, 'radius_m must be a number in 1..100');
          radiusM = args.radius_m;
        }
        const gameTime = pickArg(args, 'gameTimeSeconds', 'game_time_s');
        if (!isFiniteNumber(gameTime) || gameTime < 0) fail(ERROR_CODES.NPC_ARG, 'gameTimeSeconds must be a finite number >= 0');
        let paymentMethod = pickArg(args, 'paymentMethod', 'payment_method');
        if (paymentMethod === undefined) paymentMethod = 'buckme';
        if (!PAYMENT_METHODS.includes(paymentMethod)) fail(ERROR_CODES.NPC_ARG, `paymentMethod must be one of ${PAYMENT_METHODS.join('|')}`);
        const price = args.price === undefined ? 0 : args.price;
        if (!isFiniteNumber(price) || price < 0) fail(ERROR_CODES.NPC_ARG, 'price must be a finite number >= 0');
        let seedArg;
        if (args.seed !== undefined) {
          if (!Number.isInteger(args.seed)) fail(ERROR_CODES.NPC_ARG, 'seed must be a finite integer');
          seedArg = args.seed;
        }
        const model = args.model === undefined ? (kind === 'weapon' ? 'handover_dealer' : 'handover_driver') : args.model;
        if (!isStr(model, 1, 64)) fail(ERROR_CODES.NPC_ARG, 'model must be a string of 1..64 chars');
        let appearanceChance = pickArg(args, 'appearance_chance', 'appearanceChance');
        if (appearanceChance === undefined) {
          appearanceChance = kind === 'weapon' ? ctx.cfg('weaponAppearanceChance') : ctx.cfg('npcAppearanceChance');
        } else if (!isFiniteNumber(appearanceChance) || appearanceChance < 0 || appearanceChance > 1) {
          fail(ERROR_CODES.NPC_ARG, 'appearance_chance must be a number in 0..1');
        }
        const dialogue = validateHandoverDialogue(args.dialogue, kind);
        let metadata = {};
        if (args.metadata !== undefined) {
          if (!isPlainObject(args.metadata)) fail(ERROR_CODES.NPC_ARG, 'metadata must be a plain object');
          metadata = clone(args.metadata);
        }
        const limit = ctx.cfg('maxHandovers');
        if (ctx.state.handover_order.length >= limit) {
          fail(ERROR_CODES.NPC_LIMIT, `handover limit reached (${limit})`, { limit, count: ctx.state.handover_order.length });
        }
        const expirySeconds = ctx.cfg('handoverExpirySeconds');
        let created = null;
        ctx.mutate((s) => {
          let id = handoverId;
          if (id === null) {
            while (hasOwn(s.handovers, `handover_${s.nextHandoverId}`)) s.nextHandoverId += 1;
            id = `handover_${s.nextHandoverId}`;
          }
          const seed = seedArg !== undefined ? seedArg : handoverSeedFromId(s.nextHandoverId);
          if (handoverId === null) s.nextHandoverId += 1;
          const rngRoll = roll01(seed);
          const npcWillAppear = rngRoll < appearanceChance;
          const record = {
            id,
            order_id: orderId ?? null,
            kind,
            item_id: itemId,
            display_name: displayName,
            point: { x: point.x, y: point.y, z: point.z, label: pointLabel },
            point_id: null,
            radius_m: radiusM,
            payment_method: paymentMethod,
            price,
            amount_due: paymentMethod === 'cash' ? price : 0,
            status: 'scheduled',
            npc_id: null,
            npc_will_appear: npcWillAppear,
            rng_roll: rngRoll,
            appearance_chance: appearanceChance,
            model,
            created_at_s: gameTime,
            expires_at_s: gameTime + expirySeconds,
            arrived_at_s: null,
            decided_at_s: null,
            completed_at_s: null,
            cancelled_at_s: null,
            expired_at_s: null,
            decision: null,
            npc_despawned: false,
            dialogue: clone(dialogue),
            blocked_attempts: 0,
            metadata,
          };
          s.handovers[id] = record;
          s.handover_order.push(id);
          s.stats.handoversCreated += 1;
          created = { ...clone(record), expired: false, npc_available: true };
        });
        ctx.emit('handover', { action: 'created', handover_id: created.id, kind, status: 'scheduled', npc_will_appear: created.npc_will_appear });
        return created;
      },
    },
    'npc.arriveAtHandover': {
      kind: 'write',
      description: 'Arrive at a handover point: validates proximity and expiry, spawns or withholds the handover NPC and updates status.',
      args: ['handover_id', 'player_position', 'game_time_s', 'illegal_activity?'],
      handler: (ctx, args = {}) => {
        const handoverId = pickArg(args, 'handover_id', 'handoverId');
        const h = requireHandover(ctx.state, handoverId);
        const playerPos = parseVec(pickArg(args, 'player_position', 'playerPosition'));
        if (!playerPos) fail(ERROR_CODES.NPC_ARG, 'player_position must be an object with finite x, y, z');
        const gameTime = pickArg(args, 'game_time_s', 'gameTimeSeconds');
        if (!isFiniteNumber(gameTime) || gameTime < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
        const illegalActivity = Boolean(pickArg(args, 'illegal_activity', 'illegalActivity'));
        if (HANDOVER_ENDED.includes(h.status)) {
          fail(ERROR_CODES.NPC_STATE, `handover is already ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        if (h.status === 'expired') {
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: h.expired_at_s, reason: HANDOVER_EXPIRED_REASON });
        }
        if (gameTime >= h.expires_at_s) {
          ctx.mutate((s) => {
            expireHandoverState(s, s.handovers[handoverId], gameTime);
          });
          ctx.emit('handover', { action: 'expired', handover_id: handoverId, expired_at_s: gameTime });
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: gameTime, reason: HANDOVER_EXPIRED_REASON });
        }
        const distance = Math.hypot(playerPos.x - h.point.x, playerPos.y - h.point.y, playerPos.z - h.point.z);
        if (distance > h.radius_m) {
          fail(ERR_NPC_NOT_NEAR, `player is too far from handover point (${distance}m > ${h.radius_m}m)`, { handover_id: handoverId, distance_m: distance, radius_m: h.radius_m });
        }
        if (['npc_spawned', 'awaiting_choice', 'unattended', 'accepted'].includes(h.status)) {
          const npc = h.npc_id && hasOwn(ctx.state.npcs, h.npc_id) ? clone(ctx.state.npcs[h.npc_id]) : null;
          return {
            handover_id: handoverId,
            appeared: ['npc_spawned', 'awaiting_choice', 'accepted'].includes(h.status),
            status: h.status,
            reason: h.status === 'unattended' ? 'npc_not_available' : null,
            npc_id: h.npc_id ?? null,
            npc,
            dialogue: clone(h.dialogue),
            options: clone(h.dialogue.options ?? []),
            payment_method: h.payment_method,
            amount_due: h.amount_due,
            expires_at_s: h.expires_at_s,
          };
        }
        if (h.kind === 'weapon' && illegalActivity) {
          let attempts = 0;
          ctx.mutate((s) => {
            const t = s.handovers[handoverId];
            t.blocked_attempts += 1;
            attempts = t.blocked_attempts;
          });
          ctx.emit('handover', { action: 'blocked', handover_id: handoverId, kind: h.kind, blocked_attempts: attempts });
          return {
            handover_id: handoverId,
            appeared: false,
            status: 'scheduled',
            reason: 'illegal_activity',
            npc_id: null,
            npc: null,
            dialogue: clone(h.dialogue),
            payment_method: h.payment_method,
            amount_due: h.amount_due,
            expires_at_s: h.expires_at_s,
            blocked_attempts: attempts,
          };
        }
        if (h.npc_will_appear) {
          const maxNpcs = ctx.cfg('maxNpcs');
          if (ctx.state.order.length >= maxNpcs) {
            fail(ERROR_CODES.NPC_LIMIT, `npc limit reached (${maxNpcs})`, { limit: maxNpcs, count: ctx.state.order.length });
          }
          const maxHealth = ctx.cfg('maxHealth');
          const defaultSpeed = ctx.cfg('defaultSpeed');
          const at = nowIso(ctx);
          let spawnResult = null;
          ctx.mutate((s) => {
            const t = s.handovers[handoverId];
            let npcId = `npc_h_${handoverId}`;
            let suffix = 2;
            while (hasOwn(s.npcs, npcId)) {
              npcId = `npc_h_${handoverId}_${suffix}`;
              suffix += 1;
            }
            const npc = {
              id: npcId,
              model: t.model,
              role: t.kind === 'weapon' ? 'dealer' : 'courier',
              position: { x: t.point.x, y: t.point.y, z: t.point.z },
              rotation: { yaw: 0 },
              health: maxHealth,
              maxHealth,
              state: 'talk',
              behavior: 'talk',
              relationship: { value: 5, group: 'civilian', hostile: false },
              path: [],
              pathIndex: 0,
              speed: defaultSpeed,
              loop: false,
              waitUntilMs: null,
              spawnedAt: at,
              lastEvent: null,
            };
            s.npcs[npcId] = npc;
            s.order.push(npcId);
            s.stats.spawned += 1;
            t.npc_id = npcId;
            t.arrived_at_s = gameTime;
            t.status = t.kind === 'weapon' ? 'awaiting_choice' : 'npc_spawned';
            spawnResult = { npc: clone(npc), status: t.status };
          });
          ctx.emit('handover', { action: 'arrived', handover_id: handoverId, status: spawnResult.status, npc_id: spawnResult.npc.id });
          return {
            handover_id: handoverId,
            appeared: true,
            status: spawnResult.status,
            reason: null,
            npc_id: spawnResult.npc.id,
            npc: spawnResult.npc,
            dialogue: clone(h.dialogue),
            options: clone(h.dialogue.options ?? []),
            payment_method: h.payment_method,
            amount_due: h.amount_due,
            expires_at_s: h.expires_at_s,
          };
        }
        ctx.mutate((s) => {
          const t = s.handovers[handoverId];
          t.status = 'unattended';
          t.arrived_at_s = gameTime;
          t.npc_id = null;
        });
        ctx.emit('handover', { action: 'arrived', handover_id: handoverId, status: 'unattended', npc_id: null });
        return {
          handover_id: handoverId,
          appeared: false,
          status: 'unattended',
          reason: 'npc_not_available',
          npc_id: null,
          npc: null,
          dialogue: clone(h.dialogue),
          payment_method: h.payment_method,
          amount_due: h.amount_due,
          expires_at_s: h.expires_at_s,
        };
      },
    },
    'npc.decideHandover': {
      kind: 'write',
      description: 'Accept or decline an awaiting_choice handover, despawning the courier NPC.',
      args: ['handover_id', 'decision', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const handoverId = pickArg(args, 'handover_id', 'handoverId');
        const h = requireHandover(ctx.state, handoverId);
        const decision = args.decision;
        if (!['accept', 'decline'].includes(decision)) fail(ERROR_CODES.NPC_ARG, 'decision must be accept|decline');
        let gameTime;
        const rawTime = pickArg(args, 'game_time_s', 'gameTimeSeconds');
        if (rawTime !== undefined) {
          if (!isFiniteNumber(rawTime) || rawTime < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
          gameTime = rawTime;
        }
        if (HANDOVER_ENDED.includes(h.status)) {
          fail(ERROR_CODES.NPC_STATE, `handover is already ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        if (h.status === 'expired') {
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: h.expired_at_s, reason: HANDOVER_EXPIRED_REASON });
        }
        if (h.status !== 'awaiting_choice') {
          fail(ERROR_CODES.NPC_STATE, `handover is not awaiting a decision: ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        if (gameTime !== undefined && gameTime >= h.expires_at_s) {
          ctx.mutate((s) => {
            expireHandoverState(s, s.handovers[handoverId], gameTime);
          });
          ctx.emit('handover', { action: 'expired', handover_id: handoverId, expired_at_s: gameTime });
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: gameTime, reason: HANDOVER_EXPIRED_REASON });
        }
        let out = null;
        ctx.mutate((s) => {
          const t = s.handovers[handoverId];
          t.decision = decision;
          t.decided_at_s = gameTime === undefined ? null : gameTime;
          t.status = decision === 'accept' ? 'accepted' : 'declined';
          if (decision === 'decline') s.stats.handoversDeclined += 1;
          despawnHandoverNpcState(s, t);
          t.npc_despawned = true;
          out = {
            handover_id: handoverId,
            decision,
            status: t.status,
            item_id: t.item_id,
            npc_id: t.npc_id,
            npc_despawned: true,
            decided_at_s: t.decided_at_s,
          };
        });
        ctx.emit('handover', { action: 'decided', handover_id: handoverId, decision, status: out.status });
        return out;
      },
    },
    'npc.completeHandover': {
      kind: 'write',
      description: 'Complete a handover that has a spawned or unattended NPC (or an accepted decision).',
      args: ['handover_id', 'game_time_s', 'payment_method?'],
      handler: (ctx, args = {}) => {
        const handoverId = pickArg(args, 'handover_id', 'handoverId');
        const h = requireHandover(ctx.state, handoverId);
        const gameTime = pickArg(args, 'game_time_s', 'gameTimeSeconds');
        if (!isFiniteNumber(gameTime) || gameTime < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
        const paymentMethodArg = pickArg(args, 'payment_method', 'paymentMethod');
        if (HANDOVER_ENDED.includes(h.status)) {
          fail(ERROR_CODES.NPC_STATE, `handover is already ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        if (h.status === 'expired') {
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: h.expired_at_s, reason: HANDOVER_EXPIRED_REASON });
        }
        if (!['npc_spawned', 'unattended', 'accepted'].includes(h.status)) {
          fail(ERROR_CODES.NPC_STATE, `handover cannot be completed in status ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        if (gameTime >= h.expires_at_s) {
          ctx.mutate((s) => {
            expireHandoverState(s, s.handovers[handoverId], gameTime);
          });
          ctx.emit('handover', { action: 'expired', handover_id: handoverId, expired_at_s: gameTime });
          fail(ERR_NPC_EXPIRED, `handover expired: ${handoverId}`, { handover_id: handoverId, expired_at_s: gameTime, reason: HANDOVER_EXPIRED_REASON });
        }
        if (paymentMethodArg !== undefined && paymentMethodArg !== h.payment_method) {
          fail(ERROR_CODES.NPC_ARG, `payment_method ${String(paymentMethodArg)} does not match handover payment_method ${h.payment_method}`, {
            handover_id: handoverId,
            expected: h.payment_method,
            actual: paymentMethodArg,
          });
        }
        let out = null;
        ctx.mutate((s) => {
          const t = s.handovers[handoverId];
          const npcPresent = Boolean(t.npc_id && hasOwn(s.npcs, t.npc_id));
          despawnHandoverNpcState(s, t);
          t.status = 'completed';
          t.completed_at_s = gameTime;
          s.stats.handoversCompleted += 1;
          out = {
            handover_id: handoverId,
            status: 'completed',
            item_id: t.item_id,
            kind: t.kind,
            payment_method: t.payment_method,
            amount_due: t.amount_due,
            npc_present: npcPresent,
            point: clone(t.point),
            completed_at_s: gameTime,
          };
        });
        ctx.emit('handover', { action: 'completed', handover_id: handoverId, npc_present: out.npc_present });
        return out;
      },
    },
    'npc.cancelHandover': {
      kind: 'write',
      description: 'Cancel a non-terminal handover and despawn its NPC if present.',
      args: ['handover_id', 'reason?'],
      handler: (ctx, args = {}) => {
        const handoverId = pickArg(args, 'handover_id', 'handoverId');
        const h = requireHandover(ctx.state, handoverId);
        let reason = null;
        if (args.reason !== undefined && args.reason !== null) {
          if (!isStr(args.reason, 1, 256)) fail(ERROR_CODES.NPC_ARG, 'reason must be a string of 1..256 chars');
          reason = args.reason;
        }
        if (HANDOVER_CLOSED.includes(h.status)) {
          fail(ERROR_CODES.NPC_STATE, `handover is already ${h.status}`, { handover_id: handoverId, status: h.status });
        }
        let despawned = false;
        ctx.mutate((s) => {
          const t = s.handovers[handoverId];
          t.status = 'cancelled';
          t.cancelled_at_s = null;
          despawned = despawnHandoverNpcState(s, t);
        });
        ctx.emit('handover', { action: 'cancelled', handover_id: handoverId, npc_despawned: despawned });
        return { handover_id: handoverId, status: 'cancelled', cancelled: true, reason, npc_despawned: despawned };
      },
    },
    'npc.expireHandovers': {
      kind: 'write',
      description: 'Expire every active handover whose expiry has been reached at game_time_s, despawning their NPCs.',
      args: ['game_time_s'],
      handler: (ctx, args = {}) => {
        const gameTime = pickArg(args, 'game_time_s', 'gameTimeSeconds');
        if (!isFiniteNumber(gameTime) || gameTime < 0) fail(ERROR_CODES.NPC_ARG, 'game_time_s must be a finite number >= 0');
        const s0 = ctx.state;
        const expiredIds = s0.handover_order.filter((id) => {
          const h = s0.handovers[id];
          return h && HANDOVER_EXPIRABLE.includes(h.status) && gameTime >= h.expires_at_s;
        });
        if (expiredIds.length === 0) return { game_time_s: gameTime, count: 0, expired: [] };
        ctx.mutate((s) => {
          for (const id of expiredIds) {
            const h = s.handovers[id];
            if (h && HANDOVER_EXPIRABLE.includes(h.status)) expireHandoverState(s, h, gameTime);
          }
        });
        ctx.emit('handover', { action: 'expired_batch', count: expiredIds.length, expired: [...expiredIds] });
        return { game_time_s: gameTime, count: expiredIds.length, expired: [...expiredIds] };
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
      handovers: {},
      handover_order: [],
      nextHandoverId: 1,
      stats: { spawned: 0, despawned: 0, events: 0, damaged: 0, handoversCreated: 0, handoversCompleted: 0, handoversExpired: 0, handoversDeclined: 0 },
    }),
    config: {
      maxNpcs: 16,
      pathSpeed: 1.0,
      relationshipDecay: 0.0,
      maxEvents: 100,
      defaultSpeed: 1.4,
      maxHealth: 100,
      handoverExpirySeconds: 86400,
      handoverInteractRadiusM: 12,
      npcAppearanceChance: 0.8,
      weaponAppearanceChance: 1.0,
      maxHandovers: 32,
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
