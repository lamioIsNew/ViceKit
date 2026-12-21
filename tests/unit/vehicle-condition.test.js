import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

const E_ARG = ERROR_CODES.VEHICLE_ARG;
const E_NOT_FOUND = ERROR_CODES.VEHICLE_NOT_FOUND;
const E_STATE = ERROR_CODES.VEHICLE_STATE;

const COSMETIC = ['deep_dents', 'heavy_scratches', 'cracked_windshield', 'broken_headlight', 'broken_taillight', 'mismatched_panel', 'rust_patches', 'dent_front_bumper', 'dent_rear_quarter', 'flat_tire', 'torn_interior', 'smoked_engine'];

async function withVehicleHarness(fn) {
  const h = await createHarness({ kits: ['vehicle'] });
  try {
    await h.withWrite(['vehicle'], async (w) => {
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
      await fn({ h, read, write, rejectsWrite, writeErr });
    });
  } finally {
    await h.cleanup();
  }
}

test('vehicle condition: config, new vehicle defaults and getCondition', async () => {
  await withVehicleHarness(async ({ h, read, write, rejectsWrite }) => {
    assert.equal(h.kernel.getConfig('vehicle', 'deliveryBaitChance'), 0.01);
    assert.equal(h.kernel.getConfig('vehicle', 'listingMinHealthPercent'), 90);
    assert.equal(h.kernel.getConfig('vehicle', 'baitHealthPercent'), 20);
    assert.equal(h.kernel.getHandler('vehicle.getCondition').kind, 'read');
    assert.equal(h.kernel.getHandler('vehicle.rollDeliveryCondition').kind, 'read');
    assert.equal(h.kernel.getHandler('vehicle.applyDeliveryCondition').kind, 'write');
    assert.equal(h.kernel.getHandler('vehicle.setLocked').kind, 'write');

    const spawned = await write('vehicle.spawnVehicle', { model: 'stallion' });
    const v = await read('vehicle.getVehicle', { vehicleId: spawned.id });
    assert.equal(v.locked, true);
    assert.deepEqual(v.damage, {
      health_percent: 100,
      damage_percent: 0,
      exterior_condition: 'pristine',
      cosmetic_damage: [],
      bait: false,
      listed_health_percent: 100,
      looks_good_on_listing: true,
      condition_rolled: false,
    });

    const cond = await read('vehicle.getCondition', { vehicle_id: spawned.id });
    assert.deepEqual(cond, {
      vehicle_id: spawned.id,
      health: 1000,
      max_health: 1000,
      state: 'normal',
      locked: true,
      health_percent: 100,
      damage_percent: 0,
      exterior_condition: 'pristine',
      cosmetic_damage: [],
      bait: false,
      listed_health_percent: 100,
      looks_good_on_listing: true,
      condition_rolled: false,
    });

    const missing = await h.read((await h.session({ permissions: ['vehicle.read'] })).session_id, 'vehicle.getCondition', { vehicle_id: 'nope' }).catch((e) => e);
    assert.equal(missing.code, E_NOT_FOUND);
    await rejectsWrite('vehicle.setLocked', { vehicle_id: 'nope', locked: false }, E_NOT_FOUND);
    await rejectsWrite('vehicle.setLocked', { vehicle_id: spawned.id, locked: 'no' }, E_ARG);
    await rejectsWrite('vehicle.setLocked', { vehicle_id: spawned.id }, E_ARG);
  });
});

test('vehicle condition: rollDeliveryCondition with bait_chance 0 always normal, deterministic and read-only', async () => {
  await withVehicleHarness(async ({ h, read }) => {
    const version = h.kernel.getVersion('vehicle');
    for (let seed = 0; seed < 200; seed += 1) {
      const roll = await read('vehicle.rollDeliveryCondition', { seed, bait_chance: 0 });
      assert.equal(roll.seed, seed);
      assert.equal(roll.bait_chance, 0);
      assert.equal(roll.bait, false);
      assert.equal(roll.visible_damage, false);
      assert.ok(Number.isInteger(roll.health_percent));
      assert.ok(roll.health_percent >= 90 && roll.health_percent <= 100, `health ${roll.health_percent} out of normal range`);
      assert.equal(roll.damage_percent, 100 - roll.health_percent);
      assert.equal(roll.listed_health_percent, roll.health_percent);
      assert.equal(roll.listed_damage_percent, roll.damage_percent);
      assert.equal(roll.exterior_condition, roll.health_percent === 100 ? 'pristine' : 'clean');
      assert.deepEqual(roll.cosmetic_damage, []);
      assert.equal(roll.looks_good_on_listing, true);
    }
    assert.equal(h.kernel.getVersion('vehicle'), version, 'rollDeliveryCondition must not mutate state');

    const a = await read('vehicle.rollDeliveryCondition', { seed: 424242, bait_chance: 0 });
    const b = await read('vehicle.rollDeliveryCondition', { seed: 424242, bait_chance: 0 });
    assert.deepEqual(a, b);
    const c = await read('vehicle.rollDeliveryCondition', { seed: 424243, bait_chance: 0 });
    assert.notEqual(c.health_percent * 1000 + c.seed, a.health_percent * 1000 + a.seed);

    // Default bait_chance comes from config; default seed is a generated integer.
    const auto1 = await read('vehicle.rollDeliveryCondition', { seed: 777 });
    assert.equal(auto1.bait_chance, 0.01);
    const auto2 = await read('vehicle.rollDeliveryCondition', {});
    assert.ok(Number.isInteger(auto2.seed));
    assert.equal(auto2.bait_chance, 0.01);
    assert.ok(auto2.health_percent >= 20 && auto2.health_percent <= 100);

    const badChance = await read('vehicle.rollDeliveryCondition', { seed: 1, bait_chance: 1.5 }).catch((e) => e);
    assert.equal(badChance.code, E_ARG);
    const badSeed = await read('vehicle.rollDeliveryCondition', { seed: 1.5 }).catch((e) => e);
    assert.equal(badSeed.code, E_ARG);
  });
});

