import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

const MAP_ARG = ERROR_CODES.MAP_ARG ?? 'VK_E_MAP_ARG';
const MAP_NOT_FOUND = ERROR_CODES.MAP_NOT_FOUND ?? 'VK_E_MAP_NOT_FOUND';
const MAP_STATE = ERROR_CODES.MAP_STATE ?? 'VK_E_MAP_STATE';
const MAP_LIMIT = ERROR_CODES.MAP_LIMIT ?? 'VK_E_MAP_LIMIT';

export const meta = {
  name: 'map',
  version: '0.1.0',
  description: 'Simulated map waypoints, blips, points of interest, route planning, E-interaction menus and runtime hotpatch surface. No real game engine or device APIs are touched.',
  permissions: { read: 'map.read', write: 'map.write' },
  errorCodes: [MAP_ARG, MAP_NOT_FOUND, MAP_STATE, MAP_LIMIT],
  probePoints: [
    'map.destination',
    'map.blip',
    'map.interaction',
    'map.route',
    'map.point',
    'map.reset',
  ],
  hotpatchCandidates: [
    { id: 'map.interactionRadius', patch_type: 'config_hot', target: { kit: 'map', key: 'interactionRadiusM' }, description: 'Adjust the E-interact radius (metres).' },
    { id: 'map.routeSpeed', patch_type: 'function_hook', target: { kit: 'map', method: 'map.getRoute', hook: 'map.routeSpeed' }, description: 'Scale route ETA in getRoute.' },
    { id: 'map.renderConfig', patch_type: 'memory_bytes', target: { kit: 'map', region: 'map.render.config', offset: 0 }, description: 'Patch maxBlips word in simulated render config memory.' },
    { id: 'map.blipDispatch', patch_type: 'vtable', target: { kit: 'map', slot: 'map.blip.dispatch' }, description: 'Swap blip render dispatch vtable pointer.' },
    { id: 'map.stateTag', patch_type: 'api_intercept', target: { kit: 'map', method: 'map.getState' }, description: 'Intercept map state reads.' },
  ],
};

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KINDS = ['airport', 'military_base', 'dock', 'garage', 'dealership', 'property', 'pickup', 'delivery', 'custom'];
const MEMORY_REGION = 'map.render.config';
const DISPATCH_SLOT = 'map.blip.dispatch';
const DISPATCH_ALTERNATE = 0x7ff600801100;
const HISTORY_CAP = 32;

const SEED_POINTS = [
  { id: 'airport_vas', kind: 'airport', label: 'Vice City International Airport', x: -2400, y: 30, z: -1200, radius_m: 120 },
  { id: 'military_fort', kind: 'military_base', label: 'Fort Zancudo', x: -2300, y: 30, z: 3200, radius_m: 150 },
  { id: 'dock_port', kind: 'dock', label: 'Port VC Marina', x: 900, y: 5, z: -2900, radius_m: 50 },
  { id: 'garage_downtown', kind: 'garage', label: 'Downtown Garage', x: 200, y: 10, z: -700, radius_m: 25 },
  { id: 'property_bayside', kind: 'property', label: 'Bayside Apartment', x: -150, y: 15, z: 400, radius_m: 25 },
];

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
function round(n, digits) {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}
function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
function freshInteraction() {
  return { open: false, key: 'E', source: null, point_id: null, blip_id: null, title: null, entries: [], selected_index: 0 };
}
function createSeedPoint(seed) {
  return { ...seed, source: 'seed', menu_entries: [], metadata: {} };
}
function createInitialState() {
  const points = {};
  const point_order = [];
  for (const seed of SEED_POINTS) {
    points[seed.id] = createSeedPoint(seed);
    point_order.push(seed.id);
  }
  return {
    player_position: { x: 0, y: 0, z: 0 },
    points,
    point_order,
    blips: {},
    blip_order: [],
    next_blip_id: 1,
    next_point_id: 1,
    next_dest_seq: 1,
    destination: null,
    interaction: freshInteraction(),
    history: [],
    stats: { destinations_set: 0, blips_added: 0, interactions_opened: 0, entries_chosen: 0 },
  };
}

