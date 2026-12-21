import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';
import { WEAPON_HANDOVER_LINE } from '../../kits/npc/index.js';

const E_ARG = ERROR_CODES.NPC_ARG;
const E_NOT_FOUND = ERROR_CODES.NPC_NOT_FOUND;
const E_STATE = ERROR_CODES.NPC_STATE;
const E_LIMIT = ERROR_CODES.NPC_LIMIT;
const E_EXPIRED = ERROR_CODES.NPC_EXPIRED ?? 'VK_E_NPC_EXPIRED';
const E_NOT_NEAR = ERROR_CODES.NPC_NOT_NEAR ?? 'VK_E_NPC_NOT_NEAR';

const POINT = { x: 10, y: 0, z: 10, label: 'dock' };
const NEAR = { x: 10, y: 0, z: 10 };

async function withHandoverHarness(fn) {
  const h = await createHarness({ kits: ['npc'] });
  try {
    await h.withWrite(['npc'], async (w) => {
      const read = async (method, args = {}) => (await h.read(w.session_id, method, args)).value;
      const write = async (method, args = {}) => (await h.write(w.session_id, method, args)).value;
      const writeErr = async (method, args) => {
        let caught = null;
        try {
          await h.write(w.session_id, method, args);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught, `expected ${method} to reject`);
        return caught;
      };
      const rejectsWrite = async (method, args, code) => {
        const err = await writeErr(method, args);
        assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
        return err;
      };
      const readErr = async (method, args) => {
        let caught = null;
        try {
          await h.read(w.session_id, method, args);
        } catch (err) {
          caught = err;
        }
        assert.ok(caught, `expected ${method} read to reject`);
        return caught;
      };
      await fn({ h, read, write, writeErr, rejectsWrite, readErr });
    });
  } finally {
    await h.cleanup();
  }
}

function baseHandover(overrides = {}) {
  return { kind: 'vehicle', itemId: 'stallion', point: POINT, gameTimeSeconds: 100, ...overrides };
}

test('handover: initial state, config and metadata', async () => {
  await withHandoverHarness(async ({ h, read, readErr }) => {
    const state = await read('npc.getState');
    assert.deepEqual(state.handovers, {});
    assert.deepEqual(state.handover_order, []);
    assert.equal(state.nextHandoverId, 1);
    assert.equal(state.stats.handoversCreated, 0);
    assert.equal(state.stats.handoversCompleted, 0);
    assert.equal(state.stats.handoversExpired, 0);
    assert.equal(state.stats.handoversDeclined, 0);
    assert.equal(state.stats.spawned, 0);
    assert.equal(state.stats.despawned, 0);
    assert.equal(h.kernel.getConfig('npc', 'handoverExpirySeconds'), 86400);
    assert.equal(h.kernel.getConfig('npc', 'handoverInteractRadiusM'), 12);
    assert.equal(h.kernel.getConfig('npc', 'npcAppearanceChance'), 0.8);
    assert.equal(h.kernel.getConfig('npc', 'weaponAppearanceChance'), 1.0);
    assert.equal(h.kernel.getConfig('npc', 'maxHandovers'), 32);
    const listed = await read('npc.listHandovers');
    assert.deepEqual(listed, { count: 0, handovers: [] });
    const missing = await readErr('npc.getHandover', { handover_id: 'missing' });
    assert.equal(missing.code, E_NOT_FOUND);
    const meta = h.kernel.getHandler('npc.createHandover');
    assert.equal(meta.kind, 'write');
    assert.equal(h.kernel.getHandler('npc.listHandovers').kind, 'read');
  });
});