test('vehicle condition: rollDeliveryCondition with bait_chance 1 always bait with hidden wreck and clean listing', async () => {
  await withVehicleHarness(async ({ read }) => {
    const seen = new Set();
    for (let seed = 0; seed < 100; seed += 1) {
      const roll = await read('vehicle.rollDeliveryCondition', { seed, bait_chance: 1 });
      assert.equal(roll.bait, true);
      assert.equal(roll.visible_damage, true);
      assert.equal(roll.listed_health_percent, 96);
      assert.equal(roll.listed_damage_percent, 4);
      assert.equal(roll.health_percent, 20);
      assert.equal(roll.damage_percent, 80);
      assert.equal(roll.exterior_condition, 'wrecked');
      assert.equal(roll.looks_good_on_listing, true);
      assert.ok(Array.isArray(roll.cosmetic_damage));
      assert.ok(roll.cosmetic_damage.length >= 5 && roll.cosmetic_damage.length <= 7, `cosmetic count ${roll.cosmetic_damage.length}`);
      assert.equal(new Set(roll.cosmetic_damage).size, roll.cosmetic_damage.length, 'cosmetic damage items must be distinct');
      for (const item of roll.cosmetic_damage) {
        assert.ok(COSMETIC.includes(item), `unknown cosmetic ${item}`);
        seen.add(item);
      }
    }
    assert.ok(seen.size > 5, 'seeds should vary the cosmetic subset');

    const a = await read('vehicle.rollDeliveryCondition', { seed: 5150, bait_chance: 1 });
    const b = await read('vehicle.rollDeliveryCondition', { seed: 5150, bait_chance: 1 });
    assert.deepEqual(a, b);
    assert.equal(a.seed, 5150);
  });
});

