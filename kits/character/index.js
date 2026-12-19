import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

export const meta = {
  name: 'character',
  version: '0.1.0',
  description:
    'CharacterKit — deterministic protagonist simulation: health, armor, stamina, animation state, equipment, appearance, inventory, stats and movement. Simulated in-memory only; no game files, engine memory or device APIs are touched.',
  permissions: { read: 'character.read', write: 'character.write' },
  errorCodes: [
    ERROR_CODES.CHARACTER_ARG,
    ERROR_CODES.CHARACTER_NOT_FOUND,
    ERROR_CODES.CHARACTER_STATE,
    ERROR_CODES.CHARACTER_UNSUPPORTED,
  ],
  probePoints: [
    'character.animation',
    'character.health',
    'character.damage',
    'character.equipment',
    'character.state',
    'character.step',
    'character.position',
  ],
  hotpatchCandidates: [
    {
      id: 'character.damageScaleConfig',
      patch_type: 'config_hot',
      target: { kit: 'character', key: 'damageScale' },
      description: 'Adjust the CharacterKit damageScale config multiplier (e.g. 1.0 -> 0.5 halves incoming damage).',
    },
    {
      id: 'character.damageScale',
      patch_type: 'function_hook',
      target: { kit: 'character', method: 'character.damage', hook: 'character.damageScale' },
      description: 'Hook character.damage with the CharacterKit damageScale function hook that scales the incoming amount.',
    },
    {
      id: 'character.statsConfigMemory',
      patch_type: 'memory_bytes',
      target: { kit: 'character', region: 'character.stats.config', offset: 8 },
      description: 'Patch the damageScaleBp uint32 word (hundredths: 100 = 1.00x) in the simulated stats config memory region.',
    },
    {
      id: 'character.animDispatch',
      patch_type: 'vtable',
      target: { kit: 'character', slot: 'character.anim.dispatch' },
      description: 'Swap the animation dispatch vtable pointer between the default and alternate dispatch targets.',
    },
    {
      id: 'character.stateIntercept',
      patch_type: 'api_intercept',
      target: { kit: 'character', method: 'character.getState' },
      description: 'Intercept character.getState to tag or inspect the returned state object.',
    },
  ],
};

const WEAPONS = Object.freeze(['fist', 'pistol', 'rifle', 'shotgun', 'bat', 'knife', 'camera', 'phone']);
const OUTFITS = Object.freeze(['casual', 'formal', 'street', 'beach', 'tactical', 'default']);
const STATES = Object.freeze(['onFoot', 'ragdoll', 'downed', 'cutscene', 'recovering']);
const STAT_KEYS = Object.freeze(['strength', 'driving', 'shooting', 'stamina']);
const SLOTS = Object.freeze(['weapon', 'outfit', 'accessories']);
const ANIMATION_BLOCKING_STATES = new Set(['downed', 'ragdoll', 'cutscene']);
const ANIMATION_NAME_RE = /^[a-z][a-z0-9_]{1,31}$/;

const MEMORY_REGION_ID = 'character.stats.config';
const MEMORY_BASE_ADDRESS = 0x7ff600600000;
// 16 bytes LE: maxHealth=100, maxArmor=100, damageScaleBp=100 (1.00x in hundredths), maxWantedLevel=5.
const MEMORY_HEX = '64000000640000006400000005000000';

const VTABLE_SLOT = 'character.anim.dispatch';
const VTABLE_DEFAULT_POINTER = 0x7ff600601000;
const VTABLE_ALTERNATE_POINTER = 0x7ff600601100;

function fail(code, message, details = {}) {
  throw new ViceKitError(code, message, details);
}

function requireObject(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    fail(ERROR_CODES.CHARACTER_ARG, 'arguments must be an object');
  }
  return args;
}

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function cleanZero(value) {
  return value === 0 ? 0 : value;
}

function normalizeYaw(yaw) {
  let normalized = ((((yaw + 180) % 360) + 360) % 360) - 180;
  if (normalized === -180) normalized = 180;
  return normalized;
}