test('handover: create defaults, expiry window, dialogue defaults and validation', async () => {
  await withHandoverHarness(async ({ h, read, write, rejectsWrite, readErr }) => {
    await rejectsWrite('npc.createHandover', { kind: 'vehicle', itemId: 'x', point: POINT }, E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ gameTimeSeconds: -1 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ gameTimeSeconds: 'soon' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ kind: 'bogus' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ itemId: '' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ displayName: 'x'.repeat(81) }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ point: { x: 0, y: Infinity, z: 0 } }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ radius_m: 0 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ radius_m: 101 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ paymentMethod: 'card' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ price: -5 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ handoverId: 'bad id!' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ handoverId: 'x'.repeat(41) }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ orderId: 'x'.repeat(65) }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ seed: 1.5 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ appearance_chance: 1.2 }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ model: '' }), E_ARG);
    await rejectsWrite('npc.createHandover', baseHandover({ metadata: 'nope' }), E_ARG);

    const v = await write('npc.createHandover', baseHandover({ displayName: 'Stallion', metadata: { source: 'dock' } }));
    assert.equal(v.id, 'handover_1');
    assert.equal(v.order_id, null);
    assert.equal(v.kind, 'vehicle');
    assert.equal(v.item_id, 'stallion');
    assert.equal(v.display_name, 'Stallion');
    assert.deepEqual(v.point, { x: 10, y: 0, z: 10, label: 'dock' });
    assert.equal(v.point_id, null);
    assert.equal(v.radius_m, 12);
    assert.equal(v.payment_method, 'buckme');
    assert.equal(v.price, 0);
    assert.equal(v.amount_due, 0);
    assert.equal(v.status, 'scheduled');
    assert.equal(v.npc_id, null);
    assert.equal(typeof v.npc_will_appear, 'boolean');
    assert.equal(typeof v.rng_roll, 'number');
    assert.equal(v.appearance_chance, 0.8);
    assert.equal(v.model, 'handover_driver');
    assert.equal(v.created_at_s, 100);
    assert.equal(v.expires_at_s, 100 + 86400);
    assert.equal(v.arrived_at_s, null);
    assert.equal(v.decided_at_s, null);
    assert.equal(v.completed_at_s, null);
    assert.equal(v.cancelled_at_s, null);
    assert.equal(v.expired_at_s, null);
    assert.equal(v.decision, null);
    assert.equal(v.npc_despawned, false);
    assert.equal(v.dialogue.speaker, 'Courier');
    assert.equal(v.dialogue.line, "Here are your keys. Registration's handled. Pleasure doing business.");
    assert.deepEqual(v.dialogue.options, []);
    assert.equal(v.blocked_attempts, 0);
    assert.deepEqual(v.metadata, { source: 'dock' });
    assert.equal(v.expired, false);
    assert.equal(v.npc_available, true);

    const other = await write('npc.createHandover', baseHandover({ kind: 'ammo', itemId: 'smg_ammo', orderId: 'order_7', paymentMethod: 'cash', price: 250, handoverId: 'ammo_1' }));
    assert.equal(other.id, 'ammo_1');
    assert.equal(other.order_id, 'order_7');
    assert.equal(other.display_name, 'smg_ammo');
    assert.equal(other.amount_due, 250);
    assert.equal(other.model, 'handover_driver');
    assert.equal(other.point.label, 'dock');
    assert.equal(other.dialogue.line, "Delivery's all yours. Keep it quiet.");
    await rejectsWrite('npc.createHandover', baseHandover({ handoverId: 'ammo_1' }), E_STATE);

    const weapon = await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'wpn_1' }));
    assert.equal(weapon.model, 'handover_dealer');
    assert.equal(weapon.appearance_chance, 1.0);
    assert.equal(weapon.dialogue.line, 'Bro, please keep your mouth shut. I nearly lost my life getting this piece of shit out of here. Will you?');
    assert.equal(weapon.dialogue.line, WEAPON_HANDOVER_LINE);
    assert.equal(weapon.dialogue.speaker, 'Courier');
    assert.deepEqual(weapon.dialogue.options, [
      { id: 'accept', label: 'Accept', key: 'SPACE' },
      { id: 'decline', label: 'Decline', key: 'R' },
    ]);

    const custom = await write(
      'npc.createHandover',
      baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'wpn_2', dialogue: { line: 'Got the piece. Ready?', speaker: 'Dealer' } }),
    );
    assert.equal(custom.dialogue.line, 'Got the piece. Ready?');
    assert.equal(custom.dialogue.speaker, 'Dealer');
    assert.deepEqual(custom.dialogue.options.map((o) => o.id), ['accept', 'decline']);
    assert.equal(custom.dialogue.options[0].key, 'SPACE');
    assert.equal(custom.dialogue.options[1].key, 'R');

    const customOpts = await write(
      'npc.createHandover',
      baseHandover({ kind: 'vehicle', handoverId: 'veh_2', dialogue: { line: 'Keys.', speaker: 'Driver', options: [{ id: 'take', label: 'Take keys', key: 'E' }] } }),
    );
    assert.deepEqual(customOpts.dialogue.options, [{ id: 'take', label: 'Take keys', key: 'E' }]);

    // Reads: sorted by creation order and filters.
    const all = await read('npc.listHandovers');
    assert.deepEqual(all.handovers.map((x) => x.id), ['handover_1', 'ammo_1', 'wpn_1', 'wpn_2', 'veh_2']);
    assert.equal(all.count, 5);
    const weapons = await read('npc.listHandovers', { status: 'scheduled', game_time_s: 200 });
    assert.equal(weapons.count, 5);
    const ghost = await read('npc.listHandovers', { status: 'expired' });
    assert.equal(ghost.count, 0);
    const badStatus = await readErr('npc.listHandovers', { status: 'nope' });
    assert.equal(badStatus.code, E_ARG);

    // Computed expiry at/after one game day.
    const fresh = await read('npc.getHandover', { handover_id: 'handover_1', game_time_s: 100 + 86399 });
    assert.equal(fresh.expired, false);
    assert.equal(fresh.npc_available, true);
    const stale = await read('npc.getHandover', { handover_id: 'handover_1', game_time_s: 100 + 86400 });
    assert.equal(stale.expired, true);
    assert.equal(stale.npc_available, false);
    const state = await read('npc.getState');
    assert.equal(state.handovers.handover_1.status, 'scheduled', 'reads must not mutate expiry');
    assert.equal(state.stats.handoversCreated, 5);
    assert.equal(state.nextHandoverId, 2);

    // maxHandovers limit.
    h.kernel.setConfigOverride('npc', 'maxHandovers', 6);
    await write('npc.createHandover', baseHandover({ handoverId: 'sixth' }));
    const limitErr = await rejectsWrite('npc.createHandover', baseHandover({ handoverId: 'seventh' }), E_LIMIT);
    assert.equal(limitErr.details.limit, 6);
  });
});

