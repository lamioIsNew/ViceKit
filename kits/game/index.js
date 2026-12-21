import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

export const meta = {
  name: 'game',
  version: '0.1.0',
  description:
    'GameKit — base-game/world interaction primitives: economy, clock, wanted/crime, weapon and armor inventory, vehicle registration and keys, airport weapon and owned-aircraft exemptions, subtitles, Accept/Decline prompts and property ledger. Simulated in-memory only; no game files, engine memory or device APIs are touched.',
  permissions: { read: 'game.read', write: 'game.write' },
  errorCodes: [
    ERROR_CODES.GAME_ARG,
    ERROR_CODES.GAME_NOT_FOUND,
    ERROR_CODES.GAME_STATE,
    ERROR_CODES.GAME_INSUFFICIENT_FUNDS,
    ERROR_CODES.GAME_PROMPT_BUSY,
    ERROR_CODES.GAME_LOCKED,
    ERROR_CODES.GAME_LIMIT,
  ],
  probePoints: [
    'game.time',
    'game.economy',
    'game.player',
    'game.wanted',
    'game.weapon',
    'game.vehicle',
    'game.key',
    'game.prompt',
    'game.subtitle',
    'game.airport',
    'game.property',
  ],
  hotpatchCandidates: [
    { id: 'game.registrationFeeBps', patch_type: 'config_hot', target: { kit: 'game', key: 'registrationFeeBps' }, description: 'Adjust the default vehicle registration fee rate (bps, 200..500).' },
    { id: 'game.feeRate', patch_type: 'function_hook', target: { kit: 'game', method: 'game.computeRegistrationFee', hook: 'game.feeRate' }, description: 'Scale the quoted registration fee.' },
    { id: 'game.economyConfig', patch_type: 'memory_bytes', target: { kit: 'game', region: 'game.economy.config', offset: 0 }, description: 'Patch the default registration fee rate word.' },
    { id: 'game.lawDispatch', patch_type: 'vtable', target: { kit: 'game', slot: 'game.law.dispatch' }, description: 'Swap law-response dispatch vtable pointer.' },
    { id: 'game.stateTag', patch_type: 'api_intercept', target: { kit: 'game', method: 'game.getState' }, description: 'Intercept game state reads.' },
  ],
};

const ZONES = Object.freeze([null, 'city', 'airport', 'military_base', 'dock', 'property']);
const PAYMENT_METHODS = Object.freeze(['buckme', 'cash']);
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROMPT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const AIRCRAFT_CATEGORY_RE = /air|heli|plane/i;

const MEMORY_REGION = 'game.economy.config';
// 16 bytes LE: registrationFeeBps=300, maxWantedLevel=5, crimeMemorySeconds=600, dayLengthSeconds=86400.
const MEMORY_HEX = '2c010000050000005802000080510100';
const DISPATCH_SLOT = 'game.law.dispatch';
const DISPATCH_DEFAULT = 0x7ff600901000;
const DISPATCH_ALTERNATE = 0x7ff600901100;

const MAX_CRIMES = 64;
const MAX_AMOUNT = 1e12;