function validateId(value, field) {
  if (typeof value !== 'string' || !ID_RE.test(value) || RESERVED_KEYS.has(value)) {
    fail(MAP_ARG, `${field} must match /^[A-Za-z0-9_-]{1,40}$/`, { field });
  }
  return value;
}
function validateVec3(v, field = 'position') {
  if (!isVec3(v)) fail(MAP_ARG, `${field} must be an object with finite x, y and z numbers`);
  return { x: v.x, y: v.y, z: v.z };
}
function validateRadius(value, fallback) {
  if (value === undefined) return fallback;
  if (!isFiniteNumber(value) || value <= 0 || value > 10000) fail(MAP_ARG, 'radius_m must be a number in (0, 10000]');
  return value;
}
function validateOptionalTime(value, field) {
  if (value === undefined || value === null) return null;
  if (!isFiniteNumber(value)) fail(MAP_ARG, `${field} must be a finite number`);
  return value;
}
function validateGameTime(value) {
  if (value === undefined || value === null) return null;
  if (!isFiniteNumber(value)) fail(MAP_ARG, 'game_time_s must be a finite number');
  return value;
}
function validateOrderId(value) {
  if (value === undefined || value === null) return null;
  if (!isStr(value, 1, 64)) fail(MAP_ARG, 'order_id must be a string of 1..64 chars');
  return value;
}
function validateMetadata(value) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) fail(MAP_ARG, 'metadata must be a plain object');
  return value;
}
function normalizeMenuEntries(entries, maxEntries) {
  if (entries === undefined || entries === null) return [];
  if (!Array.isArray(entries)) fail(MAP_ARG, 'menu_entries must be an array');
  if (entries.length > maxEntries) {
    fail(MAP_LIMIT, `menu_entries supports at most ${maxEntries} entries`, { count: entries.length, max: maxEntries });
  }
  const seen = new Set();
  const out = [];
  for (const raw of entries) {
    if (!isPlainObject(raw)) fail(MAP_ARG, 'menu entry must be an object');
    const id = raw.id;
    if (typeof id !== 'string' || !ENTRY_ID_RE.test(id) || RESERVED_KEYS.has(id)) {
      fail(MAP_ARG, 'menu entry id must match /^[A-Za-z0-9_-]{1,32}$/');
    }
    if (seen.has(id)) fail(MAP_ARG, `duplicate menu entry id: ${id}`, { entry_id: id });
    seen.add(id);
    if (!isStr(raw.label, 1, 60)) fail(MAP_ARG, 'menu entry label must be a string of 1..60 chars');
    let action = null;
    if (raw.action !== undefined && raw.action !== null) {
      if (!isStr(raw.action, 1, 64)) fail(MAP_ARG, 'menu entry action must be a string of 1..64 chars');
      action = raw.action;
    }
    let enabled = true;
    if (raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') fail(MAP_ARG, 'menu entry enabled must be boolean');
      enabled = raw.enabled;
    }
    out.push({ id, label: raw.label, action, enabled });
  }
  return out;
}
function requirePoint(state, args = {}) {
  const id = args.point_id;
  if (typeof id !== 'string' || !hasOwn(state.points, id)) {
    fail(MAP_NOT_FOUND, `point not found: ${String(id)}`, { point_id: id ?? null });
  }
  return state.points[id];
}
function requireBlip(state, args = {}) {
  const id = args.blip_id;
  if (typeof id !== 'string' || !hasOwn(state.blips, id)) {
    fail(MAP_NOT_FOUND, `blip not found: ${String(id)}`, { blip_id: id ?? null });
  }
  return state.blips[id];
}
function effectiveMaxBlips(ctx) {
  const region = ctx.kernel.readMemory(MEMORY_REGION);
  const memoryMax = region.readUInt32LE(0);
  const configMax = ctx.cfg('maxBlips');
  return Math.min(configMax, memoryMax);
}
function isExpired(record, gameTime) {
  return gameTime !== null && record.expires_at_s !== null && record.expires_at_s !== undefined && gameTime >= record.expires_at_s;
}
function formatBlip(blip, gameTime) {
  return { ...structuredClone(blip), expired: isExpired(blip, gameTime) };
}
function routeFor(ctx) {
  const dest = ctx.state.destination;
  if (!dest) return { active: false, route: null };
  const origin = { ...ctx.state.player_position };
  const target = { x: dest.x, y: dest.y, z: dest.z };
  const distance_m = round(dist3(origin, target), 2);
  const avgSpeed = ctx.cfg('avgSpeedMps');
  const eta_s = round(distance_m / avgSpeed, 1);
  return {
    active: true,
    route: {
      origin,
      destination: target,
      point_id: dest.point_id,
      blip_id: dest.blip_id,
      order_id: dest.order_id,
      label: dest.label,
      distance_m,
      eta_s,
      waypoints: [{ ...origin }, { ...target }],
      straight_line: true,
      computed_at_s: dest.set_at_s,
    },
  };
}
function collectNearby(state, cfg, { position, radius, gameTime }) {
  const searchRadius = radius ?? cfg.interactionRadiusM;
  const nearby = [];
  for (const id of state.point_order) {
    const p = state.points[id];
    if (!p) continue;
    const d = round(dist3(position, p), 2);
    if (d > Math.min(p.radius_m, searchRadius)) continue;
    const interactive = p.metadata?.interactive === true && p.menu_entries.length > 0;
    nearby.push({
      source: 'point', id: p.id, kind: p.kind, label: p.label, x: p.x, y: p.y, z: p.z,
      distance_m: d, radius_m: p.radius_m, interactive, menu_count: p.menu_entries.length, order_id: null,
    });
  }
  for (const id of state.blip_order) {
    const b = state.blips[id];
    if (!b) continue;
    if (gameTime !== null && isExpired(b, gameTime)) continue;
    const d = round(dist3(position, b), 2);
    if (d > Math.min(b.radius_m, searchRadius)) continue;
    nearby.push({
      source: 'blip', id: b.id, kind: b.kind, label: b.label, x: b.x, y: b.y, z: b.z,
      distance_m: d, radius_m: b.radius_m, interactive: b.menu_entries.some((e) => e.enabled),
      menu_count: b.menu_entries.length, order_id: b.order_id,
    });
  }
  nearby.sort((a, b) => a.distance_m - b.distance_m || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { position: { ...position }, radius_m: searchRadius, count: nearby.length, nearby };
}
function pushHistory(state, entry) {
  state.history.push(entry);
  if (state.history.length > HISTORY_CAP) state.history.splice(0, state.history.length - HISTORY_CAP);
}
function findSelectableEntry(entries, args) {
  if (args.entry_id !== undefined) {
    if (typeof args.entry_id !== 'string') fail(MAP_ARG, 'entry_id must be a string');
    const idx = entries.findIndex((e) => e.id === args.entry_id);
    if (idx === -1) fail(MAP_ARG, `unknown menu entry: ${args.entry_id}`, { entry_id: args.entry_id });
    if (!entries[idx].enabled) fail(MAP_STATE, `menu entry is disabled: ${args.entry_id}`, { entry_id: args.entry_id });
    return idx;
  }
  return null;
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'map.getState': {
      kind: 'read',
      description: 'Return the complete simulated map state, resource version and blip dispatch kind.',
      handler: (ctx) => {
        const dispatchPointer = ctx.kernel.getVtable(DISPATCH_SLOT).pointer;
        return {
          ...structuredClone(ctx.state),
          blipDispatch: dispatchPointer === DISPATCH_ALTERNATE ? 'alternate' : 'default',
          resource_version: ctx.version,
        };
      },
    },
    'map.getPlayerPosition': {
      kind: 'read',
      description: 'Return the simulated player position.',
      handler: (ctx) => ({ ...ctx.state.player_position }),
    },
    'map.getRuntimeMemory': {
      kind: 'read',
      description: 'Return the simulated render config memory words (max blips, interaction radius cm, max points) and raw hex.',
      handler: (ctx) => {
        const buf = ctx.kernel.readMemory(MEMORY_REGION);
        return {
          max_blips: buf.readUInt32LE(0),
          interaction_radius_cm: buf.readUInt32LE(4),
          max_points: buf.readUInt32LE(8),
          hex: buf.toString('hex'),
        };
      },
    },
    'map.listPoints': {
      kind: 'read',
      description: 'List map points of interest, optionally filtered by kind.',
      args: ['kind?'],
      handler: (ctx, args = {}) => {
        if (args.kind !== undefined && !KINDS.includes(args.kind)) {
          fail(MAP_ARG, `kind must be one of ${KINDS.join('|')}`);
        }
        const points = ctx.state.point_order
          .map((id) => ctx.state.points[id])
          .filter(Boolean)
          .filter((p) => args.kind === undefined || p.kind === args.kind)
          .map((p) => structuredClone(p));
        return { count: points.length, points };
      },
    },
    'map.getPoint': {
      kind: 'read',
      description: 'Return one map point by id.',
      args: ['point_id'],
      handler: (ctx, args = {}) => structuredClone(requirePoint(ctx.state, args)),
    },
    'map.listBlips': {
      kind: 'read',
      description: 'List blips in creation order with optional expiry evaluated at game_time_s.',
      args: ['game_time_s?'],
      handler: (ctx, args = {}) => {
        const gameTime = validateGameTime(args.game_time_s);
        const blips = ctx.state.blip_order
          .map((id) => ctx.state.blips[id])
          .filter(Boolean)
          .map((b) => formatBlip(b, gameTime));
        return { count: blips.length, blips };
      },
    },
    'map.getBlip': {
      kind: 'read',
      description: 'Return one blip by id with optional expiry evaluated at game_time_s.',
      args: ['blip_id', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const gameTime = validateGameTime(args.game_time_s);
        return formatBlip(requireBlip(ctx.state, args), gameTime);
      },
    },
    'map.getDestination': {
      kind: 'read',
      description: 'Return the active destination and its straight-line route, or an inactive result.',
      handler: (ctx) => {
        const dest = ctx.state.destination;
        if (!dest) return { active: false, destination: null, route: null };
        return { active: true, destination: structuredClone(dest), route: routeFor(ctx).route };
      },
    },
    'map.getRoute': {
      kind: 'read',
      description: 'Compute the straight-line route from the player to the active destination.',
      handler: (ctx) => {
        const result = routeFor(ctx);
        if (result.active) {
          ctx.emit('route', {
            distance_m: result.route.distance_m,
            eta_s: result.route.eta_s,
            point_id: result.route.point_id,
            blip_id: result.route.blip_id,
          });
        }
        return result;
      },
    },
    'map.getNearby': {
      kind: 'read',
      description: 'List points and blips within both their own radius and the search radius (default interactionRadiusM).',
      args: ['position?', 'radius?', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const position = args.position !== undefined ? validateVec3(args.position) : { ...ctx.state.player_position };
        let radius = null;
        if (args.radius !== undefined) {
          if (!isFiniteNumber(args.radius) || args.radius < 0 || args.radius > 5000) {
            fail(MAP_ARG, 'radius must be a number in 0..5000');
          }
          radius = args.radius;
        }
        const gameTime = validateGameTime(args.game_time_s);
        return collectNearby(ctx.state, { interactionRadiusM: ctx.cfg('interactionRadiusM') }, { position, radius, gameTime });
      },
    },
    'map.getInteraction': {
      kind: 'read',
      description: 'Return the current interaction menu state.',
      handler: (ctx) => structuredClone(ctx.state.interaction),
    },

    // ------------------------------------------------------------------ writes
    'map.registerPoint': {
      kind: 'write',
      description: 'Register a custom point of interest with optional menu entries and metadata.',
      args: ['point_id?', 'kind', 'label', 'x', 'y', 'z', 'radius_m?', 'menu_entries?', 'metadata?'],
      handler: (ctx, args = {}) => {
        let explicitId = null;
        if (args.point_id !== undefined) explicitId = validateId(args.point_id, 'point_id');
        if (!KINDS.includes(args.kind)) fail(MAP_ARG, `kind must be one of ${KINDS.join('|')}`);
        if (!isStr(args.label, 1, 80)) fail(MAP_ARG, 'label must be a string of 1..80 chars');
        if (!isFiniteNumber(args.x) || !isFiniteNumber(args.y) || !isFiniteNumber(args.z)) {
          fail(MAP_ARG, 'x, y and z must be finite numbers');
        }
        const radius = validateRadius(args.radius_m, ctx.cfg('interactionRadiusM'));
        const menuEntries = normalizeMenuEntries(args.menu_entries, ctx.cfg('maxMenuEntries'));
        const metadata = validateMetadata(args.metadata);
        if (explicitId !== null && hasOwn(ctx.state.points, explicitId)) {
          fail(MAP_STATE, `point already exists: ${explicitId}`, { point_id: explicitId });
        }
        const maxPoints = ctx.cfg('maxPoints');
        if (ctx.state.point_order.length >= maxPoints) {
          fail(MAP_LIMIT, `point limit reached (${maxPoints})`, { limit: maxPoints, count: ctx.state.point_order.length });
        }
        let allocatedId = explicitId;
        const next = ctx.mutate((s) => {
          let id = explicitId;
          if (id === null) {
            while (hasOwn(s.points, `point_${s.next_point_id}`)) s.next_point_id += 1;
            id = `point_${s.next_point_id}`;
            s.next_point_id += 1;
          }
          allocatedId = id;
          s.points[id] = {
            id,
            kind: args.kind,
            label: args.label,
            x: args.x,
            y: args.y,
            z: args.z,
            radius_m: radius,
            source: 'registered',
            menu_entries: structuredClone(menuEntries),
            metadata: structuredClone(metadata),
          };
          s.point_order.push(id);
        });
        return structuredClone(next.points[allocatedId]);
      },
    },
    'map.removePoint': {
      kind: 'write',
      description: 'Remove a point, clearing any destination or open interaction that targets it.',
      args: ['point_id'],
      handler: (ctx, args = {}) => {
        const point = requirePoint(ctx.state, args);
        let destinationCleared = false;
        ctx.mutate((s) => {
          if (s.destination && s.destination.point_id === point.id) {
            s.destination = null;
            destinationCleared = true;
          }
          if (s.interaction.open && s.interaction.point_id === point.id) s.interaction = freshInteraction();
          delete s.points[point.id];
          s.point_order = s.point_order.filter((id) => id !== point.id);
        });
        return { point_id: point.id, removed: true, destination_cleared: destinationCleared };
      },
    },
    'map.setPlayerPosition': {
      kind: 'write',
      description: 'Set the simulated player position and emit a point probe.',
      args: ['x', 'y', 'z'],
      handler: (ctx, args = {}) => {
        if (!isFiniteNumber(args.x) || !isFiniteNumber(args.y) || !isFiniteNumber(args.z)) {
          fail(MAP_ARG, 'x, y and z must be finite numbers');
        }
        const position = { x: args.x, y: args.y, z: args.z };
        ctx.mutate((s) => {
          s.player_position = { ...position };
        });
        ctx.emit('point', { ...position });
        return { ...position };
      },
    },
    'map.addBlip': {
      kind: 'write',
      description: 'Add a map blip with validated kind, order link, optional menu entries, metadata and expiry.',
      args: ['blip_id?', 'kind', 'label', 'x', 'y', 'z', 'radius_m?', 'order_id?', 'menu_entries?', 'metadata?', 'created_at_s?', 'expires_at_s?'],
      handler: (ctx, args = {}) => {
        let explicitId = null;
        if (args.blip_id !== undefined) explicitId = validateId(args.blip_id, 'blip_id');
        if (!KINDS.includes(args.kind)) fail(MAP_ARG, `kind must be one of ${KINDS.join('|')}`);
        if (!isStr(args.label, 1, 80)) fail(MAP_ARG, 'label must be a string of 1..80 chars');
        if (!isFiniteNumber(args.x) || !isFiniteNumber(args.y) || !isFiniteNumber(args.z)) {
          fail(MAP_ARG, 'x, y and z must be finite numbers');
        }
        const radius = validateRadius(args.radius_m, ctx.cfg('interactionRadiusM'));
        const orderId = validateOrderId(args.order_id);
        const menuEntries = normalizeMenuEntries(args.menu_entries, ctx.cfg('maxMenuEntries'));
        const metadata = validateMetadata(args.metadata);
        const createdAt = validateOptionalTime(args.created_at_s, 'created_at_s');
        const expiresAt = validateOptionalTime(args.expires_at_s, 'expires_at_s');
        if (explicitId !== null && hasOwn(ctx.state.blips, explicitId)) {
          fail(MAP_STATE, `blip already exists: ${explicitId}`, { blip_id: explicitId });
        }
        const max = effectiveMaxBlips(ctx);
        if (ctx.state.blip_order.length >= max) {
          fail(MAP_LIMIT, `blip limit reached (${max})`, { limit: max, count: ctx.state.blip_order.length });
        }
        let allocatedId = explicitId;
        const next = ctx.mutate((s) => {
          let id = explicitId;
          if (id === null) {
            while (hasOwn(s.blips, `blip_${s.next_blip_id}`)) s.next_blip_id += 1;
            id = `blip_${s.next_blip_id}`;
            s.next_blip_id += 1;
          }
          allocatedId = id;
          s.blips[id] = {
            id,
            kind: args.kind,
            label: args.label,
            x: args.x,
            y: args.y,
            z: args.z,
            radius_m: radius,
            order_id: orderId,
            menu_entries: structuredClone(menuEntries),
            metadata: structuredClone(metadata),
            created_at_s: createdAt,
            expires_at_s: expiresAt,
          };
          s.blip_order.push(id);
          s.stats.blips_added += 1;
        });
        ctx.emit('blip', { blip_id: allocatedId, kind: args.kind, count: next.blip_order.length });
        return { ...structuredClone(next.blips[allocatedId]), expired: false };
      },
    },
    'map.removeBlip': {
      kind: 'write',
      description: 'Remove a blip, clearing any destination or open interaction that targets it.',
      args: ['blip_id'],
      handler: (ctx, args = {}) => {
        const blip = requireBlip(ctx.state, args);
        let destinationCleared = false;
        ctx.mutate((s) => {
          if (s.destination && s.destination.blip_id === blip.id) {
            s.destination = null;
            destinationCleared = true;
          }
          if (s.interaction.open && s.interaction.blip_id === blip.id) s.interaction = freshInteraction();
          delete s.blips[blip.id];
          s.blip_order = s.blip_order.filter((id) => id !== blip.id);
        });
        ctx.emit('blip', { blip_id: blip.id, removed: true });
        return { blip_id: blip.id, removed: true, destination_cleared: destinationCleared };
      },
    },
    'map.setDestination': {
      kind: 'write',
      description: 'Set the active destination from a blip, a point or explicit coordinates; computes straight-line distance and ETA.',
      args: ['point_id?', 'blip_id?', 'x?', 'y?', 'z?', 'label?', 'order_id?', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const gameTime = validateGameTime(args.game_time_s);
        if (args.label !== undefined && !isStr(args.label, 1, 80)) fail(MAP_ARG, 'label must be a string of 1..80 chars');
        const orderIdArg = validateOrderId(args.order_id);
        const hasLabel = args.label !== undefined;
        const hasOrderArg = orderIdArg !== null;
        let resolved;
        if (args.blip_id !== undefined && args.blip_id !== null) {
          const blip = requireBlip(ctx.state, { blip_id: args.blip_id });
          if (gameTime !== null && isExpired(blip, gameTime)) {
            fail(MAP_STATE, `blip expired: ${blip.id}`, { blip_id: blip.id, expires_at_s: blip.expires_at_s, game_time_s: gameTime });
          }
          resolved = {
            source: 'blip', point_id: null, blip_id: blip.id,
            order_id: hasOrderArg ? orderIdArg : (blip.order_id ?? null),
            x: blip.x, y: blip.y, z: blip.z,
            label: hasLabel ? args.label : blip.label,
          };
        } else if (args.point_id !== undefined && args.point_id !== null) {
          const point = requirePoint(ctx.state, { point_id: args.point_id });
          resolved = {
            source: 'point', point_id: point.id, blip_id: null,
            order_id: hasOrderArg ? orderIdArg : null,
            x: point.x, y: point.y, z: point.z,
            label: hasLabel ? args.label : point.label,
          };
        } else {
          if (args.x === undefined && args.y === undefined && args.z === undefined) {
            fail(MAP_ARG, 'setDestination requires point_id, blip_id or x, y and z');
          }
          if (!isFiniteNumber(args.x) || !isFiniteNumber(args.y) || !isFiniteNumber(args.z)) {
            fail(MAP_ARG, 'x, y and z must be finite numbers');
          }
          resolved = {
            source: 'coords', point_id: null, blip_id: null,
            order_id: hasOrderArg ? orderIdArg : null,
            x: args.x, y: args.y, z: args.z,
            label: hasLabel ? args.label : 'Destination',
          };
        }
        const origin = ctx.state.player_position;
        const distance_m = round(dist3(origin, resolved), 2);
        const eta_s = round(distance_m / ctx.cfg('avgSpeedMps'), 1);
        const setAt = gameTime ?? 0;
        let dest;
        ctx.mutate((s) => {
          const seq = s.next_dest_seq;
          s.next_dest_seq += 1;
          dest = {
            id: `dest_${seq}`,
            point_id: resolved.point_id,
            blip_id: resolved.blip_id,
            order_id: resolved.order_id,
            x: resolved.x,
            y: resolved.y,
            z: resolved.z,
            label: resolved.label,
            set_at_s: setAt,
            distance_m,
            eta_s,
            source: resolved.source,
          };
          pushHistory(s, structuredClone(dest));
          s.destination = dest;
          s.stats.destinations_set += 1;
        });
        ctx.emit('destination', { destination_id: dest.id, source: dest.source, label: dest.label, distance_m, eta_s });
        return structuredClone(dest);
      },
    },
    'map.clearDestination': {
      kind: 'write',
      description: 'Clear the active destination and return the previous destination and reason.',
      args: ['reason?'],
      handler: (ctx, args = {}) => {
        if (args.reason !== undefined && args.reason !== null && !isStr(args.reason, 1, 64)) {
          fail(MAP_ARG, 'reason must be a string of 1..64 chars');
        }
        const reason = args.reason ?? null;
        const previous = ctx.state.destination ? structuredClone(ctx.state.destination) : null;
        if (!previous) return { cleared: false, previous: null, reason };
        ctx.mutate((s) => {
          s.destination = null;
        });
        ctx.emit('destination', { cleared: true, destination_id: previous.id, reason });
        return { cleared: true, previous, reason };
      },
    },
    'map.pressInteract': {
      kind: 'write',
      description: 'Press the E interact key: open the nearest interactive point or blip menu within the interaction radius.',
      args: ['key?', 'position?', 'game_time_s?'],
      handler: (ctx, args = {}) => {
        const keyArg = args.key === undefined ? 'E' : args.key;
        if (typeof keyArg !== 'string') fail(MAP_ARG, 'key must be a string');
        if (keyArg.toUpperCase() !== ctx.state.interaction.key) {
          fail(MAP_STATE, 'interact key must be E', { key: keyArg });
        }
        const positionArg = args.position !== undefined ? validateVec3(args.position) : null;
        const gameTime = validateGameTime(args.game_time_s);
        if (positionArg !== null) {
          ctx.mutate((s) => {
            s.player_position = { ...positionArg };
          });
        }
        if (ctx.state.interaction.open) {
          return { opened: false, already_open: true, interaction: structuredClone(ctx.state.interaction) };
        }
        const position = positionArg ?? { ...ctx.state.player_position };
        const nearby = collectNearby(ctx.state, { interactionRadiusM: ctx.cfg('interactionRadiusM') }, { position, radius: null, gameTime });
        const target = nearby.nearby.find((n) => n.interactive);
        if (!target) {
          return { opened: false, reason: 'nothing_nearby', interaction: structuredClone(ctx.state.interaction) };
        }
        const entity = target.source === 'point' ? ctx.state.points[target.id] : ctx.state.blips[target.id];
        const entries = structuredClone(entity.menu_entries);
        let selected = entries.findIndex((e) => e.enabled);
        if (selected < 0) selected = 0;
        const interaction = {
          open: true,
          key: 'E',
          source: target.source,
          point_id: target.source === 'point' ? target.id : null,
          blip_id: target.source === 'blip' ? target.id : null,
          title: entity.label,
          entries,
          selected_index: selected,
          order_id: target.source === 'blip' ? (entity.order_id ?? null) : null,
        };
        ctx.mutate((s) => {
          s.interaction = structuredClone(interaction);
          s.stats.interactions_opened += 1;
        });
        ctx.emit('interaction', {
          action: 'open',
          source: interaction.source,
          point_id: interaction.point_id,
          blip_id: interaction.blip_id,
          title: interaction.title,
        });
        return { opened: true, interaction: structuredClone(interaction) };
      },
    },
    'map.selectInteraction': {
      kind: 'write',
      description: 'Change the selected interaction menu entry by index, entry_id or wrapping delta over enabled entries.',
      args: ['index?', 'entry_id?', 'delta?'],
      handler: (ctx, args = {}) => {
        const cur = ctx.state.interaction;
        if (!cur.open) fail(MAP_STATE, 'no open interaction');
        const entries = cur.entries;
        let nextIndex = cur.selected_index;
        const byEntry = findSelectableEntry(entries, args);
        if (byEntry !== null) {
          nextIndex = byEntry;
        } else if (args.delta !== undefined) {
          if (!Number.isInteger(args.delta)) fail(MAP_ARG, 'delta must be an integer');
          const enabledIdx = entries.map((e, i) => (e.enabled ? i : -1)).filter((i) => i >= 0);
          if (enabledIdx.length === 0) fail(MAP_STATE, 'no enabled menu entries');
          const n = enabledIdx.length;
          let pos = enabledIdx.indexOf(cur.selected_index);
          if (pos === -1) pos = args.delta >= 0 ? -1 : 0;
          nextIndex = enabledIdx[(((pos + args.delta) % n) + n) % n];
        } else if (args.index !== undefined) {
          if (!Number.isInteger(args.index) || args.index < 0 || args.index >= entries.length) {
            fail(MAP_ARG, `index must be an integer in 0..${entries.length - 1}`);
          }
          if (!entries[args.index].enabled) fail(MAP_STATE, `menu entry is disabled at index ${args.index}`, { index: args.index });
          nextIndex = args.index;
        } else {
          fail(MAP_ARG, 'selectInteraction requires index, entry_id or delta');
        }
        ctx.mutate((s) => {
          s.interaction.selected_index = nextIndex;
        });
        const entry = structuredClone(entries[nextIndex]);
        ctx.emit('interaction', { action: 'select', selected_index: nextIndex, entry_id: entry.id });
        return { selected_index: nextIndex, entry };
      },
    },
    'map.confirmInteraction': {
      kind: 'write',
      description: 'Confirm an enabled interaction menu entry, close the menu and record the choice in history.',
      args: ['entry_id?'],
      handler: (ctx, args = {}) => {
        const cur = ctx.state.interaction;
        if (!cur.open) fail(MAP_STATE, 'no open interaction');
        const byEntry = findSelectableEntry(cur.entries, args);
        const idx = byEntry !== null ? byEntry : cur.selected_index;
        const entry = cur.entries[idx];
        if (!entry) fail(MAP_STATE, 'no selected menu entry');
        if (!entry.enabled) fail(MAP_STATE, `menu entry is disabled: ${entry.id}`, { entry_id: entry.id });
        const summary = {
          confirmed: true,
          entry: structuredClone(entry),
          source: cur.source,
          point_id: cur.point_id,
          blip_id: cur.blip_id,
          order_id: cur.order_id ?? null,
          title: cur.title,
        };
        ctx.mutate((s) => {
          s.interaction = freshInteraction();
          pushHistory(s, {
            type: 'interaction',
            source: summary.source,
            point_id: summary.point_id,
            blip_id: summary.blip_id,
            order_id: summary.order_id,
            title: summary.title,
            entry_id: entry.id,
            entry_label: entry.label,
            action: entry.action,
          });
          s.stats.entries_chosen += 1;
        });
        ctx.emit('interaction', {
          action: 'confirm',
          source: summary.source,
          point_id: summary.point_id,
          blip_id: summary.blip_id,
          entry_id: entry.id,
          title: summary.title,
        });
        return summary;
      },
    },
    'map.closeInteraction': {
      kind: 'write',
      description: 'Close the open interaction menu; idempotent when already closed.',
      handler: (ctx) => {
        if (!ctx.state.interaction.open) {
          return { closed: false, interaction: structuredClone(ctx.state.interaction) };
        }
        ctx.mutate((s) => {
          s.interaction = freshInteraction();
        });
        ctx.emit('interaction', { action: 'close' });
        return { closed: true, interaction: structuredClone(ctx.state.interaction) };
      },
    },
    'map.reset': {
      kind: 'write',
      description: 'Restore the initial map state: fresh seed points, no blips, destination, interaction, history or stats.',
      handler: (ctx) => {
        ctx.mutate((s) => {
          const fresh = createInitialState();
          for (const key of Object.keys(s)) delete s[key];
          Object.assign(s, fresh);
        });
        ctx.emit('reset', { points: ctx.state.point_order.length });
        const dispatchPointer = ctx.kernel.getVtable(DISPATCH_SLOT).pointer;
        return {
          ...structuredClone(ctx.state),
          blipDispatch: dispatchPointer === DISPATCH_ALTERNATE ? 'alternate' : 'default',
          resource_version: ctx.version,
        };
      },
    },
  };

  const hooks = {
    'map.routeSpeed': {
      type: 'function_hook',
      target: 'map.getRoute',
      description: 'Scale route ETA in getRoute by params.scale (default 0.5).',
      handler: (ctx, args, params = {}) => {
        const base = ctx.kernel.getHandler('map.getRoute').fn(ctx, args);
        if (!base || !base.active || !base.route) return base;
        const scale = isFiniteNumber(params.scale) ? params.scale : 0.5;
        return {
          ...base,
          route: {
            ...base.route,
            eta_s: round(base.route.eta_s * scale, 1),
            hook: 'map.routeSpeed',
          },
        };
      },
    },
  };

  return {
    meta,
    initialState: () => createInitialState(),
    config: {
      maxBlips: 64,
      maxPoints: 32,
      interactionRadiusM: 12,
      avgSpeedMps: 13.4,
      maxMenuEntries: 8,
    },
    memoryRegions: [
      { id: MEMORY_REGION, name: 'Map render config (maxBlips, interactionRadiusCm, maxPoints, reserved)', baseAddress: 0x7ff600800000, hex: '40000000b00400002000000000000000' },
    ],
    vtables: {
      [DISPATCH_SLOT]: 0x7ff600801000,
    },
    methods,
    hooks,
  };
}