test('handover: deterministic appearance roll, unattended (chance 0) and spawned (chance 1)', async () => {
  await withHandoverHarness(async ({ h, read, write, rejectsWrite }) => {
    const a = await write('npc.createHandover', baseHandover({ handoverId: 'roll_a', seed: 12345, appearance_chance: 0.5 }));
    const b = await write('npc.createHandover', baseHandover({ handoverId: 'roll_b', seed: 12345, appearance_chance: 0.5 }));
    assert.equal(a.rng_roll, b.rng_roll);
    assert.equal(a.npc_will_appear, b.npc_will_appear);
    assert.ok(a.rng_roll >= 0 && a.rng_roll < 1);

    const never = await write('npc.createHandover', baseHandover({ handoverId: 'never', seed: 7, appearance_chance: 0 }));
    assert.equal(never.npc_will_appear, false);
    const arrivedNever = await write('npc.arriveAtHandover', { handover_id: 'never', player_position: NEAR, game_time_s: 100 });
    assert.equal(arrivedNever.appeared, false);
    assert.equal(arrivedNever.status, 'unattended');
    assert.equal(arrivedNever.reason, 'npc_not_available');
    assert.equal(arrivedNever.npc_id, null);
    assert.equal(arrivedNever.npc, null);
    assert.equal(arrivedNever.dialogue.line, "Here are your keys. Registration's handled. Pleasure doing business.");
    assert.equal(arrivedNever.payment_method, 'buckme');
    assert.equal(arrivedNever.amount_due, 0);
    assert.equal(arrivedNever.expires_at_s, 100 + 86400);
    assert.equal((await read('npc.listNpcs')).count, 0);
    let stored = await read('npc.getHandover', { handover_id: 'never' });
    assert.equal(stored.status, 'unattended');
    assert.equal(stored.arrived_at_s, 100);
    assert.equal(stored.npc_id, null);

    // Idempotent repeat arrival does not mutate or bump the version.
    const versionBefore = h.kernel.getVersion('npc');
    const again = await write('npc.arriveAtHandover', { handover_id: 'never', player_position: NEAR, game_time_s: 150 });
    assert.equal(again.status, 'unattended');
    assert.equal(again.reason, 'npc_not_available');
    assert.equal(again.appeared, false);
    assert.equal(h.kernel.getVersion('npc'), versionBefore);

    const always = await write('npc.createHandover', baseHandover({ handoverId: 'always', seed: 99, appearance_chance: 1, gameTimeSeconds: 200000 }));
    assert.equal(always.npc_will_appear, true);
    const arrived = await write('npc.arriveAtHandover', { handover_id: 'always', player_position: NEAR, game_time_s: 200001 });
    assert.equal(arrived.appeared, true);
    assert.equal(arrived.status, 'npc_spawned');
    assert.equal(arrived.reason, null);
    assert.equal(arrived.npc_id, 'npc_h_always');
    assert.equal(arrived.npc.id, 'npc_h_always');
    assert.equal(arrived.npc.model, 'handover_driver');
    assert.equal(arrived.npc.role, 'courier');
    assert.deepEqual(arrived.npc.position, { x: 10, y: 0, z: 10 });
    assert.equal(arrived.npc.state, 'talk');
    assert.equal(arrived.npc.behavior, 'talk');
    assert.deepEqual(arrived.npc.relationship, { value: 5, group: 'civilian', hostile: false });
    assert.equal(arrived.npc.health, 100);
    assert.equal(arrived.npc.maxHealth, 100);
    assert.equal(arrived.npc.speed, 1.4);
    assert.equal(arrived.npc.lastEvent, null);
    assert.equal(typeof arrived.npc.spawnedAt, 'string');

    const list = await read('npc.listNpcs');
    assert.equal(list.count, 1);
    assert.equal(list.npcs[0].id, 'npc_h_always');
    stored = await read('npc.getHandover', { handover_id: 'always' });
    assert.equal(stored.status, 'npc_spawned');
    assert.equal(stored.npc_id, 'npc_h_always');
    assert.equal(stored.arrived_at_s, 200001);

    // Idempotent repeat when spawned returns the current npc without spawning another.
    const spawnedVersion = h.kernel.getVersion('npc');
    const repeat = await write('npc.arriveAtHandover', { handover_id: 'always', player_position: NEAR, game_time_s: 200002 });
    assert.equal(repeat.appeared, true);
    assert.equal(repeat.status, 'npc_spawned');
    assert.equal(repeat.npc_id, 'npc_h_always');
    assert.equal(repeat.npc.id, 'npc_h_always');
    assert.equal((await read('npc.listNpcs')).count, 1);
    assert.equal(h.kernel.getVersion('npc'), spawnedVersion);

    // Too far -> NPC_NOT_NEAR, no mutation.
    await write('npc.createHandover', baseHandover({ handoverId: 'far', seed: 3, appearance_chance: 1, radius_m: 5 }));
    const versionFar = h.kernel.getVersion('npc');
    const farErr = await rejectsWrite('npc.arriveAtHandover', { handover_id: 'far', player_position: { x: 25, y: 0, z: 10 }, game_time_s: 100 }, E_NOT_NEAR);
    assert.equal(farErr.details.handover_id, 'far');
    assert.equal(farErr.details.distance_m, 15);
    assert.equal(farErr.details.radius_m, 5);
    assert.equal(h.kernel.getVersion('npc'), versionFar);
    stored = await read('npc.getHandover', { handover_id: 'far' });
    assert.equal(stored.status, 'scheduled');
    assert.equal(stored.arrived_at_s, null);

    // Exactly on radius is near; just beyond is not.
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'far', player_position: { x: 15.0001, y: 0, z: 10 }, game_time_s: 100 }, E_NOT_NEAR);
    const ok = await write('npc.arriveAtHandover', { handover_id: 'far', player_position: { x: 15, y: 0, z: 10 }, game_time_s: 100 });
    assert.equal(ok.appeared, true);
    assert.equal(ok.status, 'npc_spawned');
    assert.equal((await read('npc.listNpcs')).count, 2);
  });
});