test('vehicle condition: applyDeliveryCondition sets health, damage, state and is reflected by getCondition/getVehicle', async () => {
  await withVehicleHarness(async ({ read, write, rejectsWrite }) => {
    const spawned = await write('vehicle.spawnVehicle', { model: 'banshee' });
    const id = spawned.id;
    const bait = await read('vehicle.rollDeliveryCondition', { seed: 11, bait_chance: 1 });
    const versionBefore = (await read('vehicle.getState')).resource_version;
    const applied = await write('vehicle.applyDeliveryCondition', {
      vehicle_id: id,
      condition: {
        health_percent: bait.health_percent,
        damage_percent: bait.damage_percent,
        exterior_condition: bait.exterior_condition,
        cosmetic_damage: bait.cosmetic_damage,
        bait: bait.bait,
        listed_health_percent: bait.listed_health_percent,
        looks_good_on_listing: bait.looks_good_on_listing,
      },
    });
    assert.equal(applied.vehicle_id, id);
    assert.equal(applied.health, 200);
    assert.equal(applied.max_health, 1000);
    assert.equal(applied.health_percent, 20);
    assert.equal(applied.damage_percent, 80);
    assert.equal(applied.exterior_condition, 'wrecked');
    assert.deepEqual(applied.cosmetic_damage, bait.cosmetic_damage);
    assert.equal(applied.bait, true);
    assert.equal(applied.listed_health_percent, 96);
    assert.equal(applied.looks_good_on_listing, true);
    assert.equal(applied.condition_rolled, true);
    assert.ok((await read('vehicle.getState')).resource_version > versionBefore);

    const v = await read('vehicle.getVehicle', { vehicleId: id });
    assert.equal(v.health, 200);
    assert.equal(v.state, 'normal');
    assert.deepEqual(v.damage, {
      health_percent: 20,
      damage_percent: 80,
      exterior_condition: 'wrecked',
      cosmetic_damage: bait.cosmetic_damage,
      bait: true,
      listed_health_percent: 96,
      looks_good_on_listing: true,
      condition_rolled: true,
    });
    const cond = await read('vehicle.getCondition', { vehicle_id: id });
    assert.equal(cond.health, 200);
    assert.equal(cond.max_health, 1000);
    assert.equal(cond.state, 'normal');
    assert.equal(cond.locked, true);
    assert.equal(cond.bait, true);
    assert.equal(cond.exterior_condition, 'wrecked');
    assert.equal(cond.condition_rolled, true);

    // Defaults: damage_percent derived from health, cosmetic [], bait false, listed == health, looks good true.
    const clean = await write('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 95, exterior_condition: 'clean' } });
    assert.equal(clean.health, 950);
    assert.equal(clean.damage_percent, 5);
    assert.equal(clean.listed_health_percent, 95);
    assert.equal(clean.bait, false);
    assert.deepEqual(clean.cosmetic_damage, []);
    assert.equal(clean.looks_good_on_listing, true);
    assert.equal(clean.condition_rolled, true);

    // 0% destroys the vehicle; 100% restores normal.
    const wrecked = await write('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 0, exterior_condition: 'wrecked' } });
    assert.equal(wrecked.health, 0);
    assert.equal((await read('vehicle.getCondition', { vehicle_id: id })).state, 'destroyed');
    assert.equal((await read('vehicle.getVehicle', { vehicleId: id })).state, 'destroyed');
    const restored = await write('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 100, exterior_condition: 'pristine' } });
    assert.equal(restored.health, 1000);
    assert.equal((await read('vehicle.getCondition', { vehicle_id: id })).state, 'normal');

    // Validation.
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: 'bad' }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 101, exterior_condition: 'clean' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: -1, exterior_condition: 'clean' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, damage_percent: 200, exterior_condition: 'clean' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: '' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'x'.repeat(33) } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', cosmetic_damage: 'dents' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', cosmetic_damage: Array.from({ length: 17 }, () => 'dent') } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', cosmetic_damage: [''] } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', bait: 'yes' } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', listed_health_percent: 120 } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 50, exterior_condition: 'clean', looks_good_on_listing: 1 } }, E_ARG);
    await rejectsWrite('vehicle.applyDeliveryCondition', { vehicle_id: 'nope', condition: { health_percent: 50, exterior_condition: 'clean' } }, E_NOT_FOUND);

    // Rejected writes must not change the applied condition.
    const after = await read('vehicle.getCondition', { vehicle_id: id });
    assert.equal(after.health, 1000);
    assert.equal(after.exterior_condition, 'pristine');
    void E_STATE;
  });
});

test('vehicle condition: setLocked toggles lock, emits probes and leaves other vehicle properties unchanged', async () => {
  await withVehicleHarness(async ({ h, read, write, rejectsWrite }) => {
    const probes = [];
    h.kernel.setProbeSink((point, data) => probes.push({ point, data }));
    const spawned = await write('vehicle.spawnVehicle', { model: 'futo' });
    const id = spawned.id;
    assert.equal((await read('vehicle.getVehicle', { vehicleId: id })).locked, true);
    assert.equal((await read('vehicle.getCondition', { vehicle_id: id })).locked, true);

    const unlocked = await write('vehicle.setLocked', { vehicle_id: id, locked: false });
    assert.deepEqual(unlocked, { vehicle_id: id, locked: false });
    assert.equal((await read('vehicle.getVehicle', { vehicleId: id })).locked, false);
    assert.equal((await read('vehicle.getCondition', { vehicle_id: id })).locked, false);

    const locked = await write('vehicle.setLocked', { vehicle_id: id, locked: true });
    assert.deepEqual(locked, { vehicle_id: id, locked: true });
    assert.equal((await read('vehicle.getVehicle', { vehicleId: id })).locked, true);

    await rejectsWrite('vehicle.setLocked', { vehicle_id: id, locked: 1 }, E_ARG);
    await rejectsWrite('vehicle.setLocked', { vehicle_id: 'ghost', locked: false }, E_NOT_FOUND);

    // Existing property write still works alongside locked/damage.
    const color = await write('vehicle.setVehicleProperty', { vehicleId: id, property: 'color', value: 'blue' });
    assert.equal(color.value, 'blue');
    const v = await read('vehicle.getVehicle', { vehicleId: id });
    assert.equal(v.color, 'blue');
    assert.equal(v.locked, true);
    assert.equal(v.damage.exterior_condition, 'pristine');

    // Probe points are emitted by condition and lock writes.
    await write('vehicle.applyDeliveryCondition', { vehicle_id: id, condition: { health_percent: 90, exterior_condition: 'clean' } });
    const points = new Set(probes.map((p) => p.point));
    assert.ok(points.has('vehicle.condition'), 'missing vehicle.condition probe');
    assert.ok(points.has('vehicle.lock'), 'missing vehicle.lock probe');
    const lockProbe = probes.find((p) => p.point === 'vehicle.lock');
    assert.equal(lockProbe.data.locked, false);
    assert.equal(lockProbe.data.vehicleId, id);
  });
});