function clockIso(ctx) {
  try {
    return ctx.kernel.clock().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function freshProtagonist(now = new Date().toISOString()) {
  return {
    model: 'default',
    health: 100,
    maxHealth: 100,
    armor: 0,
    maxArmor: 100,
    stamina: 100,
    maxStamina: 100,
    position: { x: 0, y: 0, z: 0 },
    rotation: { yaw: 0, pitch: 0, roll: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    state: 'onFoot',
    animation: { name: 'idle', speed: 1, loop: true, playing: false },
    equipment: { weapon: 'fist', outfit: 'casual', accessories: [] },
    stats: { strength: 1, driving: 1, shooting: 1, stamina: 1 },
    appearance: { hair: 'short', skin: 0, outfit: 'casual' },
    inventory: { weapons: ['fist'], items: [] },
    invincible: false,
    wantedLevel: 0,
    inVehicleId: null,
    lastDamage: null,
    ragdollRemainingMs: 0,
    updatedAt: now,
    statsCounters: { animationsPlayed: 0, damageTaken: 0 },
  };
}

function cloneInventory(inventory) {
  return { weapons: [...inventory.weapons], items: structuredClone(inventory.items) };
}

export function createKit(kernel) {
  void kernel; // the kernel is injected by GameRuntime.registerKit; handlers use ctx.kernel

  const methods = {
    // -------------------------------------------------------------------- reads
    'character.getState': {
      kind: 'read',
      description:
        'Return the full CharacterKit state including the protagonist snapshot and the animation dispatch pointer tag (default|alternate).',
      handler: (ctx) => {
        const pointer = ctx.kernel.getVtable(VTABLE_SLOT).pointer;
        return {
          ...structuredClone(ctx.state),
          animationDispatch: pointer === VTABLE_ALTERNATE_POINTER ? 'alternate' : 'default',
        };
      },
    },
    'character.getInventory': {
      kind: 'read',
      description: 'Return the protagonist inventory (weapons, items) and the currently equipped weapon.',
      handler: (ctx) => {
        const p = ctx.state.protagonist;
        return { ...cloneInventory(p.inventory), equippedWeapon: p.equipment.weapon };
      },
    },
    'character.getAppearance': {
      kind: 'read',
      description: 'Return the protagonist appearance (hair, skin, outfit).',
      handler: (ctx) => ({ ...ctx.state.protagonist.appearance }),
    },
    'character.getRuntimeMemory': {
      kind: 'read',
      description:
        'Decode the simulated character.stats.config memory region (16 bytes LE): maxHealth uint32, maxArmor uint32, damageScaleBp uint32 (hundredths, 100 = 1.00x), maxWantedLevel uint32, plus the raw hex.',
      handler: (ctx) => {
        const buf = ctx.kernel.readMemory(MEMORY_REGION_ID);
        return {
          maxHealth: buf.readUInt32LE(0),
          maxArmor: buf.readUInt32LE(4),
          damageScaleBp: buf.readUInt32LE(8),
          maxWantedLevel: buf.readUInt32LE(12),
          hex: buf.toString('hex'),
        };
      },
    },

    // --------------------------------------------------------------- model/pose
    'character.setModel': {
      kind: 'write',
      description: 'Set the protagonist model id. Model must be a string of 1..64 chars, else VK_E_CHARACTER_ARG.',
      args: ['model'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.model !== 'string' || a.model.length < 1 || a.model.length > 64) {
          fail(ERROR_CODES.CHARACTER_ARG, 'model must be a string of 1..64 chars');
        }
        const next = ctx.mutate((s) => {
          s.protagonist.model = a.model;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', { model: next.protagonist.model });
        return { model: next.protagonist.model };
      },
    },
    'character.setPosition': {
      kind: 'write',
      description: 'Set the protagonist world position. x, y and z must be finite numbers, else VK_E_CHARACTER_ARG.',
      args: ['x', 'y', 'z'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        for (const key of ['x', 'y', 'z']) {
          if (!isNum(a[key])) fail(ERROR_CODES.CHARACTER_ARG, `position.${key} must be a finite number`);
        }
        const next = ctx.mutate((s) => {
          s.protagonist.position = { x: a.x, y: a.y, z: a.z };
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('position', { x: a.x, y: a.y, z: a.z });
        return { position: { ...next.protagonist.position } };
      },
    },
    'character.setRotation': {
      kind: 'write',
      description:
        'Set protagonist rotation. yaw is normalized to (-180, 180]; pitch and roll are clamped to [-180, 180]. Provided values must be finite numbers, else VK_E_CHARACTER_ARG.',
      args: ['yaw?', 'pitch?', 'roll?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        for (const key of ['yaw', 'pitch', 'roll']) {
          if (a[key] !== undefined && !isNum(a[key])) {
            fail(ERROR_CODES.CHARACTER_ARG, `rotation.${key} must be a finite number`);
          }
        }
        const next = ctx.mutate((s) => {
          const r = s.protagonist.rotation;
          if (a.yaw !== undefined) r.yaw = normalizeYaw(a.yaw);
          if (a.pitch !== undefined) r.pitch = clamp(a.pitch, -180, 180);
          if (a.roll !== undefined) r.roll = clamp(a.roll, -180, 180);
          s.protagonist.updatedAt = clockIso(ctx);
        });
        return { rotation: { ...next.protagonist.rotation } };
      },
    },

    // ----------------------------------------------------------------- animation
    'character.playAnimation': {
      kind: 'write',
      description:
        'Play a named animation (name must match /^[a-z][a-z0-9_]{1,31}$/, speed 0.1..3, bool loop, else VK_E_CHARACTER_ARG). Fails with VK_E_CHARACTER_STATE while downed, ragdoll or cutscene. Increments statsCounters.animationsPlayed.',
      args: ['name', 'speed?', 'loop?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.name !== 'string' || !ANIMATION_NAME_RE.test(a.name)) {
          fail(ERROR_CODES.CHARACTER_ARG, 'animation name must match /^[a-z][a-z0-9_]{1,31}$/');
        }
        if (a.speed !== undefined && (!isNum(a.speed) || a.speed < 0.1 || a.speed > 3)) {
          fail(ERROR_CODES.CHARACTER_ARG, 'animation speed must be a number in 0.1..3');
        }
        if (a.loop !== undefined && typeof a.loop !== 'boolean') {
          fail(ERROR_CODES.CHARACTER_ARG, 'animation loop must be boolean');
        }
        const currentState = ctx.state.protagonist.state;
        if (ANIMATION_BLOCKING_STATES.has(currentState)) {
          fail(ERROR_CODES.CHARACTER_STATE, `cannot play animation while state is ${currentState}`, { state: currentState });
        }
        const speed = a.speed ?? 1;
        const loop = a.loop ?? true;
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          p.animation = { name: a.name, speed, loop, playing: true };
          p.statsCounters.animationsPlayed += 1;
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('animation', { name: a.name, speed, loop, playing: true });
        return {
          animation: { ...next.protagonist.animation },
          animationsPlayed: next.protagonist.statsCounters.animationsPlayed,
        };
      },
    },
    'character.stopAnimation': {
      kind: 'write',
      description: 'Stop the current animation (animation.playing = false). Idempotent; succeeds even if already stopped.',
      handler: (ctx) => {
        const next = ctx.mutate((s) => {
          s.protagonist.animation.playing = false;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('animation', { name: next.protagonist.animation.name, playing: false });
        return { animation: { ...next.protagonist.animation } };
      },
    },

    // -------------------------------------------------------------------- health
    'character.setHealth': {
      kind: 'write',
      description:
        'Set health (number in 0..maxHealth, else VK_E_CHARACTER_ARG). health 0 forces downed state and stops the animation; health > 0 while downed returns to onFoot.',
      args: ['health'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const maxHealth = ctx.cfg('maxHealth');
        if (!isNum(a.health) || a.health < 0 || a.health > maxHealth) {
          fail(ERROR_CODES.CHARACTER_ARG, `health must be a number in 0..${maxHealth}`);
        }
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          p.health = a.health;
          if (a.health === 0) {
            p.state = 'downed';
            p.animation.playing = false;
          } else if (p.state === 'downed') {
            p.state = 'onFoot';
          }
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('health', { health: next.protagonist.health, state: next.protagonist.state });
        return { health: next.protagonist.health, state: next.protagonist.state };
      },
    },
    'character.heal': {
      kind: 'write',
      description:
        'Heal by amount (>0 and <=1000, else VK_E_CHARACTER_ARG), capped at maxHealth. A downed protagonist with health > 0 returns to onFoot. Returns { health, healed, state }.',
      args: ['amount'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!isNum(a.amount) || a.amount <= 0 || a.amount > 1000) {
          fail(ERROR_CODES.CHARACTER_ARG, 'heal amount must be a number >0 and <=1000');
        }
        const maxHealth = ctx.cfg('maxHealth');
        let healed = 0;
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          const before = p.health;
          p.health = Math.min(maxHealth, p.health + a.amount);
          healed = p.health - before;
          if (p.state === 'downed' && p.health > 0) p.state = 'onFoot';
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('health', { health: next.protagonist.health, healed, state: next.protagonist.state });
        return { health: next.protagonist.health, healed, state: next.protagonist.state };
      },
    },
    'character.damage': {
      kind: 'write',
      description:
        'Apply incoming damage (amount in 0..1000, optional source string 1..128 chars, else VK_E_CHARACTER_ARG). effective = amount * config damageScale; armor absorbs min(armor, effective * 0.5); health loses the remainder. Ignored when invincible. health 0 forces downed, stops animation and zeroes velocity. Returns { health, armor, applied, absorbedByArmor, state, ignored }.',
      args: ['amount', 'source?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!isNum(a.amount) || a.amount < 0 || a.amount > 1000) {
          fail(ERROR_CODES.CHARACTER_ARG, 'damage amount must be a number in 0..1000');
        }
        if (a.source !== undefined && (typeof a.source !== 'string' || a.source.length < 1 || a.source.length > 128)) {
          fail(ERROR_CODES.CHARACTER_ARG, 'damage source must be a string of 1..128 chars');
        }
        const current = ctx.state.protagonist;
        if (current.invincible) {
          ctx.emit('damage', { amount: 0, ignored: true, health: current.health, state: current.state });
          return {
            health: current.health,
            armor: current.armor,
            applied: 0,
            absorbedByArmor: 0,
            state: current.state,
            ignored: true,
          };
        }
        const damageScale = ctx.cfg('damageScale');
        const source = a.source ?? 'unknown';
        let result;
        ctx.mutate((s) => {
          const p = s.protagonist;
          const effective = a.amount * damageScale;
          const beforeHealth = p.health;
          const absorbedByArmor = Math.min(p.armor, effective * 0.5);
          p.armor -= absorbedByArmor;
          p.health = Math.max(0, beforeHealth - (effective - absorbedByArmor));
          const applied = beforeHealth - p.health;
          p.statsCounters.damageTaken += effective;
          p.lastDamage = { amount: effective, source, at: clockIso(ctx) };
          if (p.health === 0) {
            p.state = 'downed';
            p.animation.playing = false;
            p.velocity = { x: 0, y: 0, z: 0 };
          }
          p.updatedAt = clockIso(ctx);
          result = {
            health: p.health,
            armor: p.armor,
            applied,
            absorbedByArmor,
            state: p.state,
            ignored: false,
          };
        });
        ctx.emit('damage', {
          amount: a.amount,
          effective: a.amount * damageScale,
          applied: result.applied,
          absorbedByArmor: result.absorbedByArmor,
          health: result.health,
          armor: result.armor,
          state: result.state,
          ignored: false,
        });
        ctx.emit('health', { health: result.health, state: result.state });
        return result;
      },
    },
    'character.revive': {
      kind: 'write',
      description:
        'Revive from downed state only (else VK_E_CHARACTER_STATE). Optional health defaults to 50; must be a number in 1..maxHealth, else VK_E_CHARACTER_ARG. Armor is kept; state becomes onFoot.',
      args: ['health?'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (ctx.state.protagonist.state !== 'downed') {
          fail(ERROR_CODES.CHARACTER_STATE, 'revive requires the protagonist to be downed', {
            state: ctx.state.protagonist.state,
          });
        }
        const maxHealth = ctx.cfg('maxHealth');
        const health = a.health === undefined ? 50 : a.health;
        if (!isNum(health) || health < 1 || health > maxHealth) {
          fail(ERROR_CODES.CHARACTER_ARG, `revive health must be a number in 1..${maxHealth}`);
        }
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          p.health = health;
          p.state = 'onFoot';
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('health', { health: next.protagonist.health, state: next.protagonist.state, revived: true });
        return { health: next.protagonist.health, state: next.protagonist.state, armor: next.protagonist.armor };
      },
    },
    'character.setArmor': {
      kind: 'write',
      description: 'Set armor (number in 0..maxArmor, else VK_E_CHARACTER_ARG).',
      args: ['armor'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const maxArmor = ctx.cfg('maxArmor');
        if (!isNum(a.armor) || a.armor < 0 || a.armor > maxArmor) {
          fail(ERROR_CODES.CHARACTER_ARG, `armor must be a number in 0..${maxArmor}`);
        }
        const next = ctx.mutate((s) => {
          s.protagonist.armor = a.armor;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', { armor: next.protagonist.armor });
        return { armor: next.protagonist.armor };
      },
    },

    // ------------------------------------------------------------------ equipment
    'character.equip': {
      kind: 'write',
      description:
        'Equip a weapon from the allowed list (fist, pistol, rifle, shotgun, bat, knife, camera, phone). Fails VK_E_CHARACTER_STATE while downed; non-string item is VK_E_CHARACTER_ARG; unknown weapon is VK_E_CHARACTER_NOT_FOUND. Adds the weapon to inventory.weapons if absent.',
      args: ['item'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (ctx.state.protagonist.state === 'downed') {
          fail(ERROR_CODES.CHARACTER_STATE, 'cannot equip while downed', { state: 'downed' });
        }
        if (typeof a.item !== 'string' || a.item.length === 0) {
          fail(ERROR_CODES.CHARACTER_ARG, 'equip item must be a non-empty string');
        }
        if (!WEAPONS.includes(a.item)) {
          fail(ERROR_CODES.CHARACTER_NOT_FOUND, `unknown weapon: ${a.item}`, { allowed: [...WEAPONS] });
        }
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          if (!p.inventory.weapons.includes(a.item)) p.inventory.weapons.push(a.item);
          p.equipment.weapon = a.item;
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('equipment', { slot: 'weapon', weapon: a.item });
        return { weapon: next.protagonist.equipment.weapon, inventory: cloneInventory(next.protagonist.inventory) };
      },
    },
    'character.unequip': {
      kind: 'write',
      description:
        'Unequip by slot (weapon|outfit|accessories; any other slot is VK_E_CHARACTER_ARG). weapon resets to fist when available, outfit resets to casual, accessories clears the list.',
      args: ['slot'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!SLOTS.includes(a.slot)) {
          fail(ERROR_CODES.CHARACTER_ARG, `slot must be one of ${SLOTS.join('|')}`, { allowed: [...SLOTS] });
        }
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          if (a.slot === 'weapon') {
            p.equipment.weapon = p.inventory.weapons.includes('fist') ? 'fist' : null;
          } else if (a.slot === 'outfit') {
            p.equipment.outfit = 'casual';
            p.appearance.outfit = 'casual';
          } else {
            p.equipment.accessories = [];
          }
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('equipment', { slot: a.slot, equipment: structuredClone(next.protagonist.equipment) });
        return {
          slot: a.slot,
          equipment: structuredClone(next.protagonist.equipment),
          appearance: { ...next.protagonist.appearance },
        };
      },
    },
    'character.setOutfit': {
      kind: 'write',
      description:
        'Set outfit from the allowed list (casual, formal, street, beach, tactical, default). Invalid outfit is VK_E_CHARACTER_ARG. Updates both equipment.outfit and appearance.outfit.',
      args: ['outfit'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.outfit !== 'string' || !OUTFITS.includes(a.outfit)) {
          fail(ERROR_CODES.CHARACTER_ARG, `outfit must be one of ${OUTFITS.join('|')}`, { allowed: [...OUTFITS] });
        }
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          p.equipment.outfit = a.outfit;
          p.appearance.outfit = a.outfit;
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('equipment', { slot: 'outfit', outfit: a.outfit });
        return {
          outfit: a.outfit,
          equipment: structuredClone(next.protagonist.equipment),
          appearance: { ...next.protagonist.appearance },
        };
      },
    },
    'character.setStat': {
      kind: 'write',
      description:
        'Set a protagonist stat (strength, driving, shooting, stamina) to a number in 0..100. Unknown stat or invalid value is VK_E_CHARACTER_ARG.',
      args: ['stat', 'value'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.stat !== 'string' || !STAT_KEYS.includes(a.stat)) {
          fail(ERROR_CODES.CHARACTER_ARG, `stat must be one of ${STAT_KEYS.join('|')}`, { allowed: [...STAT_KEYS] });
        }
        if (!isNum(a.value) || a.value < 0 || a.value > 100) {
          fail(ERROR_CODES.CHARACTER_ARG, 'stat value must be a number in 0..100');
        }
        const next = ctx.mutate((s) => {
          s.protagonist.stats[a.stat] = a.value;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', { stat: a.stat, value: a.value });
        return { stat: a.stat, value: next.protagonist.stats[a.stat], stats: { ...next.protagonist.stats } };
      },
    },

    // ---------------------------------------------------------------------- state
    'character.setState': {
      kind: 'write',
      description:
        'Set protagonist state (onFoot|ragdoll|downed|cutscene|recovering). inVehicle is reserved for the VehicleKit bridge and fails VK_E_CHARACTER_STATE; any other value fails VK_E_CHARACTER_ARG. downed/ragdoll/cutscene stop animation; ragdoll arms ragdollRemainingMs from config ragdollMs.',
      args: ['state'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.state !== 'string') fail(ERROR_CODES.CHARACTER_ARG, 'state must be a string');
        if (a.state === 'inVehicle') {
          fail(ERROR_CODES.CHARACTER_STATE, 'state inVehicle is driven by the VehicleKit bridge and cannot be set directly');
        }
        if (!STATES.includes(a.state)) {
          fail(ERROR_CODES.CHARACTER_ARG, `state must be one of ${STATES.join('|')}`, { allowed: [...STATES] });
        }
        const ragdollMs = ctx.cfg('ragdollMs');
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          p.state = a.state;
          if (ANIMATION_BLOCKING_STATES.has(a.state)) p.animation.playing = false;
          p.ragdollRemainingMs = a.state === 'ragdoll' ? ragdollMs : 0;
          p.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', {
          state: next.protagonist.state,
          ragdollRemainingMs: next.protagonist.ragdollRemainingMs,
        });
        return {
          state: next.protagonist.state,
          animation: { ...next.protagonist.animation },
          ragdollRemainingMs: next.protagonist.ragdollRemainingMs,
        };
      },
    },
    'character.setInvincible': {
      kind: 'write',
      description: 'Enable or disable invincibility. enabled must be boolean, else VK_E_CHARACTER_ARG.',
      args: ['enabled'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (typeof a.enabled !== 'boolean') fail(ERROR_CODES.CHARACTER_ARG, 'enabled must be boolean');
        const next = ctx.mutate((s) => {
          s.protagonist.invincible = a.enabled;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', { invincible: next.protagonist.invincible });
        return { invincible: next.protagonist.invincible };
      },
    },
    'character.setWantedLevel': {
      kind: 'write',
      description: 'Set wanted level (integer in 0..config maxWantedLevel, default 0..5; else VK_E_CHARACTER_ARG).',
      args: ['level'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        const maxWantedLevel = ctx.cfg('maxWantedLevel');
        if (!Number.isInteger(a.level) || a.level < 0 || a.level > maxWantedLevel) {
          fail(ERROR_CODES.CHARACTER_ARG, `wanted level must be an integer in 0..${maxWantedLevel}`);
        }
        const next = ctx.mutate((s) => {
          s.protagonist.wantedLevel = a.level;
          s.protagonist.updatedAt = clockIso(ctx);
        });
        ctx.emit('state', { wantedLevel: next.protagonist.wantedLevel });
        return { wantedLevel: next.protagonist.wantedLevel };
      },
    },
    'character.stepCharacter': {
      kind: 'write',
      description:
        'Advance the protagonist simulation by dtMs (number in 0..1000, else VK_E_CHARACTER_ARG). Ragdoll counts down and recovers to onFoot at 0. onFoot integrates position by velocity, decays velocity, drains stamina while run/sprint is playing and recovers stamina while animation name is idle. downed/cutscene/inVehicle/recovering do not move. Returns { position, velocity, state, stamina, animation, ragdollRemainingMs }.',
      args: ['dtMs'],
      handler: (ctx, args = {}) => {
        const a = requireObject(args);
        if (!isNum(a.dtMs) || a.dtMs < 0 || a.dtMs > 1000) {
          fail(ERROR_CODES.CHARACTER_ARG, 'dtMs must be a number in 0..1000');
        }
        const moveSpeed = ctx.cfg('moveSpeed');
        const next = ctx.mutate((s) => {
          const p = s.protagonist;
          const dt = (a.dtMs / 1000) * moveSpeed;
          if (p.state === 'ragdoll') {
            p.ragdollRemainingMs = Math.max(0, p.ragdollRemainingMs - a.dtMs);
            if (p.ragdollRemainingMs === 0) p.state = 'onFoot';
          }
          if (p.state === 'onFoot') {
            p.position = {
              x: cleanZero(p.position.x + p.velocity.x * dt),
              y: cleanZero(p.position.y + p.velocity.y * dt),
              z: cleanZero(p.position.z + p.velocity.z * dt),
            };
            const decay = Math.max(0, 1 - 2 * dt);
            p.velocity = {
              x: cleanZero(p.velocity.x * decay),
              y: cleanZero(p.velocity.y * decay),
              z: cleanZero(p.velocity.z * decay),
            };
            if (p.animation.playing && (p.animation.name === 'run' || p.animation.name === 'sprint')) {
              p.stamina = Math.max(0, p.stamina - 5 * dt * p.animation.speed);
            }
            if (p.animation.name === 'idle') {
              p.stamina = Math.min(p.maxStamina, p.stamina + 3 * dt);
            }
          }
          p.updatedAt = clockIso(ctx);
        });
        const p = next.protagonist;
        ctx.emit('step', {
          dtMs: a.dtMs,
          state: p.state,
          position: { ...p.position },
          stamina: p.stamina,
        });
        ctx.emit('position', { x: p.position.x, y: p.position.y, z: p.position.z });
        return {
          position: { ...p.position },
          velocity: { ...p.velocity },
          state: p.state,
          stamina: p.stamina,
          animation: { ...p.animation },
          ragdollRemainingMs: p.ragdollRemainingMs,
        };
      },
    },
    'character.resetCharacter': {
      kind: 'write',
      description: 'Reset the protagonist to CharacterKit initial defaults (health 100, onFoot, fist/casual, empty lastDamage, zeroed counters).',
      handler: (ctx) => {
        const now = clockIso(ctx);
        const next = ctx.mutate((s) => {
          s.protagonist = freshProtagonist(now);
        });
        ctx.emit('state', { reset: true, state: next.protagonist.state });
        return { protagonist: structuredClone(next.protagonist), reset: true };
      },
    },
  };

  const hooks = {
    'character.damageScale': {
      type: 'function_hook',
      target: 'character.damage',
      description: 'Scale incoming character.damage amount by params.scale (default 0.5) before delegating to the base handler.',
      handler: (ctx, args = {}, params = {}, hookMeta = {}) => {
        void hookMeta;
        const base = ctx.kernel.getHandler('character.damage').fn;
        const scale = typeof params.scale === 'number' ? params.scale : 0.5;
        return {
          ...base(ctx, { ...args, amount: (Number(args.amount) || 0) * scale }),
          hook: 'character.damageScale',
        };
      },
    },
  };

  return {
    meta,
    initialState: () => ({ protagonist: freshProtagonist() }),
    config: {
      maxHealth: 100,
      maxArmor: 100,
      moveSpeed: 1.0,
      damageScale: 1.0,
      animationSpeedScale: 1.0,
      ragdollMs: 1500,
      maxWantedLevel: 5,
    },
    memoryRegions: [
      {
        id: MEMORY_REGION_ID,
        name: 'CharacterKit stats config (maxHealth, maxArmor, damageScaleBp=100 -> 1.00x, maxWantedLevel)',
        baseAddress: MEMORY_BASE_ADDRESS,
        hex: MEMORY_HEX,
      },
    ],
    vtables: {
      [VTABLE_SLOT]: VTABLE_DEFAULT_POINTER,
    },
    methods,
    hooks,
  };
}