test('handover: weapon illegal_activity blocks repeatedly, clean arrival spawns dealer with exact dialogue', async () => {
  await withHandoverHarness(async ({ read, write, rejectsWrite }) => {
    const w = await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'gun', seed: 5, appearance_chance: 1, paymentMethod: 'cash', price: 400 }));
    assert.equal(w.npc_will_appear, true);
    const blocked = await write('npc.arriveAtHandover', { handover_id: 'gun', player_position: NEAR, game_time_s: 100, illegal_activity: true });
    assert.equal(blocked.appeared, false);
    assert.equal(blocked.status, 'scheduled');
    assert.equal(blocked.reason, 'illegal_activity');
    assert.equal(blocked.npc_id, null);
    assert.equal(blocked.npc, null);
    assert.equal(blocked.blocked_attempts, 1);
    assert.equal(blocked.payment_method, 'cash');
    assert.equal(blocked.amount_due, 400);
    assert.equal(blocked.expires_at_s, 100 + 86400);
    assert.equal((await read('npc.listNpcs')).count, 0);
    let stored = await read('npc.getHandover', { handover_id: 'gun' });
    assert.equal(stored.status, 'scheduled');
    assert.equal(stored.blocked_attempts, 1);
    assert.equal(stored.arrived_at_s, null);

    const blockedAgain = await write('npc.arriveAtHandover', { handover_id: 'gun', player_position: NEAR, game_time_s: 101, illegal_activity: 'yes' });
    assert.equal(blockedAgain.blocked_attempts, 2);
    assert.equal(blockedAgain.status, 'scheduled');

    const clean = await write('npc.arriveAtHandover', { handover_id: 'gun', player_position: NEAR, game_time_s: 102, illegal_activity: false });
    assert.equal(clean.appeared, true);
    assert.equal(clean.status, 'awaiting_choice');
    assert.equal(clean.reason, null);
    assert.equal(clean.npc_id, 'npc_h_gun');
    assert.equal(clean.npc.role, 'dealer');
    assert.equal(clean.npc.model, 'handover_dealer');
    assert.equal(clean.dialogue.line, WEAPON_HANDOVER_LINE);
    assert.equal(clean.dialogue.line, 'Bro, please keep your mouth shut. I nearly lost my life getting this piece of shit out of here. Will you?');
    assert.deepEqual(clean.options, [
      { id: 'accept', label: 'Accept', key: 'SPACE' },
      { id: 'decline', label: 'Decline', key: 'R' },
    ]);
    assert.equal(clean.payment_method, 'cash');
    assert.equal(clean.amount_due, 400);
    assert.equal(clean.expires_at_s, 100 + 86400);
    const npcs = await read('npc.listNpcs');
    assert.equal(npcs.count, 1);
    assert.equal(npcs.npcs[0].role, 'dealer');
    stored = await read('npc.getHandover', { handover_id: 'gun' });
    assert.equal(stored.status, 'awaiting_choice');
    assert.equal(stored.blocked_attempts, 2);

    // Illegal activity on a non-weapon handover does not block.
    await write('npc.createHandover', baseHandover({ handoverId: 'carkeys', seed: 6, appearance_chance: 1 }));
    const car = await write('npc.arriveAtHandover', { handover_id: 'carkeys', player_position: NEAR, game_time_s: 100, illegal_activity: true });
    assert.equal(car.appeared, true);
    assert.equal(car.status, 'npc_spawned');

    // Non-existent handover and bad args.
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'ghost', player_position: NEAR, game_time_s: 100 }, ERROR_CODES.NPC_NOT_FOUND);
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'carkeys', player_position: { x: 0, y: 0, z: 'n' }, game_time_s: 100 }, ERROR_CODES.NPC_ARG);
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'carkeys', player_position: NEAR, game_time_s: -1 }, ERROR_CODES.NPC_ARG);
  });
});

