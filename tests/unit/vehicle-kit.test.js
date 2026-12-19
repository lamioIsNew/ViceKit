import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../tests/helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

function approx(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be within ${eps} of ${expected}`);
}

async function readState(harness, sessionId) {
  const res = await harness.read(sessionId, 'vehicle.getState', {});
  return res.value;
}

async function prepareDrivable(harness, sessionId, vehicleId) {
  await harness.write(sessionId, 'vehicle.setSeat', { vehicleId, seat: 0, occupant: 'driver1' });
  await harness.write(sessionId, 'vehicle.setVehicleProperty', { vehicleId, property: 'engineOn', value: true });
}

test('vehicle kit: initial state and runtime memory', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    const session = harness.session({ permissions: ['vehicle.read'] });
    const state = await readState(harness, session.session_id);
    assert.deepEqual(state.vehicles, {});
    assert.deepEqual(state.order, []);
    assert.equal(state.playerVehicleId, null);
    assert.equal(state.nextId, 1);
    assert.deepEqual(state.stats, { spawned: 0, despawned: 0, steps: 0 });
    assert.equal(state.physicsDispatch, 'default');
    assert.equal(state.resource_version, 1);

    const mem = await harness.read(session.session_id, 'vehicle.getRuntimeMemory', {});
    assert.deepEqual(mem.value, { maxVehicles: 16, gravity: 98, hex: '10000000620000000000000000000000' });

    const list = await harness.read(session.session_id, 'vehicle.listVehicles', {});
    assert.deepEqual(list.value, { vehicles: [], order: [], count: 0, playerVehicleId: null });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: spawn defaults and validation', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'stallion' });
      assert.equal(spawned.value.id, 'veh_1');
      assert.equal(spawned.resource_version, 2);

      const got = await harness.read(w.session_id, 'vehicle.getVehicle', { vehicleId: 'veh_1' });
      const v = got.value;
      assert.equal(v.model, 'stallion');
      assert.equal(v.plate, 'VK0001');
      assert.equal(v.color, 'white');
      assert.deepEqual(v.position, { x: 0, y: 0, z: 0 });
      assert.deepEqual(v.rotation, { yaw: 0 });
      assert.deepEqual(v.velocity, { x: 0, y: 0, z: 0 });
      assert.equal(v.speedKmh, 0);
      assert.equal(v.engineOn, false);
      assert.equal(v.health, 1000);
      assert.equal(v.maxHealth, 1000);
      assert.equal(v.fuel, 100);
      assert.equal(v.state, 'normal');
      assert.deepEqual(v.seats.map((s) => s.type), ['driver', 'passenger', 'passenger', 'passenger']);
      assert.ok(v.seats.every((s) => s.occupant === null));
      assert.deepEqual(v.doors, { fl: false, fr: false, rl: false, rr: false, hood: false, trunk: false });
      assert.equal(v.lights, false);
      assert.equal(v.radio, null);
      assert.deepEqual(v.mods, {});
      assert.deepEqual(v.input, { throttle: 0, brake: 0, steer: 0, handbrake: false, gear: 'P' });
      assert.equal(typeof v.spawnedAt, 'string');

      const state = await readState(harness, w.session_id);
      assert.deepEqual(state.order, ['veh_1']);
      assert.equal(state.stats.spawned, 1);

      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: '' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'x'.repeat(65) }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'ok', position: { x: 1, y: 'no', z: 0 } }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'ok', plate: 'lower' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'ok', color: '' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'ok', vehicleId: 'bad id!' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'ok', rotation: { yaw: 'x' } }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: spawn limit boundary and memory-backed budget', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      for (let i = 1; i <= 16; i++) {
        const res = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: `car${i}` });
        assert.equal(res.value.id, `veh_${i}`);
      }
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'overflow' }), (e) => e.code === ERROR_CODES.VEHICLE_LIMIT);
      const state = await readState(harness, w.session_id);
      assert.equal(state.order.length, 16);
      assert.equal(state.stats.spawned, 16);

      await harness.write(w.session_id, 'vehicle.resetVehicles', {});
      harness.kernel.writeMemory('vehicle.physics.config', 0, Buffer.from('02000000', 'hex'), { expect: Buffer.from('10000000', 'hex') });
      await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'a' });
      await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'b' });
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'c' }), (e) => e.code === ERROR_CODES.VEHICLE_LIMIT);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: duplicate explicit id and bad ids', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const res = await harness.write(w.session_id, 'vehicle.spawnVehicle', { vehicleId: 'car-1', model: 'adder', plate: 'VICE 1', color: 'red', position: { x: 1, y: 2, z: 3 }, rotation: { yaw: 90 } });
      assert.equal(res.value.id, 'car-1');
      const got = await harness.read(w.session_id, 'vehicle.getVehicle', { vehicleId: 'car-1' });
      assert.equal(got.value.plate, 'VICE 1');
      assert.equal(got.value.color, 'red');
      assert.deepEqual(got.value.position, { x: 1, y: 2, z: 3 });
      assert.deepEqual(got.value.rotation, { yaw: 90 });
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { vehicleId: 'car-1', model: 'adder' }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);
      await assert.rejects(harness.read(w.session_id, 'vehicle.getVehicle', { vehicleId: 'missing' }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);
      await assert.rejects(harness.write(w.session_id, 'vehicle.spawnVehicle', { vehicleId: '__proto__', model: 'x' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: setControl requires driver, engine and normal state', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'blista' });
      const id = spawned.value.id;
      await harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property: 'engineOn', value: true });
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.5, gear: 'D' }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);

      await harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property: 'engineOn', value: false });
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 0, occupant: 'frank' });
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.5, gear: 'D' }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);

      await harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property: 'engineOn', value: true });
      const ctrl = await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.5, gear: 'D' });
      assert.equal(ctrl.value.throttle, 0.5);
      assert.equal(ctrl.value.gear, 'D');

      await harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property: 'health', value: 0 });
      await harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property: 'engineOn', value: false });
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.5 }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: setControl validation and partial merge', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'sultan' });
      const id = spawned.value.id;
      await prepareDrivable(harness, w.session_id, id);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1.5 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, brake: -0.1 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, steer: -2 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, handbrake: 'yes' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, gear: 'X' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setControl', { vehicleId: 'nope', gear: 'D' }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);

      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.4, gear: 'D' });
      const merged = await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, steer: -0.5, handbrake: true });
      assert.deepEqual(merged.value, { throttle: 0.4, brake: 0, steer: -0.5, handbrake: true, gear: 'D' });
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: stepVehicle moves, consumes fuel and reports telemetry', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'stallion' });
      const id = spawned.value.id;
      await prepareDrivable(harness, w.session_id, id);
      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1, brake: 0, steer: 0, handbrake: false, gear: 'D' });
      const stepped = await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      const t = stepped.value;
      assert.equal(t.speedKmh, 60);
      assert.ok(t.position.x > 0);
      approx(t.velocity.x, 60 / 3.6);
      assert.equal(t.velocity.y, 0);
      approx(t.fuel, 99.94);
      assert.equal(t.gear, 'D');
      assert.equal(t.maxSpeedKmh, 220);
      assert.equal(t.engineOn, true);
      assert.equal(t.state, 'normal');

      const state = await readState(harness, w.session_id);
      assert.equal(state.stats.steps, 1);
      assert.equal(state.vehicles[id].fuel, t.fuel);

      const telemetry = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(telemetry.value.speedKmh, 60);
      assert.equal(telemetry.value.maxSpeedKmh, 220);

      await assert.rejects(harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1001 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: -1 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: 'nope', dtMs: 10 }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: handbrake stops and reverse/steer kinematics', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'dominator' });
      const id = spawned.value.id;
      await prepareDrivable(harness, w.session_id, id);
      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1, gear: 'D' });
      const first = await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      assert.equal(first.value.speedKmh, 60);

      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0, handbrake: true });
      const stopped = await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      assert.equal(stopped.value.speedKmh, 0);
      assert.equal(stopped.value.position.x, first.value.position.x);
      assert.equal(stopped.value.velocity.x, 0);

      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1, handbrake: false, steer: 0.5, gear: 'R' });
      let last;
      for (let i = 0; i < 5; i++) last = await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      assert.ok(last.value.speedKmh < 0, 'reverse should produce negative speed');
      assert.ok(last.value.position.x < stopped.value.position.x, 'reverse should move backward');
      assert.notEqual(last.value.position.z, stopped.value.position.z);
      const vehicle = await harness.read(w.session_id, 'vehicle.getVehicle', { vehicleId: id });
      assert.ok(vehicle.value.rotation.yaw > 0, 'steering should change yaw');
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: despawn player needs force, despawn unknown is NOT_FOUND', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const a = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'a' });
      const b = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'b' });
      await harness.write(w.session_id, 'vehicle.setPlayerVehicle', { vehicleId: a.value.id });
      let state = await readState(harness, w.session_id);
      assert.equal(state.playerVehicleId, a.value.id);

      await assert.rejects(harness.write(w.session_id, 'vehicle.despawnVehicle', { vehicleId: a.value.id }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);
      const forced = await harness.write(w.session_id, 'vehicle.despawnVehicle', { vehicleId: a.value.id, force: true });
      assert.equal(forced.value.despawned, true);
      state = await readState(harness, w.session_id);
      assert.equal(state.playerVehicleId, null);
      assert.deepEqual(state.order, [b.value.id]);
      assert.equal(state.stats.despawned, 1);

      await assert.rejects(harness.write(w.session_id, 'vehicle.despawnVehicle', { vehicleId: a.value.id }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);

      await harness.write(w.session_id, 'vehicle.setPlayerVehicle', { vehicleId: b.value.id });
      const cleared = await harness.write(w.session_id, 'vehicle.setPlayerVehicle', { vehicleId: null });
      assert.equal(cleared.value.playerVehicleId, null);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setPlayerVehicle', { vehicleId: 'ghost' }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: seat reassignment moves occupant and validates args', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'premier' });
      const id = spawned.value.id;
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 0, occupant: 'frank' });
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 2, occupant: 'frank' });
      let state = await readState(harness, w.session_id);
      assert.equal(state.vehicles[id].seats[0].occupant, null);
      assert.equal(state.vehicles[id].seats[2].occupant, 'frank');

      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 1, occupant: 'sam' });
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 2, occupant: null });
      state = await readState(harness, w.session_id);
      assert.equal(state.vehicles[id].seats[1].occupant, 'sam');
      assert.equal(state.vehicles[id].seats[2].occupant, null);

      await assert.rejects(harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 4, occupant: 'x' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 1.5, occupant: 'x' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 0, occupant: 42 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: 'missing', seat: 0, occupant: 'x' }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: properties, doors, radio, mods and repair', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'buffalo' });
      const id = spawned.value.id;
      const set = (property, value) => harness.write(w.session_id, 'vehicle.setVehicleProperty', { vehicleId: id, property, value });

      assert.equal((await set('color', 'blue')).value.value, 'blue');
      assert.equal((await set('plate', 'VK 123')).value.value, 'VK 123');
      assert.equal((await set('lights', true)).value.value, true);
      assert.equal((await set('fuel', 50)).value.value, 50);
      assert.equal((await set('radio', 'V-Rock')).value.value, 'V-Rock');
      await set('radio', null);
      const mods = await set('mods', { spoiler: 2, tint: 'dark', neon: true });
      assert.deepEqual(mods.value.value, { spoiler: 2, tint: 'dark', neon: true });

      await assert.rejects(set('unknown', 1), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('health', 1001), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('fuel', -1), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('engineOn', 'on'), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('mods', { a: { nested: true } }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('mods', Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, i]))), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(set('mods', []), (e) => e.code === ERROR_CODES.VEHICLE_ARG);

      const door = await harness.write(w.session_id, 'vehicle.setDoor', { vehicleId: id, door: 'trunk', open: true });
      assert.equal(door.value.open, true);
      assert.equal(door.value.doors.trunk, true);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setDoor', { vehicleId: id, door: 'sunroof', open: true }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);
      await assert.rejects(harness.write(w.session_id, 'vehicle.setDoor', { vehicleId: id, door: 'fl', open: 1 }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);

      await harness.write(w.session_id, 'vehicle.setRadio', { vehicleId: id, station: 'Flash FM' });
      await assert.rejects(harness.write(w.session_id, 'vehicle.setRadio', { vehicleId: id, station: '' }), (e) => e.code === ERROR_CODES.VEHICLE_ARG);

      // Health 0 destroys; destroyed rejects engine start and stepping; repair restores.
      await set('health', 0);
      let state = await readState(harness, w.session_id);
      assert.equal(state.vehicles[id].state, 'destroyed');
      await set('engineOn', false);
      await assert.rejects(set('engineOn', true), (e) => e.code === ERROR_CODES.VEHICLE_STATE);
      await assert.rejects(harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 16 }), (e) => e.code === ERROR_CODES.VEHICLE_STATE);
      const repaired = await harness.write(w.session_id, 'vehicle.repairVehicle', { vehicleId: id });
      assert.equal(repaired.value.health, 1000);
      assert.equal(repaired.value.fuel, 100);
      assert.equal(repaired.value.state, 'normal');
      state = await readState(harness, w.session_id);
      assert.equal(state.vehicles[id].health, 1000);
      assert.equal(state.vehicles[id].state, 'normal');
      assert.equal(state.vehicles[id].fuel, 100);
      await assert.rejects(harness.write(w.session_id, 'vehicle.repairVehicle', { vehicleId: 'missing' }), (e) => e.code === ERROR_CODES.VEHICLE_NOT_FOUND);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: config hotpatch maxSpeedKmh affects telemetry and step target', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'zentorno' });
      const id = spawned.value.id;
      await prepareDrivable(harness, w.session_id, id);
      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1, gear: 'D' });

      harness.kernel.setConfigOverride('vehicle', 'maxSpeedKmh', 120);
      const telemetry = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(telemetry.value.maxSpeedKmh, 120);
      await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      const second = await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      assert.equal(second.value.speedKmh, 120, 'stepVehicle must cap at patched maxSpeedKmh');
      assert.equal(second.value.maxSpeedKmh, 120);

      harness.kernel.clearConfigOverride('vehicle', 'maxSpeedKmh');
      const restored = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(restored.value.maxSpeedKmh, 220);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: memory bytes, vtable and function hook hotpatch surfaces', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'banshee' });
      const id = spawned.value.id;
      await prepareDrivable(harness, w.session_id, id);
      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 1, gear: 'D' });

      harness.kernel.writeMemory('vehicle.physics.config', 0, Buffer.from('12000000', 'hex'), { expect: Buffer.from('10000000', 'hex') });
      const mem = await harness.read(w.session_id, 'vehicle.getRuntimeMemory', {});
      assert.equal(mem.value.maxVehicles, 18);
      assert.equal(mem.value.gravity, 98);

      harness.kernel.setVtable('vehicle.physics.dispatch', 0x7ff600401100);
      let state = await readState(harness, w.session_id);
      assert.equal(state.physicsDispatch, 'alternate');
      harness.kernel.setVtable('vehicle.physics.dispatch', 0x7ff600401000);
      state = await readState(harness, w.session_id);
      assert.equal(state.physicsDispatch, 'default');

      // Base telemetry speed > 10 so the hook cap is observable.
      await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 1000 });
      const baseTel = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(baseTel.value.speedKmh, 60);
      assert.equal(baseTel.value.hook, undefined);

      const hook = harness.kernel.getHandler('vehicle.getTelemetry');
      assert.ok(harness.runtime.hotpatchManager.hooks['vehicle.speedCap']);
      harness.kernel.createHandlerOverride('vehicle.getTelemetry', async (ctx, args) => harness.runtime.hotpatchManager.hooks['vehicle.speedCap'].handler(ctx, args, { cap: 10 }));
      const hooked = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(hooked.value.speedKmh, 10);
      assert.equal(hooked.value.hook, 'vehicle.speedCap');
      assert.equal(hooked.value.gear, 'D');
      assert.ok(hook);
      harness.kernel.removeHandlerOverride('vehicle.getTelemetry');
      const restored = await harness.read(w.session_id, 'vehicle.getTelemetry', { vehicleId: id });
      assert.equal(restored.value.speedKmh, 60);
    });
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: permission, probe and write-window enforcement', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    const readOnly = harness.session({ permissions: ['vehicle.read'] });
    const state = await readState(harness, readOnly.session_id);
    assert.equal(state.nextId, 1);
    await assert.rejects(harness.write(readOnly.session_id, 'vehicle.spawnVehicle', { model: 'x' }), (e) => e.code === ERROR_CODES.PERMISSION);

    const noPerms = harness.session({ permissions: [] });
    await assert.rejects(harness.read(noPerms.session_id, 'vehicle.getState', {}), (e) => e.code === ERROR_CODES.PERMISSION);

    const allPerms = harness.session({ permissions: harness.grantAll() });
    await assert.rejects(harness.write(allPerms.session_id, 'vehicle.spawnVehicle', { model: 'x' }), (e) => e.code === ERROR_CODES.WRITE_WINDOW);

    const probes = [];
    harness.kernel.setProbeSink((point, data) => probes.push({ point, data }));
    await harness.withWrite(['vehicle'], async (w) => {
      const spawned = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'futo' });
      const id = spawned.value.id;
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: id, seat: 0, occupant: 'a' });
      await prepareDrivable(harness, w.session_id, id);
      await harness.write(w.session_id, 'vehicle.setControl', { vehicleId: id, throttle: 0.2, gear: 'D' });
      await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: id, dtMs: 100 });
      await harness.write(w.session_id, 'vehicle.setDoor', { vehicleId: id, door: 'fl', open: true });
      await harness.write(w.session_id, 'vehicle.setRadio', { vehicleId: id, station: 'Radio Los Santos' });
      await harness.write(w.session_id, 'vehicle.repairVehicle', { vehicleId: id });
      await harness.write(w.session_id, 'vehicle.despawnVehicle', { vehicleId: id });
      const after = await readState(harness, w.session_id);
      assert.equal(after.vehicles[id], undefined);
    });
    const points = new Set(probes.map((p) => p.point));
    for (const expected of ['vehicle.spawn', 'vehicle.seat', 'vehicle.control', 'vehicle.step', 'vehicle.door', 'vehicle.radio', 'vehicle.damage', 'vehicle.despawn']) {
      assert.ok(points.has(expected), `missing probe ${expected}`);
    }
  } finally {
    await harness.cleanup();
  }
});

test('vehicle kit: resetVehicles clears fleet, player, nextId and stats', async () => {
  const harness = await createHarness({ kits: ['vehicle'] });
  try {
    await harness.withWrite(['vehicle'], async (w) => {
      const a = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'a' });
      await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'b' });
      await harness.write(w.session_id, 'vehicle.setPlayerVehicle', { vehicleId: a.value.id });
      await harness.write(w.session_id, 'vehicle.setSeat', { vehicleId: a.value.id, seat: 0, occupant: 'x' });
      await prepareDrivable(harness, w.session_id, a.value.id);
      await harness.write(w.session_id, 'vehicle.stepVehicle', { vehicleId: a.value.id, dtMs: 100 });
      const reset = await harness.write(w.session_id, 'vehicle.resetVehicles', {});
      assert.equal(reset.value.cleared, true);
      const state = await readState(harness, w.session_id);
      assert.deepEqual(state.vehicles, {});
      assert.deepEqual(state.order, []);
      assert.equal(state.playerVehicleId, null);
      assert.equal(state.nextId, 1);
      assert.deepEqual(state.stats, { spawned: 0, despawned: 0, steps: 0 });

      const next = await harness.write(w.session_id, 'vehicle.spawnVehicle', { model: 'fresh' });
      assert.equal(next.value.id, 'veh_1');
    });
  } finally {
    await harness.cleanup();
  }
});