function fail(code, message, details = {}) {
  throw new ViceKitError(code, message, details);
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
function requireObject(args) {
  if (!isPlainObject(args)) fail(ERROR_CODES.GAME_ARG, 'arguments must be an object');
  return args;
}
function validateId(value, field, { reserved = true } = {}) {
  if (typeof value !== 'string') fail(ERROR_CODES.GAME_ARG, `${field} must be a string of 1..64 chars`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 64) fail(ERROR_CODES.GAME_ARG, `${field} must be a string of 1..64 chars`);
  if (reserved && RESERVED_KEYS.has(trimmed)) fail(ERROR_CODES.GAME_ARG, `${field} is reserved`);
  return trimmed;
}
function validatePrice(price, field = 'price') {
  if (!isFiniteNumber(price) || price <= 0 || price > MAX_AMOUNT) {
    fail(ERROR_CODES.GAME_ARG, `${field} must be a finite number >0 and <=1e12`);
  }
  return price;
}
function requirePaymentMethod(method) {
  if (!PAYMENT_METHODS.includes(method)) {
    fail(ERROR_CODES.GAME_ARG, `payment method must be one of ${PAYMENT_METHODS.join('|')}`, { method: method ?? null });
  }
  return method;
}
function validateReason(reason) {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 120) {
    fail(ERROR_CODES.GAME_ARG, 'reason must be a string of 1..120 chars');
  }
  return reason;
}
function nowSeconds(state) {
  return state.clock.total_s;
}
function dayLengthOf(ctx) {
  return ctx.cfg('dayLengthSeconds') ?? 86400;
}
function clockFields(totalS, dayLength) {
  const day = Math.floor(totalS / dayLength);
  const time_of_day_s = totalS % dayLength;
  return { day, time_of_day_s, total_s: totalS };
}
function formatClock(clock, dayLength) {
  const day = Math.floor(clock.total_s / dayLength);
  const tod = clock.total_s % dayLength;
  const hour = Math.floor(tod / 3600);
  const minute = Math.floor((tod % 3600) / 60);
  const second = Math.floor(tod % 60);
  const formatted = `Day ${day + 1} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { day, hour, minute, second, time_of_day_s: tod, total_s: clock.total_s, day_length_s: dayLength, formatted };
}
function balancesOf(accounts) {
  return { buckme: accounts.buckme, cash: accounts.cash, total: accounts.buckme + accounts.cash };
}
function isAircraftCategory(category) {
  return typeof category === 'string' && AIRCRAFT_CATEGORY_RE.test(category);
}
function aircraftIds(state) {
  return state.vehicles.order.filter((id) => {
    const reg = state.vehicles.owned[id];
    return Boolean(reg && (reg.is_aircraft === true || isAircraftCategory(reg.category)));
  });
}
function ownsAircraft(state) {
  return aircraftIds(state).length > 0;
}
function activeCrimes(state, memorySeconds) {
  return state.wanted.crimes.filter((crime) => state.clock.total_s - crime.at_s <= memorySeconds);
}
function cleanRecordOf(state, memorySeconds) {
  const active = activeCrimes(state, memorySeconds);
  const level = state.wanted.level;
  const illegal = state.player.illegal_activity_flag;
  let reason = 'clean';
  if (level > 0) reason = 'wanted';
  else if (active.length > 0) reason = 'recent_crime';
  else if (illegal) reason = 'illegal_activity';
  return {
    clean: level === 0 && active.length === 0 && !illegal,
    wanted_level: level,
    active_crimes: active.length,
    illegal_activity: illegal,
    reason,
  };
}
function raiseWanted(state, maxLevel, { type, description = null, position = null }) {
  state.wanted.level = Math.min(maxLevel, state.wanted.level + 1);
  const crime = {
    id: `crime_${state.wanted.next_crime_id}`,
    type,
    description: description ?? null,
    at_s: state.clock.total_s,
    position: position ? { x: position.x, y: position.y, z: position.z } : { ...state.player.position },
  };
  state.wanted.next_crime_id += 1;
  state.wanted.crimes.push(crime);
  if (state.wanted.crimes.length > MAX_CRIMES) state.wanted.crimes = state.wanted.crimes.slice(-MAX_CRIMES);
  state.stats.crimes_reported += 1;
  return crime;
}
function evaluateAirportWeapons(state, maxLevel) {
  if (state.player.zone !== 'airport' || !state.inventory.carrying) {
    return { exempt: false, crime_reported: false, crime: null };
  }
  if (ownsAircraft(state)) {
    state.stats.crimes_suppressed += 1;
    return { exempt: true, crime_reported: false, crime: null };
  }
  const crime = raiseWanted(state, maxLevel, { type: 'carrying_weapon_at_airport' });
  return { exempt: false, crime_reported: true, crime };
}
function pushHistory(list, entry, max) {
  list.push(entry);
  if (list.length > max) list.splice(0, list.length - max);
}
function resolveFeeBps(ctx, explicit) {
  const min = ctx.cfg('minRegistrationFeeBps') ?? 200;
  const max = ctx.cfg('maxRegistrationFeeBps') ?? 500;
  const bps = explicit !== undefined ? explicit : ctx.cfg('registrationFeeBps');
  if (!Number.isInteger(bps) || bps < min || bps > max) {
    fail(ERROR_CODES.GAME_ARG, `fee_rate_bps must be an integer in ${min}..${max}`, {
      fee_rate_bps: bps ?? null,
      min,
      max,
    });
  }
  return bps;
}
function computeFee(price, bps) {
  const raw = Math.round((price * bps) / 10000);
  return price > 0 ? Math.max(1, raw) : raw;
}
function freshState() {
  return {
    clock: { day: 0, time_of_day_s: 0, total_s: 0 },
    player: {
      position: { x: 0, y: 0, z: 0 },
      zone: null,
      current_vehicle_id: null,
      illegal_activity_flag: false,
      illegal_activity_note: null,
    },
    accounts: { buckme: 250000, cash: 25000 },
    wanted: { level: 0, crimes: [], next_crime_id: 1 },
    inventory: { weapons: { fist: 1 }, weapon_order: ['fist'], equipped: 'fist', carrying: false, armor: 0 },
    vehicles: { owned: {}, order: [] },
    keys: {},
    properties: { owned: {}, order: [] },
    prompts: { active: null, history: [], next_id: 1 },
    subtitles: { current: null, history: [], next_id: 1 },
    stats: {
      registrations: 0,
      fees_collected: 0,
      keys_granted: 0,
      vehicles_entered: 0,
      crimes_reported: 0,
      crimes_suppressed: 0,
      total_paid_buckme: 0,
      total_paid_cash: 0,
      prompts_answered: 0,
      subtitles_shown: 0,
      weapons_granted: 0,
      armor_granted: 0,
      properties_bought: 0,
      wanted_raises_from_owned_aircraft: 0,
    },
  };
}

export function createKit(kernel) {
  void kernel; // the kernel is injected by GameRuntime.registerKit; handlers use ctx.kernel

  const methods = {
    // -------------------------------------------------------------------- reads
    'game.getState': {
      kind: 'read',
      description: 'Return the complete GameKit state, the law dispatch kind (default|alternate) and the resource version.',
      handler: (ctx) => {
        const pointer = ctx.kernel.getVtable(DISPATCH_SLOT).pointer;
        return {
          ...structuredClone(ctx.state),
          lawDispatch: pointer === DISPATCH_ALTERNATE ? 'alternate' : 'default',
          resource_version: ctx.version,
        };
      },
    },
    'game.getRuntimeMemory': {
      kind: 'read',
      description:
        'Decode the simulated game.economy.config memory region (16 bytes LE): registration_fee_bps, max_wanted_level, crime_memory_seconds, day_length_seconds plus raw hex.',
      handler: (ctx) => {
        const buf = ctx.kernel.readMemory(MEMORY_REGION);
        return {
          registration_fee_bps: buf.readUInt32LE(0),
          max_wanted_level: buf.readUInt32LE(4),
          crime_memory_seconds: buf.readUInt32LE(8),
          day_length_seconds: buf.readUInt32LE(12),
          hex: buf.toString('hex'),
        };
      },
    },
    'game.getClock': {
      kind: 'read',
      description: 'Return the current simulated day clock with hour, minute, second, time_of_day_s, total_s and a formatted "Day N HH:MM" string.',
      handler: (ctx) => formatClock(ctx.state.clock, dayLengthOf(ctx)),
    },
    'game.getBalances': {
      kind: 'read',
      description: 'Return the buckme and cash account balances and their total.',
      handler: (ctx) => balancesOf(ctx.state.accounts),
    },
    'game.getWanted': {
      kind: 'read',
      description: 'Return the wanted level, configured maximum and active (non-pruned) crimes.',
      handler: (ctx) => {
        const memorySeconds = ctx.cfg('crimeMemorySeconds') ?? 600;
        const crimes = activeCrimes(ctx.state, memorySeconds);
        return {
          level: ctx.state.wanted.level,
          max_level: ctx.cfg('maxWantedLevel'),
          crimes: structuredClone(crimes),
          wanted: ctx.state.wanted.level > 0,
        };
      },
    },
    'game.getPlayer': {
      kind: 'read',
      description: 'Return the player world snapshot: position, zone, current vehicle, illegal activity, weapon state and owned-aircraft flag.',
      handler: (ctx) => {
        const p = ctx.state.player;
        const carrying = ctx.state.inventory.carrying;
        return {
          position: { ...p.position },
          zone: p.zone,
          current_vehicle_id: p.current_vehicle_id,
          illegal_activity: p.illegal_activity_flag,
          carrying_weapon: carrying,
          equipped_weapon: ctx.state.inventory.equipped,
          owns_aircraft: ownsAircraft(ctx.state),
          armed: carrying,
        };
      },
    },
    'game.getInventory': {
      kind: 'read',
      description: 'Return the weapon inventory in grant order, equipped weapon, carrying flag and armor.',
      handler: (ctx) => {
        const inv = ctx.state.inventory;
        return {
          weapons: inv.weapon_order.map((weapon) => ({ weapon, quantity: inv.weapons[weapon] ?? 0 })),
          equipped: inv.equipped,
          carrying: inv.carrying,
          armor: inv.armor,
        };
      },
    },
    'game.hasWeapon': {
      kind: 'read',
      description: 'Return whether the player owns a weapon, its quantity and whether it is currently carried.',
      args: ['weapon'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.weapon !== 'string' || a.weapon.trim().length < 1 || a.weapon.trim().length > 64) {
          fail(ERROR_CODES.GAME_ARG, 'weapon must be a non-empty string of 1..64 chars');
        }
        const weapon = a.weapon.trim();
        const inv = ctx.state.inventory;
        const owned = hasOwn(inv.weapons, weapon) && inv.weapons[weapon] > 0;
        return {
          weapon,
          owned,
          quantity: owned ? inv.weapons[weapon] : 0,
          carrying: inv.equipped === weapon && inv.carrying,
        };
      },
    },
    'game.getOwnedVehicles': {
      kind: 'read',
      description: 'List registered/owned vehicles in registration order.',
      handler: (ctx) => ({
        count: ctx.state.vehicles.order.length,
        order: [...ctx.state.vehicles.order],
        vehicles: ctx.state.vehicles.order.map((id) => structuredClone(ctx.state.vehicles.owned[id])).filter(Boolean),
      }),
    },
    'game.getVehicleRegistration': {
      kind: 'read',
      description: 'Return one vehicle registration record by vehicle_id.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.vehicle_id !== 'string' || !hasOwn(ctx.state.vehicles.owned, a.vehicle_id)) {
          fail(ERROR_CODES.GAME_NOT_FOUND, `vehicle registration not found: ${String(a.vehicle_id)}`, {
            vehicle_id: a.vehicle_id ?? null,
          });
        }
        return structuredClone(ctx.state.vehicles.owned[a.vehicle_id]);
      },
    },
    'game.hasVehicleKeys': {
      kind: 'read',
      description: 'Return whether the player holds keys for vehicle_id and whether the vehicle is registered as owned.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        return {
          vehicle_id: vehicleId,
          has_keys: hasOwn(ctx.state.keys, vehicleId),
          owned: hasOwn(ctx.state.vehicles.owned, vehicleId),
        };
      },
    },
    'game.canEnterVehicle': {
      kind: 'read',
      description: 'Return whether the player may enter vehicle_id (owned or holding keys) and why.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        const has_keys = hasOwn(ctx.state.keys, vehicleId);
        const owned = hasOwn(ctx.state.vehicles.owned, vehicleId);
        const allowed = has_keys || owned;
        return {
          allowed,
          has_keys,
          owned,
          reason: allowed ? 'owned_with_keys' : 'keys_required',
        };
      },
    },
    'game.getOwnedProperties': {
      kind: 'read',
      description: 'List owned properties in purchase order.',
      handler: (ctx) => ({
        count: ctx.state.properties.order.length,
        order: [...ctx.state.properties.order],
        properties: ctx.state.properties.order.map((id) => structuredClone(ctx.state.properties.owned[id])).filter(Boolean),
      }),
    },
    'game.getPrompt': {
      kind: 'read',
      description: 'Return the active Accept/Decline prompt or null.',
      handler: (ctx) => ({ active: structuredClone(ctx.state.prompts.active) }),
    },
    'game.getSubtitle': {
      kind: 'read',
      description: 'Return the currently displayed subtitle or null.',
      handler: (ctx) => ({ active: structuredClone(ctx.state.subtitles.current) }),
    },
    'game.getSubtitles': {
      kind: 'read',
      description: 'Return the most recent subtitle history entries (default 20, max 64).',
      args: ['limit?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const max = ctx.cfg('maxSubtitleHistory') ?? 64;
        let limit = 20;
        if (a.limit !== undefined) {
          if (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > max) {
            fail(ERROR_CODES.GAME_ARG, `limit must be an integer in 1..${max}`);
          }
          limit = a.limit;
        }
        const history = ctx.state.subtitles.history;
        const subtitles = structuredClone(history.slice(-limit));
        return { count: subtitles.length, subtitles };
      },
    },
    'game.getAirportPrivileges': {
      kind: 'read',
      description: 'Return airport policy flags: owned aircraft ids, weapon exemption and no-wanted policy for owned aircraft.',
      handler: (ctx) => {
        const ids = aircraftIds(ctx.state);
        return {
          owns_aircraft: ids.length > 0,
          aircraft_owned_ids: ids,
          airport_weapon_exempt: true,
          owned_aircraft_no_wanted: true,
          zone: ctx.state.player.zone,
        };
      },
    },
    'game.isCleanRecord': {
      kind: 'read',
      description: 'Return whether the player has a clean record (no wanted level, no active crimes, no illegal activity flag) and the reason.',
      handler: (ctx) => cleanRecordOf(ctx.state, ctx.cfg('crimeMemorySeconds') ?? 600),
    },
    'game.computeRegistrationFee': {
      kind: 'read',
      description: 'Quote a vehicle registration fee for price at fee_rate_bps (200..500, default config registrationFeeBps): round(price*bps/10000), minimum 1.',
      args: ['price', 'fee_rate_bps?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const price = validatePrice(a.price);
        const bps = resolveFeeBps(ctx, a.fee_rate_bps);
        const fee = computeFee(price, bps);
        return { price, fee_rate_bps: bps, rate_percent: bps / 100, fee };
      },
    },

    // ------------------------------------------------------------------- writes
    'game.advanceTime': {
      kind: 'write',
      description: 'Advance the simulated clock by seconds (0..7 days), recompute day/time, expire prompt/subtitle and prune old crimes.',
      args: ['seconds'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const maxSeconds = 7 * 86400;
        if (!isFiniteNumber(a.seconds) || a.seconds < 0 || a.seconds > maxSeconds) {
          fail(ERROR_CODES.GAME_ARG, `seconds must be a finite number in 0..${maxSeconds}`);
        }
        const dayLength = dayLengthOf(ctx);
        const memorySeconds = ctx.cfg('crimeMemorySeconds') ?? 600;
        const maxPromptHistory = ctx.cfg('maxPromptHistory') ?? 64;
        const maxSubtitleHistory = ctx.cfg('maxSubtitleHistory') ?? 64;
        let expiredPrompt = false;
        let expiredSubtitle = false;
        let prunedCrimes = 0;
        const next = ctx.mutate((s) => {
          const total = s.clock.total_s + a.seconds;
          const fields = clockFields(total, dayLength);
          s.clock.day = fields.day;
          s.clock.time_of_day_s = fields.time_of_day_s;
          s.clock.total_s = total;

          if (s.prompts.active && s.prompts.active.expires_at_s !== null && total >= s.prompts.active.expires_at_s) {
            pushHistory(
              s.prompts.history,
              { ...s.prompts.active, expired: true, expired_at_s: total },
              maxPromptHistory,
            );
            s.prompts.active = null;
            expiredPrompt = true;
          }

          const cur = s.subtitles.current;
          if (cur && total >= cur.expires_at_s) {
            pushHistory(
              s.subtitles.history,
              { ...cur, expired: true, expired_at_s: total },
              maxSubtitleHistory,
            );
            s.subtitles.current = null;
            expiredSubtitle = true;
          }

          const kept = [];
          for (const crime of s.wanted.crimes) {
            if (total - crime.at_s <= memorySeconds) kept.push(crime);
            else prunedCrimes += 1;
          }
          if (prunedCrimes > 0) s.wanted.crimes = kept;
        });
        const clock = { ...next.clock };
        ctx.emit('time', { clock, expired_prompt: expiredPrompt, expired_subtitle: expiredSubtitle, pruned_crimes: prunedCrimes });
        return { clock, expired_prompt: expiredPrompt, expired_subtitle: expiredSubtitle, pruned_crimes: prunedCrimes };
      },
    },
    'game.setPlayerPosition': {
      kind: 'write',
      description: 'Set the player world position (finite x, y, z).',
      args: ['x', 'y', 'z'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!isVec3(a)) fail(ERROR_CODES.GAME_ARG, 'position must be an object with finite x, y and z numbers');
        const position = { x: a.x, y: a.y, z: a.z };
        ctx.mutate((s) => {
          s.player.position = { ...position };
        });
        ctx.emit('player', { position: { ...position } });
        return { ...position };
      },
    },
    'game.setZone': {
      kind: 'write',
      description: 'Set the player zone (null|city|airport|military_base|dock|property); entering the airport while carrying evaluates the airport weapon policy.',
      args: ['zone'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!ZONES.includes(a.zone)) {
          fail(ERROR_CODES.GAME_ARG, `zone must be one of ${ZONES.map((z) => String(z)).join('|')}`, { zone: a.zone ?? null });
        }
        const maxLevel = ctx.cfg('maxWantedLevel');
        let evalResult = { exempt: false, crime_reported: false, crime: null };
        let zoneResult;
        const next = ctx.mutate((s) => {
          s.player.zone = a.zone;
          evalResult = evaluateAirportWeapons(s, maxLevel);
          zoneResult = {
            zone: s.player.zone,
            carrying_weapon: s.inventory.carrying,
            weapon_exempt: evalResult.exempt,
            wanted_level: s.wanted.level,
            crime_reported: evalResult.crime_reported,
          };
        });
        void next;
        ctx.emit('player', { zone: zoneResult.zone, position: { ...ctx.state.player.position } });
        if (zoneResult.zone === 'airport') {
          ctx.emit('airport', {
            zone: 'airport',
            carrying_weapon: zoneResult.carrying_weapon,
            weapon_exempt: zoneResult.weapon_exempt,
            crime_reported: zoneResult.crime_reported,
          });
        }
        if (zoneResult.crime_reported) {
          ctx.emit('wanted', { type: 'carrying_weapon_at_airport', level: zoneResult.wanted_level, crime: evalResult.crime });
        }
        return zoneResult;
      },
    },
    'game.setBalance': {
      kind: 'write',
      description: 'Set an account balance (method buckme|cash) to an amount in 0..maxCredits.',
      args: ['method', 'amount'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const method = requirePaymentMethod(a.method);
        const maxCredits = ctx.cfg('maxCredits');
        if (!isFiniteNumber(a.amount) || a.amount < 0 || a.amount > maxCredits) {
          fail(ERROR_CODES.GAME_ARG, `amount must be a finite number in 0..${maxCredits}`);
        }
        const next = ctx.mutate((s) => {
          s.accounts[method] = a.amount;
        });
        const balances = balancesOf(next.accounts);
        ctx.emit('economy', { action: 'set', method, amount: a.amount, balances });
        return balances;
      },
    },
    'game.credit': {
      kind: 'write',
      description: 'Credit an account (method buckme|cash) by amount > 0, capped at maxCredits (GAME_LIMIT when exceeded).',
      args: ['method', 'amount', 'reason?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const method = requirePaymentMethod(a.method);
        if (!isFiniteNumber(a.amount) || a.amount <= 0) fail(ERROR_CODES.GAME_ARG, 'amount must be a finite number >0');
        const reason = validateReason(a.reason);
        const maxCredits = ctx.cfg('maxCredits');
        const current = ctx.state.accounts[method];
        if (current + a.amount > maxCredits) {
          fail(ERROR_CODES.GAME_LIMIT, `credit would exceed maxCredits (${maxCredits})`, {
            method,
            balance: current,
            amount: a.amount,
            max: maxCredits,
          });
        }
        const next = ctx.mutate((s) => {
          s.accounts[method] += a.amount;
        });
        const balances = balancesOf(next.accounts);
        ctx.emit('economy', { action: 'credit', method, amount: a.amount, balances, reason });
        return { method, amount: a.amount, balance: next.accounts[method], balances, reason };
      },
    },
    'game.debit': {
      kind: 'write',
      description: 'Debit an account (method buckme|cash) by amount > 0; fails GAME_INSUFFICIENT_FUNDS when balance < amount and tracks total_paid_*.',
      args: ['method', 'amount', 'reason?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const method = requirePaymentMethod(a.method);
        if (!isFiniteNumber(a.amount) || a.amount <= 0) fail(ERROR_CODES.GAME_ARG, 'amount must be a finite number >0');
        const reason = validateReason(a.reason);
        const balance = ctx.state.accounts[method];
        if (balance < a.amount) {
          fail(ERROR_CODES.GAME_INSUFFICIENT_FUNDS, `insufficient ${method} funds`, {
            method,
            balance,
            required: a.amount,
            shortfall: a.amount - balance,
          });
        }
        const next = ctx.mutate((s) => {
          s.accounts[method] -= a.amount;
          if (method === 'buckme') s.stats.total_paid_buckme += a.amount;
          else s.stats.total_paid_cash += a.amount;
        });
        const balances = balancesOf(next.accounts);
        ctx.emit('economy', { action: 'debit', method, amount: a.amount, balances, reason });
        return { method, amount: a.amount, balance: next.accounts[method], balances, reason };
      },
    },
    'game.setWantedLevel': {
      kind: 'write',
      description: 'Set the wanted level (integer 0..maxWantedLevel); level 0 clears the crime log.',
      args: ['level'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const maxLevel = ctx.cfg('maxWantedLevel');
        if (!Number.isInteger(a.level) || a.level < 0 || a.level > maxLevel) {
          fail(ERROR_CODES.GAME_ARG, `wanted level must be an integer in 0..${maxLevel}`);
        }
        ctx.mutate((s) => {
          s.wanted.level = a.level;
          if (a.level === 0) s.wanted.crimes = [];
        });
        ctx.emit('wanted', { level: a.level, cleared: a.level === 0 });
        return { level: a.level };
      },
    },
    'game.setIllegalActivity': {
      kind: 'write',
      description: 'Set the illegal-activity flag (boolean) and optional note; returns the flag and clean record status.',
      args: ['active', 'note?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.active !== 'boolean') fail(ERROR_CODES.GAME_ARG, 'active must be boolean');
        let note = null;
        if (a.note !== undefined && a.note !== null) {
          if (typeof a.note !== 'string' || a.note.length < 1 || a.note.length > 200) {
            fail(ERROR_CODES.GAME_ARG, 'note must be a string of 1..200 chars or null');
          }
          note = a.note;
        }
        const next = ctx.mutate((s) => {
          s.player.illegal_activity_flag = a.active;
          s.player.illegal_activity_note = a.active ? note : null;
        });
        const clean = cleanRecordOf(next, ctx.cfg('crimeMemorySeconds') ?? 600).clean;
        ctx.emit('player', { illegal_activity: a.active, note: next.player.illegal_activity_note, clean });
        return { illegal_activity: a.active, clean };
      },
    },
    'game.reportCrime': {
      kind: 'write',
      description:
        'Report a crime type (1..64 chars) with optional description/position; raises wanted by 1 and records a crime. carrying_weapon_at_airport is suppressed at the airport when the player owns an aircraft.',
      args: ['type', 'description?', 'position?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.type !== 'string') fail(ERROR_CODES.GAME_ARG, 'type must be a non-empty string of 1..64 chars');
        const type = a.type.trim();
        if (type.length < 1 || type.length > 64) fail(ERROR_CODES.GAME_ARG, 'type must be a non-empty string of 1..64 chars');
        let description = null;
        if (a.description !== undefined && a.description !== null) {
          if (typeof a.description !== 'string' || a.description.length < 1 || a.description.length > 240) {
            fail(ERROR_CODES.GAME_ARG, 'description must be a string of 1..240 chars');
          }
          description = a.description;
        }
        let position = null;
        if (a.position !== undefined) {
          if (!isVec3(a.position)) fail(ERROR_CODES.GAME_ARG, 'position must be an object with finite x, y and z numbers');
          position = { x: a.position.x, y: a.position.y, z: a.position.z };
        }
        if (type === 'carrying_weapon_at_airport' && ctx.state.player.zone === 'airport' && ownsAircraft(ctx.state)) {
          const level = ctx.state.wanted.level;
          ctx.mutate((s) => {
            s.stats.crimes_suppressed += 1;
          });
          ctx.emit('airport', { suppressed: true, type, wanted_level: level });
          return {
            suppressed: true,
            wanted_level: level,
            reason: 'owned_aircraft_airport_weapon_exemption',
            crime: null,
          };
        }
        const maxLevel = ctx.cfg('maxWantedLevel');
        let crime;
        let level;
        ctx.mutate((s) => {
          crime = raiseWanted(s, maxLevel, { type, description, position });
          level = s.wanted.level;
        });
        ctx.emit('wanted', { type, level, crime, suppressed: false });
        return { suppressed: false, wanted_level: level, wanted: true, crime: structuredClone(crime) };
      },
    },
    'game.setWeaponCarried': {
      kind: 'write',
      description:
        'Set whether the player is carrying a weapon; carrying requires an owned weapon (defaults to equipped non-fist or first owned non-fist). At the airport this raises wanted unless the player owns an aircraft (exempt).',
      args: ['carried', 'weapon?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.carried !== 'boolean') fail(ERROR_CODES.GAME_ARG, 'carried must be boolean');
        if (a.carried === false) {
          ctx.mutate((s) => {
            s.inventory.carrying = false;
          });
          ctx.emit('weapon', { carrying: false, equipped: ctx.state.inventory.equipped });
          return {
            carrying: false,
            equipped: ctx.state.inventory.equipped,
            at_airport: ctx.state.player.zone === 'airport',
            exempt: false,
            wanted_level: ctx.state.wanted.level,
          };
        }
        const inv = ctx.state.inventory;
        let weapon;
        if (a.weapon !== undefined) {
          if (typeof a.weapon !== 'string' || a.weapon.trim().length < 1 || a.weapon.trim().length > 64) {
            fail(ERROR_CODES.GAME_ARG, 'weapon must be a non-empty string of 1..64 chars');
          }
          weapon = a.weapon.trim();
        } else if (inv.equipped !== 'fist') {
          weapon = inv.equipped;
        } else {
          weapon =
            inv.weapon_order.find((w) => w !== 'fist' && hasOwn(inv.weapons, w) && inv.weapons[w] > 0) ?? null;
          if (weapon === null) fail(ERROR_CODES.GAME_NOT_FOUND, 'no owned non-fist weapon available to carry');
        }
        if (!hasOwn(inv.weapons, weapon) || inv.weapons[weapon] <= 0) {
          fail(ERROR_CODES.GAME_NOT_FOUND, `weapon not owned: ${weapon}`, { weapon });
        }
        const maxLevel = ctx.cfg('maxWantedLevel');
        let evalResult = { exempt: false, crime_reported: false, crime: null };
        let result;
        ctx.mutate((s) => {
          s.inventory.carrying = true;
          s.inventory.equipped = weapon;
          evalResult = evaluateAirportWeapons(s, maxLevel);
          result = {
            carrying: s.inventory.carrying,
            equipped: s.inventory.equipped,
            at_airport: s.player.zone === 'airport',
            exempt: evalResult.exempt,
            wanted_level: s.wanted.level,
          };
        });
        ctx.emit('weapon', { carrying: true, equipped: weapon });
        if (result.at_airport) {
          ctx.emit('airport', {
            carrying_weapon: true,
            weapon_exempt: evalResult.exempt,
            crime_reported: evalResult.crime_reported,
          });
        }
        if (evalResult.crime_reported) {
          ctx.emit('wanted', { type: 'carrying_weapon_at_airport', level: result.wanted_level, crime: evalResult.crime });
        }
        return result;
      },
    },
    'game.giveWeapon': {
      kind: 'write',
      description: 'Grant a weapon (non-empty 1..64 chars) with quantity integer 1..999 (default 1); tracks weapons_granted.',
      args: ['weapon', 'quantity?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.weapon !== 'string') fail(ERROR_CODES.GAME_ARG, 'weapon must be a non-empty string of 1..64 chars');
        const weapon = a.weapon.trim();
        if (weapon.length < 1 || weapon.length > 64) fail(ERROR_CODES.GAME_ARG, 'weapon must be a non-empty string of 1..64 chars');
        const quantity = a.quantity === undefined ? 1 : a.quantity;
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
          fail(ERROR_CODES.GAME_ARG, 'quantity must be an integer in 1..999');
        }
        let total;
        ctx.mutate((s) => {
          const inv = s.inventory;
          if (!hasOwn(inv.weapons, weapon)) inv.weapon_order.push(weapon);
          inv.weapons[weapon] = (hasOwn(inv.weapons, weapon) ? inv.weapons[weapon] : 0) + quantity;
          total = inv.weapons[weapon];
          s.stats.weapons_granted += quantity;
        });
        ctx.emit('weapon', { action: 'grant', weapon, quantity, total });
        return { weapon, quantity, total, owned: true };
      },
    },
    'game.giveArmor': {
      kind: 'write',
      description: 'Add armor (number 0..100, default 100), capped at 100; returns final armor, added delta and previous armor.',
      args: ['armor?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const armor = a.armor === undefined ? 100 : a.armor;
        if (!isFiniteNumber(armor) || armor < 0 || armor > 100) {
          fail(ERROR_CODES.GAME_ARG, 'armor must be a number in 0..100');
        }
        let previous;
        let finalArmor;
        let added;
        ctx.mutate((s) => {
          previous = s.inventory.armor;
          finalArmor = Math.min(100, previous + armor);
          added = finalArmor - previous;
          s.inventory.armor = finalArmor;
          if (added > 0) s.stats.armor_granted += 1;
        });
        ctx.emit('weapon', { action: 'armor', armor: finalArmor, added, previous });
        return { armor: finalArmor, added, previous };
      },
    },
    'game.registerVehicle': {
      kind: 'write',
      description:
        'Register a vehicle for the player: validates vehicle_id/price/category, requires the vehicle in VehicleKit state when the vehicle resource is loaded, rejects duplicates, debits the registration fee (2–5%), grants ownership and keys, and records the registration.',
      args: ['vehicle_id', 'price', 'model?', 'category?', 'is_aircraft?', 'fee_rate_bps?', 'payment_method?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        const price = validatePrice(a.price);
        let category = 'land';
        if (a.category !== undefined) {
          if (typeof a.category !== 'string' || a.category.trim().length < 1 || a.category.trim().length > 32) {
            fail(ERROR_CODES.GAME_ARG, 'category must be a string of 1..32 chars');
          }
          category = a.category.trim();
        }
        let model = null;
        if (a.model !== undefined && a.model !== null) {
          if (typeof a.model !== 'string' || a.model.length < 1 || a.model.length > 64) {
            fail(ERROR_CODES.GAME_ARG, 'model must be a string of 1..64 chars or null');
          }
          model = a.model;
        }
        if (a.is_aircraft !== undefined && typeof a.is_aircraft !== 'boolean') {
          fail(ERROR_CODES.GAME_ARG, 'is_aircraft must be boolean');
        }
        const paymentMethod = requirePaymentMethod(a.payment_method === undefined ? 'buckme' : a.payment_method);
        const bps = resolveFeeBps(ctx, a.fee_rate_bps);
        if (hasOwn(ctx.state.vehicles.owned, vehicleId)) {
          fail(ERROR_CODES.GAME_STATE, `vehicle already registered: ${vehicleId}`, { vehicle_id: vehicleId });
        }
        if (ctx.kernel.hasResource('vehicle')) {
          const vehicleState = ctx.kernel.getResource('vehicle').state;
          if (!vehicleState || !isPlainObject(vehicleState.vehicles) || !hasOwn(vehicleState.vehicles, vehicleId)) {
            fail(ERROR_CODES.GAME_NOT_FOUND, `vehicle not found in VehicleKit: ${vehicleId}`, { vehicle_id: vehicleId });
          }
        }
        const fee = computeFee(price, bps);
        const balance = ctx.state.accounts[paymentMethod];
        if (balance < fee) {
          fail(ERROR_CODES.GAME_INSUFFICIENT_FUNDS, `insufficient ${paymentMethod} funds for registration fee`, {
            method: paymentMethod,
            balance,
            required: fee,
            shortfall: fee - balance,
          });
        }
        const isAircraft = isAircraftCategory(category) || a.is_aircraft === true;
        let registration;
        let keys;
        let balances;
        ctx.mutate((s) => {
          s.accounts[paymentMethod] -= fee;
          s.stats.fees_collected += fee;
          if (paymentMethod === 'buckme') s.stats.total_paid_buckme += fee;
          else s.stats.total_paid_cash += fee;
          registration = {
            vehicle_id: vehicleId,
            owner: 'player',
            model,
            category,
            is_aircraft: isAircraft,
            price,
            fee_rate_bps: bps,
            fee,
            payment_method: paymentMethod,
            registered_at_s: s.clock.total_s,
            registered_day: s.clock.day,
          };
          s.vehicles.owned[vehicleId] = registration;
          s.vehicles.order.push(vehicleId);
          keys = {
            vehicle_id: vehicleId,
            source: 'vibay_purchase',
            granted_at_s: s.clock.total_s,
            granted_day: s.clock.day,
          };
          s.keys[vehicleId] = keys;
          s.stats.registrations += 1;
          s.stats.keys_granted += 1;
          balances = balancesOf(s.accounts);
        });
        ctx.emit('vehicle', { action: 'register', vehicle_id: vehicleId, fee, payment_method: paymentMethod });
        ctx.emit('economy', { action: 'registration_fee', method: paymentMethod, amount: fee, balances });
        ctx.emit('key', { action: 'grant', vehicle_id: vehicleId, source: 'vibay_purchase' });
        return {
          registration: structuredClone(registration),
          fee,
          keys: structuredClone(keys),
          balances,
          unlocked_by_keys: true,
        };
      },
    },
    'game.grantVehicleKeys': {
      kind: 'write',
      description: 'Grant vehicle keys for vehicle_id (idempotent). Returns existing keys with granted=false when already held.',
      args: ['vehicle_id', 'source?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        let source = 'manual';
        if (a.source !== undefined) {
          if (typeof a.source !== 'string' || a.source.trim().length < 1 || a.source.trim().length > 64) {
            fail(ERROR_CODES.GAME_ARG, 'source must be a string of 1..64 chars');
          }
          source = a.source.trim();
        }
        if (hasOwn(ctx.state.keys, vehicleId)) {
          return {
            vehicle_id: vehicleId,
            granted: false,
            already_had_keys: true,
            keys: structuredClone(ctx.state.keys[vehicleId]),
          };
        }
        let keys;
        ctx.mutate((s) => {
          keys = {
            vehicle_id: vehicleId,
            source,
            granted_at_s: s.clock.total_s,
            granted_day: s.clock.day,
          };
          s.keys[vehicleId] = keys;
          s.stats.keys_granted += 1;
        });
        ctx.emit('key', { action: 'grant', vehicle_id: vehicleId, source });
        return { vehicle_id: vehicleId, granted: true, already_had_keys: false, keys: structuredClone(keys) };
      },
    },
    'game.unlockVehicle': {
      kind: 'write',
      description: 'Unlock vehicle_id via keys when the player holds keys or owns the vehicle; otherwise fails GAME_LOCKED.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        const hasKeys = hasOwn(ctx.state.keys, vehicleId);
        const owned = hasOwn(ctx.state.vehicles.owned, vehicleId);
        if (!hasKeys && !owned) {
          fail(ERROR_CODES.GAME_LOCKED, `vehicle is locked: ${vehicleId}`, { vehicle_id: vehicleId });
        }
        ctx.emit('key', { action: 'unlock', vehicle_id: vehicleId });
        return { vehicle_id: vehicleId, unlocked: true, method: 'keys' };
      },
    },
    'game.enterVehicle': {
      kind: 'write',
      description:
        'Enter vehicle_id: owned aircraft never raise wanted or crime stats; owned land vehicles and unowned vehicles enter without theft crime. Idempotent for the current vehicle.',
      args: ['vehicle_id'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const vehicleId = validateId(a.vehicle_id, 'vehicle_id');
        const registration = hasOwn(ctx.state.vehicles.owned, vehicleId)
          ? ctx.state.vehicles.owned[vehicleId]
          : null;
        const owned = registration !== null;
        const ownedAircraft = Boolean(
          registration && (registration.is_aircraft === true || isAircraftCategory(registration.category)),
        );
        const buildResult = (wantedLevel) => ({
          vehicle_id: vehicleId,
          entered: true,
          owned,
          owned_aircraft: ownedAircraft,
          wanted_raised: false,
          crime_stats_updated: false,
          wanted_level: wantedLevel,
        });
        if (ctx.state.player.current_vehicle_id === vehicleId) {
          return buildResult(ctx.state.wanted.level);
        }
        let result;
        ctx.mutate((s) => {
          s.player.current_vehicle_id = vehicleId;
          s.stats.vehicles_entered += 1;
          if (ownedAircraft) {
            // Owned aircraft explicitly never raise wanted or crime stats.
            s.stats.wanted_raises_from_owned_aircraft = s.stats.wanted_raises_from_owned_aircraft;
          }
          result = buildResult(s.wanted.level);
        });
        ctx.emit('vehicle', {
          action: 'enter',
          vehicle_id: vehicleId,
          owned,
          owned_aircraft: ownedAircraft,
          wanted_raised: false,
        });
        return result;
      },
    },
    'game.exitVehicle': {
      kind: 'write',
      description: 'Leave the current vehicle, clearing player.current_vehicle_id.',
      handler: (ctx) => {
        if (ctx.state.player.current_vehicle_id !== null) {
          ctx.mutate((s) => {
            s.player.current_vehicle_id = null;
          });
          ctx.emit('vehicle', { action: 'exit', vehicle_id: null });
        }
        return { exited: true, current_vehicle_id: null };
      },
    },
    'game.registerProperty': {
      kind: 'write',
      description:
        'Purchase and register a property (property_id 1..64, price > 0, payment_method buckme|cash); debits the price, enforces maxOwnedProperties, and records the property ledger entry.',
      args: ['property_id', 'price', 'payment_method?', 'name?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const propertyId = validateId(a.property_id, 'property_id');
        const price = validatePrice(a.price);
        const paymentMethod = requirePaymentMethod(a.payment_method === undefined ? 'buckme' : a.payment_method);
        let name = propertyId;
        if (a.name !== undefined && a.name !== null) {
          if (typeof a.name !== 'string' || a.name.trim().length < 1 || a.name.trim().length > 64) {
            fail(ERROR_CODES.GAME_ARG, 'name must be a string of 1..64 chars');
          }
          name = a.name.trim();
        }
        if (hasOwn(ctx.state.properties.owned, propertyId)) {
          fail(ERROR_CODES.GAME_STATE, `property already owned: ${propertyId}`, { property_id: propertyId });
        }
        const maxProperties = ctx.cfg('maxOwnedProperties') ?? 64;
        if (ctx.state.properties.order.length >= maxProperties) {
          fail(ERROR_CODES.GAME_LIMIT, `owned property limit reached (${maxProperties})`, {
            limit: maxProperties,
            count: ctx.state.properties.order.length,
          });
        }
        const balance = ctx.state.accounts[paymentMethod];
        if (balance < price) {
          fail(ERROR_CODES.GAME_INSUFFICIENT_FUNDS, `insufficient ${paymentMethod} funds for property`, {
            method: paymentMethod,
            balance,
            required: price,
            shortfall: price - balance,
          });
        }
        let property;
        let balances;
        ctx.mutate((s) => {
          s.accounts[paymentMethod] -= price;
          if (paymentMethod === 'buckme') s.stats.total_paid_buckme += price;
          else s.stats.total_paid_cash += price;
          property = {
            property_id: propertyId,
            name,
            price,
            payment_method: paymentMethod,
            purchased_at_s: s.clock.total_s,
            purchased_day: s.clock.day,
          };
          s.properties.owned[propertyId] = property;
          s.properties.order.push(propertyId);
          s.stats.properties_bought += 1;
          balances = balancesOf(s.accounts);
        });
        ctx.emit('property', { action: 'buy', property_id: propertyId, price, payment_method: paymentMethod });
        ctx.emit('economy', { action: 'property_purchase', method: paymentMethod, amount: price, balances });
        return { property: structuredClone(property), balances };
      },
    },
    'game.showSubtitle': {
      kind: 'write',
      description: 'Show a subtitle (text 1..maxSubtitleLength after trim, optional speaker 1..40, duration_s 0.5..60 default 6); the previous current subtitle moves to history.',
      args: ['text', 'speaker?', 'duration_s?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.text !== 'string') fail(ERROR_CODES.GAME_ARG, 'text must be a string');
        const text = a.text.trim();
        const maxLen = ctx.cfg('maxSubtitleLength') ?? 240;
        if (text.length < 1 || text.length > maxLen) fail(ERROR_CODES.GAME_ARG, `text must be 1..${maxLen} chars`);
        let speaker = null;
        if (a.speaker !== undefined && a.speaker !== null) {
          if (typeof a.speaker !== 'string') fail(ERROR_CODES.GAME_ARG, 'speaker must be a string of 1..40 chars');
          const trimmed = a.speaker.trim();
          if (trimmed.length < 1 || trimmed.length > 40) fail(ERROR_CODES.GAME_ARG, 'speaker must be a string of 1..40 chars');
          speaker = trimmed;
        }
        const duration = a.duration_s === undefined ? 6 : a.duration_s;
        if (!isFiniteNumber(duration) || duration < 0.5 || duration > 60) {
          fail(ERROR_CODES.GAME_ARG, 'duration_s must be a finite number in 0.5..60');
        }
        const maxHistory = ctx.cfg('maxSubtitleHistory') ?? 64;
        let subtitle;
        ctx.mutate((s) => {
          if (s.subtitles.current) {
            pushHistory(s.subtitles.history, { ...s.subtitles.current }, maxHistory);
          }
          subtitle = {
            id: `sub_${s.subtitles.next_id}`,
            text,
            speaker,
            shown_at_s: s.clock.total_s,
            expires_at_s: s.clock.total_s + duration,
          };
          s.subtitles.next_id += 1;
          s.subtitles.current = subtitle;
          s.stats.subtitles_shown += 1;
        });
        ctx.emit('subtitle', { action: 'show', id: subtitle.id, speaker: subtitle.speaker });
        return structuredClone(subtitle);
      },
    },
    'game.clearSubtitle': {
      kind: 'write',
      description: 'Clear the currently displayed subtitle, returning whether one was cleared and the previous subtitle.',
      handler: (ctx) => {
        const previous = ctx.state.subtitles.current;
        if (previous === null) {
          return { cleared: false, previous: null };
        }
        ctx.mutate((s) => {
          s.subtitles.current = null;
        });
        ctx.emit('subtitle', { action: 'clear', id: previous.id });
        return { cleared: true, previous: structuredClone(previous) };
      },
    },
    'game.showChoice': {
      kind: 'write',
      description:
        'Show an Accept/Decline style choice prompt with 1..maxPromptOptions options (unique ids and keys case-insensitively); fails GAME_PROMPT_BUSY when a prompt is already active.',
      args: ['prompt', 'options', 'context?', 'timeout_s?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (ctx.state.prompts.active !== null) {
          fail(ERROR_CODES.GAME_PROMPT_BUSY, 'a prompt is already active', { active_prompt_id: ctx.state.prompts.active.prompt_id });
        }
        if (typeof a.prompt !== 'string') fail(ERROR_CODES.GAME_ARG, 'prompt must be a string of 1..200 chars');
        const prompt = a.prompt.trim();
        if (prompt.length < 1 || prompt.length > 200) fail(ERROR_CODES.GAME_ARG, 'prompt must be a string of 1..200 chars');
        const maxOptions = ctx.cfg('maxPromptOptions') ?? 4;
        if (!Array.isArray(a.options) || a.options.length < 1 || a.options.length > maxOptions) {
          fail(ERROR_CODES.GAME_ARG, `options must be an array of 1..${maxOptions} options`);
        }
        const seenIds = new Set();
        const seenKeys = new Set();
        const options = a.options.map((raw, index) => {
          if (!isPlainObject(raw)) fail(ERROR_CODES.GAME_ARG, `options[${index}] must be a plain object`);
          if (typeof raw.id !== 'string' || !PROMPT_ID_RE.test(raw.id)) {
            fail(ERROR_CODES.GAME_ARG, `options[${index}].id must match /^[A-Za-z0-9_-]{1,32}$/`);
          }
          if (typeof raw.label !== 'string') fail(ERROR_CODES.GAME_ARG, `options[${index}].label must be a string of 1..60 chars`);
          const label = raw.label.trim();
          if (label.length < 1 || label.length > 60) fail(ERROR_CODES.GAME_ARG, `options[${index}].label must be a string of 1..60 chars`);
          if (typeof raw.key !== 'string') fail(ERROR_CODES.GAME_ARG, `options[${index}].key must be a string of 1..16 chars`);
          const key = raw.key.trim().toUpperCase();
          if (key.length < 1 || key.length > 16) fail(ERROR_CODES.GAME_ARG, `options[${index}].key must be a string of 1..16 chars`);
          if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
            fail(ERROR_CODES.GAME_ARG, `options[${index}].enabled must be boolean`);
          }
          const idLower = raw.id.toLowerCase();
          const keyLower = key.toLowerCase();
          if (seenIds.has(idLower)) fail(ERROR_CODES.GAME_ARG, `duplicate option id: ${raw.id}`);
          if (seenKeys.has(keyLower)) fail(ERROR_CODES.GAME_ARG, `duplicate option key: ${key}`);
          seenIds.add(idLower);
          seenKeys.add(keyLower);
          return { id: raw.id, label, key, enabled: raw.enabled === undefined ? true : raw.enabled };
        });
        let context = {};
        if (a.context !== undefined) {
          if (!isPlainObject(a.context)) fail(ERROR_CODES.GAME_ARG, 'context must be a plain object');
          context = structuredClone(a.context);
        }
        let timeout = null;
        if (a.timeout_s !== undefined) {
          if (!isFiniteNumber(a.timeout_s) || a.timeout_s < 1 || a.timeout_s > 600) {
            fail(ERROR_CODES.GAME_ARG, 'timeout_s must be a finite number in 1..600');
          }
          timeout = a.timeout_s;
        }
        let promptEntry;
        ctx.mutate((s) => {
          promptEntry = {
            prompt_id: `prompt_${s.prompts.next_id}`,
            prompt,
            context,
            options,
            created_at_s: s.clock.total_s,
            expires_at_s: timeout === null ? null : s.clock.total_s + timeout,
          };
          s.prompts.next_id += 1;
          s.prompts.active = promptEntry;
        });
        ctx.emit('prompt', { action: 'shown', prompt_id: promptEntry.prompt_id });
        return structuredClone(promptEntry);
      },
    },
    'game.respondChoice': {
      kind: 'write',
      description:
        'Answer the active prompt by option_id or key (case-insensitive). Expired prompts are moved to history and fail GAME_STATE {expired:true}; unknown options fail GAME_NOT_FOUND; disabled options fail GAME_STATE.',
      args: ['prompt_id?', 'option_id?', 'key?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const active = ctx.state.prompts.active;
        if (active === null) fail(ERROR_CODES.GAME_STATE, 'no active prompt', {});
        if (a.prompt_id !== undefined && a.prompt_id !== active.prompt_id) {
          fail(ERROR_CODES.GAME_STATE, `prompt_id mismatch: expected ${active.prompt_id}`, {
            expected: active.prompt_id,
            got: a.prompt_id,
          });
        }
        const maxPromptHistory = ctx.cfg('maxPromptHistory') ?? 64;
        if (active.expires_at_s !== null && active.expires_at_s !== undefined && ctx.state.clock.total_s >= active.expires_at_s) {
          const expiredAt = ctx.state.clock.total_s;
          ctx.mutate((s) => {
            if (s.prompts.active && s.prompts.active.prompt_id === active.prompt_id) {
              pushHistory(s.prompts.history, { ...s.prompts.active, expired: true, expired_at_s: expiredAt }, maxPromptHistory);
              s.prompts.active = null;
            }
          });
          ctx.emit('prompt', { action: 'expired', prompt_id: active.prompt_id, expired_at_s: expiredAt });
          fail(ERROR_CODES.GAME_STATE, `prompt expired: ${active.prompt_id}`, { expired: true, prompt_id: active.prompt_id });
        }
        if (a.option_id === undefined && a.key === undefined) {
          fail(ERROR_CODES.GAME_ARG, 'respondChoice requires option_id or key');
        }
        if (a.option_id !== undefined && (typeof a.option_id !== 'string' || a.option_id.length === 0)) {
          fail(ERROR_CODES.GAME_ARG, 'option_id must be a non-empty string');
        }
        if (a.key !== undefined && (typeof a.key !== 'string' || a.key.trim().length === 0)) {
          fail(ERROR_CODES.GAME_ARG, 'key must be a non-empty string');
        }
        let option;
        if (a.option_id !== undefined) {
          option = active.options.find((o) => o.id === a.option_id);
        } else {
          const key = a.key.trim().toUpperCase();
          option = active.options.find((o) => o.key === key);
        }
        if (!option) {
          fail(ERROR_CODES.GAME_NOT_FOUND, 'unknown prompt option', {
            option_id: a.option_id ?? null,
            key: a.key ?? null,
            prompt_id: active.prompt_id,
          });
        }
        if (!option.enabled) {
          fail(ERROR_CODES.GAME_STATE, `prompt option is disabled: ${option.id}`, {
            option_id: option.id,
            disabled: true,
            prompt_id: active.prompt_id,
          });
        }
        const context = structuredClone(active.context);
        const answeredAt = ctx.state.clock.total_s;
        ctx.mutate((s) => {
          pushHistory(
            s.prompts.history,
            {
              prompt_id: s.prompts.active.prompt_id,
              prompt: s.prompts.active.prompt,
              option_id: option.id,
              label: option.label,
              key: option.key,
              context: structuredClone(s.prompts.active.context),
              answered_at_s: answeredAt,
              expired: false,
            },
            maxPromptHistory,
          );
          s.prompts.active = null;
          s.stats.prompts_answered += 1;
        });
        ctx.emit('prompt', { action: 'answered', prompt_id: active.prompt_id, option_id: option.id });
        return {
          prompt_id: active.prompt_id,
          option_id: option.id,
          label: option.label,
          key: option.key,
          context,
          answered: true,
        };
      },
    },
    'game.reset': {
      kind: 'write',
      description: 'Reset the whole GameKit state to fresh initial defaults.',
      handler: (ctx) => {
        const next = ctx.mutate((s) => {
          const fresh = freshState();
          for (const key of Object.keys(s)) delete s[key];
          Object.assign(s, fresh);
        });
        return { reset: true, ...structuredClone(next) };
      },
    },
  };

  const hooks = {
    'game.feeRate': {
      type: 'function_hook',
      target: 'game.computeRegistrationFee',
      description: 'Scale the quoted registration fee by params.scale (default 0.5) with a minimum of 1.',
      handler: (ctx, args = {}, params = {}) => {
        const base = ctx.kernel.getHandler('game.computeRegistrationFee').fn(ctx, args);
        const scale = typeof params.scale === 'number' && Number.isFinite(params.scale) ? params.scale : 0.5;
        const scaled = Math.max(1, Math.round(base.fee * scale));
        return {
          ...base,
          fee: scaled,
          base_fee: base.fee,
          hook: 'game.feeRate',
          scale,
        };
      },
    },
  };

  return {
    meta,
    initialState: () => freshState(),
    config: {
      registrationFeeBps: 300,
      minRegistrationFeeBps: 200,
      maxRegistrationFeeBps: 500,
      maxWantedLevel: 5,
      crimeMemorySeconds: 600,
      dayLengthSeconds: 86400,
      maxPromptOptions: 4,
      maxSubtitleLength: 240,
      maxCredits: 999999999,
      maxPromptHistory: 64,
      maxSubtitleHistory: 64,
      maxOwnedProperties: 64,
    },
    memoryRegions: [
      {
        id: MEMORY_REGION,
        name: 'Game economy config (registrationFeeBps, maxWantedLevel, crimeMemorySeconds, dayLengthSeconds)',
        baseAddress: 0x7ff600900000,
        hex: MEMORY_HEX,
      },
    ],
    vtables: {
      [DISPATCH_SLOT]: DISPATCH_DEFAULT,
    },
    methods,
    hooks,
  };
}