test('handover: decide accept/decline despawns the NPC, keeps npc_id and updates stats', async () => {
  await withHandoverHarness(async ({ read, write, rejectsWrite }) => {
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'shotgun', handoverId: 'acc', seed: 1, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'acc', player_position: NEAR, game_time_s: 100 });
    await rejectsWrite('npc.decideHandover', { handover_id: 'acc', decision: 'maybe' }, ERROR_CODES.NPC_ARG);
    await rejectsWrite('npc.decideHandover', { handover_id: 'missing', decision: 'accept' }, ERROR_CODES.NPC_NOT_FOUND);

    const accepted = await write('npc.decideHandover', { handover_id: 'acc', decision: 'accept', game_time_s: 110 });
    assert.deepEqual(accepted, {
      handover_id: 'acc',
      decision: 'accept',
      status: 'accepted',
      item_id: 'shotgun',
      npc_id: 'npc_h_acc',
      npc_despawned: true,
      decided_at_s: 110,
    });
    assert.equal((await read('npc.listNpcs')).count, 0);
    const stored = await read('npc.getHandover', { handover_id: 'acc' });
    assert.equal(stored.status, 'accepted');
    assert.equal(stored.decision, 'accept');
    assert.equal(stored.decided_at_s, 110);
    assert.equal(stored.npc_id, 'npc_h_acc');
    assert.equal(stored.npc_despawned, true);
    assert.equal(stored.npc_available, true, 'accepted handovers can still be completed');
    await rejectsWrite('npc.decideHandover', { handover_id: 'acc', decision: 'decline' }, ERROR_CODES.NPC_STATE);

    // Idempotent arrival after decision returns accepted with npc null.
    const afterAccept = await write('npc.arriveAtHandover', { handover_id: 'acc', player_position: NEAR, game_time_s: 111 });
    assert.equal(afterAccept.appeared, true);
    assert.equal(afterAccept.status, 'accepted');
    assert.equal(afterAccept.npc, null);

    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'bat', handoverId: 'dec', seed: 2, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'dec', player_position: NEAR, game_time_s: 100 });
    assert.equal((await read('npc.listNpcs')).count, 1);
    const declined = await write('npc.decideHandover', { handover_id: 'dec', decision: 'decline' });
    assert.equal(declined.status, 'declined');
    assert.equal(declined.decision, 'decline');
    assert.equal(declined.decided_at_s, null);
    assert.equal(declined.npc_despawned, true);
    assert.equal((await read('npc.listNpcs')).count, 0);
    let state = await read('npc.getState');
    assert.equal(state.stats.handoversDeclined, 1);
    assert.equal(state.stats.handoversCompleted, 0);
    assert.equal(state.stats.despawned, 2);

    // Only awaiting_choice can be decided.
    await write('npc.createHandover', baseHandover({ handoverId: 'sched', seed: 3, appearance_chance: 1 }));
    await rejectsWrite('npc.decideHandover', { handover_id: 'sched', decision: 'accept' }, ERROR_CODES.NPC_STATE);
    await write('npc.arriveAtHandover', { handover_id: 'sched', player_position: NEAR, game_time_s: 100 });
    await rejectsWrite('npc.decideHandover', { handover_id: 'sched', decision: 'accept' }, ERROR_CODES.NPC_STATE);

    // Accept then complete.
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'knife', handoverId: 'acc2', seed: 4, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'acc2', player_position: NEAR, game_time_s: 100 });
    await write('npc.decideHandover', { handover_id: 'acc2', decision: 'accept', game_time_s: 105 });
    const completed = await write('npc.completeHandover', { handover_id: 'acc2', game_time_s: 120 });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.npc_present, false);
    assert.equal(completed.completed_at_s, 120);
    state = await read('npc.getState');
    assert.equal(state.stats.handoversCompleted, 1);
    assert.equal(state.stats.handoversDeclined, 1);
    await rejectsWrite('npc.decideHandover', { handover_id: 'acc2', decision: 'accept' }, ERROR_CODES.NPC_STATE);
  });
});

test('handover: completeHandover flows, payment validation and state guards', async () => {
  await withHandoverHarness(async ({ read, write, rejectsWrite }) => {
    // awaiting_choice cannot complete.
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'waiting', seed: 1, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'waiting', player_position: NEAR, game_time_s: 100 });
    await rejectsWrite('npc.completeHandover', { handover_id: 'waiting', game_time_s: 110 }, ERROR_CODES.NPC_STATE);

    // scheduled cannot complete.
    await write('npc.createHandover', baseHandover({ handoverId: 'sched', seed: 2, appearance_chance: 1 }));
    await rejectsWrite('npc.completeHandover', { handover_id: 'sched', game_time_s: 110 }, ERROR_CODES.NPC_STATE);

    // unattended completes with npc_present false.
    await write('npc.createHandover', baseHandover({ handoverId: 'ghost', seed: 3, appearance_chance: 0, paymentMethod: 'cash', price: 75 }));
    await write('npc.arriveAtHandover', { handover_id: 'ghost', player_position: NEAR, game_time_s: 100 });
    await rejectsWrite('npc.completeHandover', { handover_id: 'ghost', game_time_s: 110, payment_method: 'buckme' }, ERROR_CODES.NPC_ARG);
    await rejectsWrite('npc.completeHandover', { handover_id: 'ghost', game_time_s: -5 }, ERROR_CODES.NPC_ARG);
    const unattendedDone = await write('npc.completeHandover', { handover_id: 'ghost', game_time_s: 120, payment_method: 'cash' });
    assert.deepEqual(unattendedDone, {
      handover_id: 'ghost',
      status: 'completed',
      item_id: 'stallion',
      kind: 'vehicle',
      payment_method: 'cash',
      amount_due: 75,
      npc_present: false,
      point: { x: 10, y: 0, z: 10, label: 'dock' },
      completed_at_s: 120,
    });
    await rejectsWrite('npc.completeHandover', { handover_id: 'ghost', game_time_s: 130 }, ERROR_CODES.NPC_STATE);

    // npc_spawned completes, removes npc, npc_present true.
    await write('npc.createHandover', baseHandover({ handoverId: 'present', seed: 4, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'present', player_position: NEAR, game_time_s: 100 });
    assert.equal((await read('npc.listNpcs')).count, 2, 'waiting handover courier is still present');
    const presentDone = await write('npc.completeHandover', { handover_id: 'present', game_time_s: 150, payment_method: 'buckme' });
    assert.equal(presentDone.npc_present, true);
    assert.equal(presentDone.status, 'completed');
    assert.equal(presentDone.completed_at_s, 150);
    assert.equal((await read('npc.listNpcs')).count, 1);
    const stored = await read('npc.getHandover', { handover_id: 'present' });
    assert.equal(stored.status, 'completed');
    assert.equal(stored.completed_at_s, 150);
    assert.equal(stored.npc_despawned, true);
    assert.equal(stored.npc_available, false);

    // accepted (weapon) completes.
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'accepted', seed: 5, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'accepted', player_position: NEAR, game_time_s: 100 });
    await write('npc.decideHandover', { handover_id: 'accepted', decision: 'accept', game_time_s: 105 });
    const acceptedDone = await write('npc.completeHandover', { handover_id: 'accepted', game_time_s: 160 });
    assert.equal(acceptedDone.status, 'completed');
    assert.equal(acceptedDone.kind, 'weapon');
    assert.equal(acceptedDone.npc_present, false);

    const state = await read('npc.getState');
    assert.equal(state.stats.handoversCompleted, 3);
    assert.equal(state.stats.spawned, 3);
    assert.equal(state.stats.despawned, 2);
  });
});

test('handover: expiry on arrive, decide and complete despawns NPCs and throws NPC_EXPIRED', async () => {
  await withHandoverHarness(async ({ read, write, rejectsWrite }) => {
    const created = await write('npc.createHandover', baseHandover({ handoverId: 'late', seed: 1, appearance_chance: 1, gameTimeSeconds: 0 }));
    assert.equal(created.expires_at_s, 86400);
    const err = await rejectsWrite('npc.arriveAtHandover', { handover_id: 'late', player_position: NEAR, game_time_s: 86400 }, E_EXPIRED);
    assert.equal(err.details.handover_id, 'late');
    assert.equal(err.details.expired_at_s, 86400);
    assert.equal(err.details.reason, 'expired_one_game_day');
    let stored = await read('npc.getHandover', { handover_id: 'late' });
    assert.equal(stored.status, 'expired');
    assert.equal(stored.expired_at_s, 86400);
    assert.equal(stored.npc_available, false);
    assert.equal(stored.expired, true);
    assert.equal((await read('npc.listNpcs')).count, 0);
    let state = await read('npc.getState');
    assert.equal(state.stats.handoversExpired, 1);
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'late', player_position: NEAR, game_time_s: 86401 }, E_EXPIRED);

    // Arrival spawns NPC at t=100; arriving after expiry despawns it.
    await write('npc.createHandover', baseHandover({ handoverId: 'spawned_then_expired', seed: 2, appearance_chance: 1, gameTimeSeconds: 100 }));
    const arrived = await write('npc.arriveAtHandover', { handover_id: 'spawned_then_expired', player_position: NEAR, game_time_s: 100 });
    assert.equal(arrived.appeared, true);
    assert.equal((await read('npc.listNpcs')).count, 1);
    const err2 = await rejectsWrite('npc.arriveAtHandover', { handover_id: 'spawned_then_expired', player_position: NEAR, game_time_s: 100 + 86400 }, E_EXPIRED);
    assert.equal(err2.details.reason, 'expired_one_game_day');
    assert.equal((await read('npc.listNpcs')).count, 0);
    stored = await read('npc.getHandover', { handover_id: 'spawned_then_expired' });
    assert.equal(stored.status, 'expired');
    assert.equal(stored.npc_despawned, true);
    state = await read('npc.getState');
    assert.equal(state.stats.handoversExpired, 2);
    assert.equal(state.stats.despawned, 1);

    // decide after expiry -> NPC_EXPIRED and npc despawned.
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'decide_late', seed: 3, appearance_chance: 1, gameTimeSeconds: 1000 }));
    await write('npc.arriveAtHandover', { handover_id: 'decide_late', player_position: NEAR, game_time_s: 1000 });
    assert.equal((await read('npc.listNpcs')).count, 1);
    await rejectsWrite('npc.decideHandover', { handover_id: 'decide_late', decision: 'accept', game_time_s: 1000 + 86400 }, E_EXPIRED);
    assert.equal((await read('npc.listNpcs')).count, 0);
    stored = await read('npc.getHandover', { handover_id: 'decide_late' });
    assert.equal(stored.status, 'expired');
    assert.equal(stored.decided_at_s, null);
    state = await read('npc.getState');
    assert.equal(state.stats.handoversExpired, 3);
    assert.equal(state.stats.despawned, 2);

    // complete after expiry -> NPC_EXPIRED.
    await write('npc.createHandover', baseHandover({ handoverId: 'complete_late', seed: 4, appearance_chance: 1, gameTimeSeconds: 5000 }));
    await write('npc.arriveAtHandover', { handover_id: 'complete_late', player_position: NEAR, game_time_s: 5000 });
    await rejectsWrite('npc.completeHandover', { handover_id: 'complete_late', game_time_s: 5000 + 86400 }, E_EXPIRED);
    stored = await read('npc.getHandover', { handover_id: 'complete_late' });
    assert.equal(stored.status, 'expired');
    assert.equal(stored.completed_at_s, null);
    state = await read('npc.getState');
    assert.equal(state.stats.handoversExpired, 4);
    assert.equal(state.stats.despawned, 3);
    assert.equal((await read('npc.listNpcs')).count, 0);
  });
});

test('handover: expireHandovers batch expires only due active handovers and emits once', async () => {
  await withHandoverHarness(async ({ h, read, write, rejectsWrite }) => {
    const points = [];
    h.kernel.setProbeSink((point, data) => points.push({ point, data }));
    await rejectsWrite('npc.expireHandovers', { game_time_s: -1 }, ERROR_CODES.NPC_ARG);
    await rejectsWrite('npc.expireHandovers', {}, ERROR_CODES.NPC_ARG);

    await write('npc.createHandover', baseHandover({ handoverId: 'due_a', seed: 1, appearance_chance: 1, gameTimeSeconds: 0 }));
    await write('npc.createHandover', baseHandover({ handoverId: 'due_b', seed: 2, appearance_chance: 0, gameTimeSeconds: 10 }));
    await write('npc.createHandover', baseHandover({ handoverId: 'later', seed: 3, appearance_chance: 1, gameTimeSeconds: 1000 }));
    await write('npc.arriveAtHandover', { handover_id: 'due_a', player_position: NEAR, game_time_s: 5 });
    assert.equal((await read('npc.listNpcs')).count, 1);

    const before = points.length;
    const batch = await write('npc.expireHandovers', { game_time_s: 86500 });
    assert.deepEqual(batch, { game_time_s: 86500, count: 2, expired: ['due_a', 'due_b'] });
    assert.equal((await read('npc.listNpcs')).count, 0);
    let state = await read('npc.getState');
    assert.equal(state.handovers.due_a.status, 'expired');
    assert.equal(state.handovers.due_a.expired_at_s, 86500);
    assert.equal(state.handovers.due_b.status, 'expired');
    assert.equal(state.handovers.due_b.expired_at_s, 86500);
    assert.equal(state.handovers.later.status, 'scheduled');
    assert.equal(state.stats.handoversExpired, 2);
    assert.equal(state.stats.despawned, 1);
    const handoverProbes = points.slice(before).filter((p) => p.point === 'npc.handover');
    assert.equal(handoverProbes.length, 1);
    assert.equal(handoverProbes[0].data.action, 'expired_batch');
    assert.equal(handoverProbes[0].data.count, 2);

    // Nothing due -> no mutation, no probe.
    const version = h.kernel.getVersion('npc');
    const none = await write('npc.expireHandovers', { game_time_s: 86500 });
    assert.deepEqual(none, { game_time_s: 86500, count: 0, expired: [] });
    assert.equal(h.kernel.getVersion('npc'), version);

    const last = await write('npc.expireHandovers', { game_time_s: 1000 + 86400 });
    assert.deepEqual(last, { game_time_s: 1000 + 86400, count: 1, expired: ['later'] });
    state = await read('npc.getState');
    assert.equal(state.stats.handoversExpired, 3);
    assert.deepEqual(
      (await read('npc.listHandovers', { status: 'expired' })).handovers.map((x) => x.id),
      ['due_a', 'due_b', 'later'],
    );

    assert.ok(points.some((p) => p.point === 'npc.handover' && p.data.action === 'created'));
    assert.ok(points.some((p) => p.point === 'npc.handover' && p.data.action === 'arrived'));
  });
});

test('handover: cancelHandover terminal rules, NPC despawn and probe emission', async () => {
  await withHandoverHarness(async ({ h, read, write, rejectsWrite }) => {
    const points = [];
    h.kernel.setProbeSink((point, data) => points.push({ point, data }));

    // Cancel scheduled handover without NPC.
    await write('npc.createHandover', baseHandover({ handoverId: 'c_sched', seed: 1, appearance_chance: 1 }));
    const c1 = await write('npc.cancelHandover', { handover_id: 'c_sched', reason: 'changed_mind' });
    assert.deepEqual(c1, { handover_id: 'c_sched', status: 'cancelled', cancelled: true, reason: 'changed_mind', npc_despawned: false });
    let stored = await read('npc.getHandover', { handover_id: 'c_sched' });
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.cancelled_at_s, null);
    assert.equal(stored.npc_available, false);
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'c_sched', player_position: NEAR, game_time_s: 100 }, ERROR_CODES.NPC_STATE);
    await rejectsWrite('npc.cancelHandover', { handover_id: 'c_sched' }, ERROR_CODES.NPC_STATE);

    // Cancel spawned handover despawns NPC.
    await write('npc.createHandover', baseHandover({ handoverId: 'c_spawn', seed: 2, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'c_spawn', player_position: NEAR, game_time_s: 100 });
    assert.equal((await read('npc.listNpcs')).count, 1);
    const c2 = await write('npc.cancelHandover', { handover_id: 'c_spawn' });
    assert.deepEqual(c2, { handover_id: 'c_spawn', status: 'cancelled', cancelled: true, reason: null, npc_despawned: true });
    assert.equal((await read('npc.listNpcs')).count, 0);
    stored = await read('npc.getHandover', { handover_id: 'c_spawn' });
    assert.equal(stored.npc_despawned, true);
    let state = await read('npc.getState');
    assert.equal(state.stats.despawned, 1);

    // Cancel awaiting_choice despawns NPC too.
    await write('npc.createHandover', baseHandover({ kind: 'weapon', itemId: 'pistol', handoverId: 'c_wait', seed: 3, appearance_chance: 1 }));
    await write('npc.arriveAtHandover', { handover_id: 'c_wait', player_position: NEAR, game_time_s: 100 });
    const c3 = await write('npc.cancelHandover', { handover_id: 'c_wait' });
    assert.equal(c3.npc_despawned, true);
    assert.equal((await read('npc.listNpcs')).count, 0);

    // Completed and expired cannot be cancelled.
    await write('npc.createHandover', baseHandover({ handoverId: 'c_done', seed: 4, appearance_chance: 0 }));
    await write('npc.arriveAtHandover', { handover_id: 'c_done', player_position: NEAR, game_time_s: 100 });
    await write('npc.completeHandover', { handover_id: 'c_done', game_time_s: 110 });
    await rejectsWrite('npc.cancelHandover', { handover_id: 'c_done' }, ERROR_CODES.NPC_STATE);
    await write('npc.createHandover', baseHandover({ handoverId: 'c_exp', seed: 5, appearance_chance: 0 }));
    await write('npc.expireHandovers', { game_time_s: 100 + 86400 });
    await rejectsWrite('npc.cancelHandover', { handover_id: 'c_exp' }, ERROR_CODES.NPC_STATE);
    await rejectsWrite('npc.cancelHandover', { handover_id: 'c_done', reason: '' }, ERROR_CODES.NPC_ARG);

    await rejectsWrite('npc.cancelHandover', { handover_id: 'missing' }, ERROR_CODES.NPC_NOT_FOUND);

    state = await read('npc.getState');
    assert.equal(state.stats.handoversCreated, 5);
    assert.equal(state.stats.handoversCompleted, 1);
    assert.equal(state.stats.handoversExpired, 1);
    assert.equal(state.stats.despawned, 2);
    assert.ok(points.some((p) => p.point === 'npc.handover' && p.data.action === 'cancelled'));
    assert.ok(points.some((p) => p.point === 'npc.handover' && p.data.action === 'completed'));
    assert.ok(points.some((p) => p.point === 'npc.handover' && p.data.action === 'expired_batch'));
  });
});

test('handover: arrival respects maxNpcs limit before mutating', async () => {
  await withHandoverHarness(async ({ h, read, write, rejectsWrite }) => {
    h.kernel.setConfigOverride('npc', 'maxNpcs', 1);
    await write('npc.spawnNpc', { npcId: 'occupant', model: 'existing' });
    await write('npc.createHandover', baseHandover({ handoverId: 'blocked', seed: 1, appearance_chance: 1 }));
    const version = h.kernel.getVersion('npc');
    await rejectsWrite('npc.arriveAtHandover', { handover_id: 'blocked', player_position: NEAR, game_time_s: 100 }, ERROR_CODES.NPC_LIMIT);
    assert.equal(h.kernel.getVersion('npc'), version);
    const stored = await read('npc.getHandover', { handover_id: 'blocked' });
    assert.equal(stored.status, 'scheduled');
    assert.equal(stored.npc_id, null);
    assert.equal((await read('npc.listNpcs')).count, 1);
  });
});
