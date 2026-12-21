import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../tests/helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

const MAP_ARG = ERROR_CODES.MAP_ARG ?? 'VK_E_MAP_ARG';
const MAP_NOT_FOUND = ERROR_CODES.MAP_NOT_FOUND ?? 'VK_E_MAP_NOT_FOUND';
const MAP_STATE = ERROR_CODES.MAP_STATE ?? 'VK_E_MAP_STATE';
const MAP_LIMIT = ERROR_CODES.MAP_LIMIT ?? 'VK_E_MAP_LIMIT';

const SEED_IDS = ['airport_vas', 'military_fort', 'dock_port', 'garage_downtown', 'property_bayside'];
const REGION_HEX = '40000000b00400002000000000000000';

async function readState(harness, sessionId) {
  const res = await harness.read(sessionId, 'map.getState', {});
  return res.value;
}

function pickupEntries() {
  return [
    { id: 'take', label: 'Take package', action: 'pickup.take' },
    { id: 'leave', label: 'Leave it', action: 'pickup.leave', enabled: false },
    { id: 'more', label: 'More info', action: 'pickup.more' },
  ];
}

test('map kit: meta, initial state, seeds and runtime memory', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    const meta = harness.runtime.getKitMeta('map');
    assert.equal(meta.name, 'map');
    assert.equal(meta.version, '0.1.0');
    assert.deepEqual(meta.permissions, { read: 'map.read', write: 'map.write' });
    assert.deepEqual(meta.probePoints, ['map.destination', 'map.blip', 'map.interaction', 'map.route', 'map.point', 'map.reset']);
    assert.equal(meta.hotpatchCandidates.length, 5);
    assert.deepEqual(
      meta.hotpatchCandidates.map((c) => [c.id, c.patch_type]),
      [
        ['map.interactionRadius', 'config_hot'],
        ['map.routeSpeed', 'function_hook'],
        ['map.renderConfig', 'memory_bytes'],
        ['map.blipDispatch', 'vtable'],
        ['map.stateTag', 'api_intercept'],
      ],
    );
    const speed = meta.hotpatchCandidates.find((c) => c.id === 'map.routeSpeed');
    assert.deepEqual(speed.target, { kit: 'map', method: 'map.getRoute', hook: 'map.routeSpeed' });
    assert.equal(harness.runtime.hotpatchManager.hooks['map.routeSpeed'].type, 'function_hook');

    const session = harness.session({ permissions: ['map.read'] });
    const state = await readState(harness, session.session_id);
    assert.deepEqual(state.player_position, { x: 0, y: 0, z: 0 });
    assert.deepEqual(state.point_order, SEED_IDS);
    assert.equal(Object.keys(state.points).length, 5);
    assert.deepEqual(state.points.airport_vas, {
      id: 'airport_vas', kind: 'airport', label: 'Vice City International Airport', x: -2400, y: 30, z: -1200,
      radius_m: 120, source: 'seed', menu_entries: [], metadata: {},
    });
    assert.equal(state.points.military_fort.kind, 'military_base');
    assert.equal(state.points.military_fort.radius_m, 150);
    assert.equal(state.points.dock_port.x, 900);
    assert.equal(state.points.garage_downtown.kind, 'garage');
    assert.equal(state.points.property_bayside.label, 'Bayside Apartment');
    assert.deepEqual(state.blips, {});
    assert.deepEqual(state.blip_order, []);
    assert.equal(state.next_blip_id, 1);
    assert.equal(state.next_point_id, 1);
    assert.equal(state.next_dest_seq, 1);
    assert.equal(state.destination, null);
    assert.deepEqual(state.interaction, { open: false, key: 'E', source: null, point_id: null, blip_id: null, title: null, entries: [], selected_index: 0 });
    assert.deepEqual(state.history, []);
    assert.deepEqual(state.stats, { destinations_set: 0, blips_added: 0, interactions_opened: 0, entries_chosen: 0 });
    assert.equal(state.blipDispatch, 'default');
    assert.equal(state.resource_version, 1);

    const mem = await harness.read(session.session_id, 'map.getRuntimeMemory', {});
    assert.deepEqual(mem.value, { max_blips: 64, interaction_radius_cm: 1200, max_points: 32, hex: REGION_HEX });

    const pos = await harness.read(session.session_id, 'map.getPlayerPosition', {});
    assert.deepEqual(pos.value, { x: 0, y: 0, z: 0 });

    const list = await harness.read(session.session_id, 'map.listPoints', {});
    assert.equal(list.value.count, 5);
    const docks = await harness.read(session.session_id, 'map.listPoints', { kind: 'dock' });
    assert.deepEqual(docks.value.points.map((p) => p.id), ['dock_port']);
    await assert.rejects(harness.read(session.session_id, 'map.listPoints', { kind: 'moon' }), (e) => e.code === MAP_ARG);

    const point = await harness.read(session.session_id, 'map.getPoint', { point_id: 'garage_downtown' });
    assert.equal(point.value.label, 'Downtown Garage');
    await assert.rejects(harness.read(session.session_id, 'map.getPoint', { point_id: 'missing' }), (e) => e.code === MAP_NOT_FOUND);

    const dest = await harness.read(session.session_id, 'map.getDestination', {});
    assert.deepEqual(dest.value, { active: false, destination: null, route: null });
    const route = await harness.read(session.session_id, 'map.getRoute', {});
    assert.deepEqual(route.value, { active: false, route: null });

    const inter = await harness.read(session.session_id, 'map.getInteraction', {});
    assert.equal(inter.value.open, false);
  } finally {
    await harness.cleanup();
  }
});

test('map kit: registerPoint and removePoint validation, defaults and maxPoints limit', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      const generated = await harness.write(w.session_id, 'map.registerPoint', { kind: 'dealership', label: 'Vehicle Showroom', x: 10, y: 0, z: 20 });
      assert.deepEqual(generated.value, {
        id: 'point_1', kind: 'dealership', label: 'Vehicle Showroom', x: 10, y: 0, z: 20,
        radius_m: 12, source: 'registered', menu_entries: [], metadata: {},
      });

      const explicit = await harness.write(w.session_id, 'map.registerPoint', {
        point_id: 'custom-2', kind: 'pickup', label: 'Alley Drop', x: 1, y: 2, z: 3, radius_m: 7.5,
        menu_entries: [{ id: 'grab', label: 'Grab', action: 'pickup.grab' }, { id: 'skip', label: 'Skip', enabled: false }],
        metadata: { interactive: true, tier: 2 },
      });
      assert.equal(explicit.value.id, 'custom-2');
      assert.equal(explicit.value.source, 'registered');
      assert.deepEqual(explicit.value.menu_entries, [
        { id: 'grab', label: 'Grab', action: 'pickup.grab', enabled: true },
        { id: 'skip', label: 'Skip', action: null, enabled: false },
      ]);
      assert.deepEqual(explicit.value.metadata, { interactive: true, tier: 2 });

      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { point_id: 'custom-2', kind: 'pickup', label: 'Dup', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'moon', label: 'Bad', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { point_id: 'bad id!', kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'pickup', label: '', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'pickup', label: 'Bad', x: 0, y: 'nope', z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, radius_m: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, metadata: [] }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', {
        kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0,
        menu_entries: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }],
      }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', {
        kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0,
        menu_entries: [{ id: 'bad id!', label: 'A' }],
      }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', {
        kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0,
        menu_entries: [{ id: 'a', label: 'x'.repeat(61) }],
      }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', {
        kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0,
        menu_entries: [{ id: 'a', label: 'A', action: 'x'.repeat(65) }],
      }), (e) => e.code === MAP_ARG);
      const nine = Array.from({ length: 9 }, (_, i) => ({ id: `e${i}`, label: `Entry ${i}` }));
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'pickup', label: 'Too many', x: 0, y: 0, z: 0, menu_entries: nine }), (e) => e.code === MAP_LIMIT);

      // Fill to maxPoints (32 total including 5 seeds).
      let state = await readState(harness, w.session_id);
      assert.equal(state.point_order.length, 7);
      for (let i = 0; i < 25; i++) {
        await harness.write(w.session_id, 'map.registerPoint', { kind: 'custom', label: `P${i}`, x: i, y: 0, z: 0 });
      }
      state = await readState(harness, w.session_id);
      assert.equal(state.point_order.length, 32);
      await assert.rejects(harness.write(w.session_id, 'map.registerPoint', { kind: 'custom', label: 'Overflow', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_LIMIT);

      // Removing a seed is allowed; removing a destination point clears the destination.
      await harness.write(w.session_id, 'map.setDestination', { point_id: 'garage_downtown' });
      const removed = await harness.write(w.session_id, 'map.removePoint', { point_id: 'garage_downtown' });
      assert.deepEqual(removed.value, { point_id: 'garage_downtown', removed: true, destination_cleared: true });
      const after = await readState(harness, w.session_id);
      assert.equal(after.points.garage_downtown, undefined);
      assert.equal(after.point_order.includes('garage_downtown'), false);
      assert.equal(after.destination, null);
      await assert.rejects(harness.write(w.session_id, 'map.removePoint', { point_id: 'garage_downtown' }), (e) => e.code === MAP_NOT_FOUND);

      // Removing a point with an open interaction closes the interaction.
      const opened = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 1, y: 2, z: 3 } });
      assert.equal(opened.value.opened, true);
      assert.equal(opened.value.interaction.point_id, 'custom-2');
      const removedInteractive = await harness.write(w.session_id, 'map.removePoint', { point_id: 'custom-2' });
      assert.equal(removedInteractive.value.destination_cleared, false);
      const closed = await readState(harness, w.session_id);
      assert.equal(closed.interaction.open, false);
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: addBlip, removeBlip, validation, expiry and memory-backed limit', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      const created = await harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Package', x: 16, y: 0, z: -8, order_id: 'ord-1' });
      assert.deepEqual(created.value, {
        id: 'blip_1', kind: 'pickup', label: 'Package', x: 16, y: 0, z: -8, radius_m: 12, order_id: 'ord-1',
        menu_entries: [], metadata: {}, created_at_s: null, expires_at_s: null, expired: false,
      });
      const second = await harness.write(w.session_id, 'map.addBlip', {
        blip_id: 'drop-main', kind: 'delivery', label: 'Drop zone', x: 0, y: 0, z: 0,
        radius_m: 8, menu_entries: pickupEntries(), metadata: { fragile: true }, created_at_s: 10, expires_at_s: 100,
      });
      assert.equal(second.value.id, 'drop-main');
      assert.equal(second.value.expired, false);
      assert.equal(second.value.menu_entries.length, 3);
      assert.equal(second.value.menu_entries[1].enabled, false);
      assert.equal(second.value.menu_entries[0].action, 'pickup.take');

      const fresh = await harness.read(w.session_id, 'map.getBlip', { blip_id: 'drop-main', game_time_s: 99 });
      assert.equal(fresh.value.expired, false);
      const expired = await harness.read(w.session_id, 'map.getBlip', { blip_id: 'drop-main', game_time_s: 100 });
      assert.equal(expired.value.expired, true);
      const noTime = await harness.read(w.session_id, 'map.getBlip', { blip_id: 'drop-main' });
      assert.equal(noTime.value.expired, false);
      await assert.rejects(harness.read(w.session_id, 'map.getBlip', { blip_id: 'missing' }), (e) => e.code === MAP_NOT_FOUND);

      const list = await harness.read(w.session_id, 'map.listBlips', { game_time_s: 150 });
      assert.equal(list.value.count, 2);
      assert.deepEqual(list.value.blips.map((b) => [b.id, b.expired]), [['blip_1', false], ['drop-main', true]]);

      let state = await readState(harness, w.session_id);
      assert.equal(state.stats.blips_added, 2);

      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { blip_id: 'blip_1', kind: 'pickup', label: 'Dup', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'spaceship', label: 'Bad', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { blip_id: 'bad id!', kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, order_id: 5 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, order_id: 'x'.repeat(65) }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, expires_at_s: 'soon' }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0, radius_m: -1 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', {
        kind: 'pickup', label: 'Bad', x: 0, y: 0, z: 0,
        menu_entries: [{ id: 'a', label: 'A', enabled: 'yes' }],
      }), (e) => e.code === MAP_ARG);
      const nine = Array.from({ length: 9 }, (_, i) => ({ id: `e${i}`, label: `Entry ${i}` }));
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Too many', x: 0, y: 0, z: 0, menu_entries: nine }), (e) => e.code === MAP_LIMIT);

      // Removing a blip clears a destination and an open interaction targeting it.
      await harness.write(w.session_id, 'map.setDestination', { blip_id: 'drop-main' });
      const removed = await harness.write(w.session_id, 'map.removeBlip', { blip_id: 'drop-main' });
      assert.deepEqual(removed.value, { blip_id: 'drop-main', removed: true, destination_cleared: true });
      state = await readState(harness, w.session_id);
      assert.equal(state.destination, null);
      assert.equal(state.blips['drop-main'], undefined);
      assert.deepEqual(state.blip_order, ['blip_1']);
      await assert.rejects(harness.write(w.session_id, 'map.removeBlip', { blip_id: 'drop-main' }), (e) => e.code === MAP_NOT_FOUND);

      await harness.write(w.session_id, 'map.addBlip', {
        blip_id: 'inter-1', kind: 'pickup', label: 'Interact', x: 16, y: 0, z: -8,
        menu_entries: [{ id: 'use', label: 'Use' }],
      });
      const opened = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 16, y: 0, z: -8 } });
      assert.equal(opened.value.opened, true);
      assert.equal(opened.value.interaction.blip_id, 'inter-1');
      await harness.write(w.session_id, 'map.removeBlip', { blip_id: 'inter-1' });
      state = await readState(harness, w.session_id);
      assert.equal(state.interaction.open, false);
      await harness.write(w.session_id, 'map.removeBlip', { blip_id: 'blip_1' });

      // Effective max blips = min(config maxBlips, memory word 0).
      harness.kernel.writeMemory('map.render.config', 0, Buffer.from('02000000', 'hex'), { expect: Buffer.from('40000000', 'hex') });
      const mem = await harness.read(w.session_id, 'map.getRuntimeMemory', {});
      assert.equal(mem.value.max_blips, 2);
      await harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'A', x: 0, y: 0, z: 0 });
      await harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'B', x: 0, y: 0, z: 0 });
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'C', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_LIMIT);
      harness.kernel.writeMemory('map.render.config', 0, Buffer.from('40000000', 'hex'), { expect: Buffer.from('02000000', 'hex') });
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: setDestination from point, blip and coords with distance/eta and clear', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      await harness.write(w.session_id, 'map.setPlayerPosition', { x: 0, y: 0, z: 0 });

      const fromPoint = await harness.write(w.session_id, 'map.setDestination', { point_id: 'garage_downtown' });
      assert.equal(fromPoint.value.id, 'dest_1');
      assert.equal(fromPoint.value.point_id, 'garage_downtown');
      assert.equal(fromPoint.value.blip_id, null);
      assert.equal(fromPoint.value.order_id, null);
      assert.equal(fromPoint.value.label, 'Downtown Garage');
      assert.equal(fromPoint.value.source, 'point');
      assert.equal(fromPoint.value.set_at_s, 0);
      assert.equal(fromPoint.value.distance_m, 728.08);
      assert.equal(fromPoint.value.eta_s, 54.3);
      assert.deepEqual({ x: fromPoint.value.x, y: fromPoint.value.y, z: fromPoint.value.z }, { x: 200, y: 10, z: -700 });

      const routeRes = await harness.read(w.session_id, 'map.getRoute', {});
      assert.deepEqual(routeRes.value, {
        active: true,
        route: {
          origin: { x: 0, y: 0, z: 0 },
          destination: { x: 200, y: 10, z: -700 },
          point_id: 'garage_downtown',
          blip_id: null,
          order_id: null,
          label: 'Downtown Garage',
          distance_m: 728.08,
          eta_s: 54.3,
          waypoints: [{ x: 0, y: 0, z: 0 }, { x: 200, y: 10, z: -700 }],
          straight_line: true,
          computed_at_s: 0,
        },
      });
      const destRes = await harness.read(w.session_id, 'map.getDestination', {});
      assert.equal(destRes.value.active, true);
      assert.deepEqual(destRes.value.destination, fromPoint.value);
      assert.deepEqual(destRes.value.route, routeRes.value.route);

      await harness.write(w.session_id, 'map.addBlip', {
        blip_id: 'drop-1', kind: 'delivery', label: 'Drop', x: 13.4, y: 0, z: 0, order_id: 'ord-9',
        menu_entries: pickupEntries(),
      });
      const fromBlip = await harness.write(w.session_id, 'map.setDestination', { blip_id: 'drop-1', game_time_s: 5 });
      assert.equal(fromBlip.value.id, 'dest_2');
      assert.equal(fromBlip.value.blip_id, 'drop-1');
      assert.equal(fromBlip.value.point_id, null);
      assert.equal(fromBlip.value.order_id, 'ord-9');
      assert.equal(fromBlip.value.label, 'Drop');
      assert.equal(fromBlip.value.source, 'blip');
      assert.equal(fromBlip.value.set_at_s, 5);
      assert.equal(fromBlip.value.distance_m, 13.4);
      assert.equal(fromBlip.value.eta_s, 1);
      const route2 = await harness.read(w.session_id, 'map.getRoute', {});
      assert.equal(route2.value.route.blip_id, 'drop-1');
      assert.equal(route2.value.route.order_id, 'ord-9');
      assert.equal(route2.value.route.computed_at_s, 5);

      // Overrides on blip destination.
      const overridden = await harness.write(w.session_id, 'map.setDestination', { blip_id: 'drop-1', label: 'Custom drop', order_id: 'ord-10' });
      assert.equal(overridden.value.label, 'Custom drop');
      assert.equal(overridden.value.order_id, 'ord-10');

      // Expired blip rejected when game_time_s reaches expires_at_s.
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'temp-1', kind: 'pickup', label: 'Temp', x: 1, y: 0, z: 0, expires_at_s: 20 });
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { blip_id: 'temp-1', game_time_s: 20 }), (e) => e.code === MAP_STATE);
      const beforeExpiry = await harness.write(w.session_id, 'map.setDestination', { blip_id: 'temp-1', game_time_s: 19 });
      assert.equal(beforeExpiry.value.blip_id, 'temp-1');

      const fromCoords = await harness.write(w.session_id, 'map.setDestination', { x: 0, y: 26.8, z: 0 });
      assert.equal(fromCoords.value.point_id, null);
      assert.equal(fromCoords.value.blip_id, null);
      assert.equal(fromCoords.value.order_id, null);
      assert.equal(fromCoords.value.label, 'Destination');
      assert.equal(fromCoords.value.source, 'coords');
      assert.equal(fromCoords.value.distance_m, 26.8);
      assert.equal(fromCoords.value.eta_s, 2);

      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { point_id: 'nope' }), (e) => e.code === MAP_NOT_FOUND);
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { blip_id: 'nope' }), (e) => e.code === MAP_NOT_FOUND);
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', {}), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { x: 1, y: 2 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { point_id: 'dock_port', label: '' }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.setDestination', { point_id: 'dock_port', order_id: '' }), (e) => e.code === MAP_ARG);

      const cleared = await harness.write(w.session_id, 'map.clearDestination', { reason: 'arrived' });
      assert.equal(cleared.value.cleared, true);
      assert.equal(cleared.value.reason, 'arrived');
      assert.equal(cleared.value.previous.id, fromCoords.value.id);
      const inactive = await harness.read(w.session_id, 'map.getDestination', {});
      assert.deepEqual(inactive.value, { active: false, destination: null, route: null });
      const again = await harness.write(w.session_id, 'map.clearDestination', {});
      assert.deepEqual(again.value, { cleared: false, previous: null, reason: null });

      // History keeps the latest 32 destination summaries.
      for (let i = 0; i < 35; i++) {
        await harness.write(w.session_id, 'map.setDestination', { x: i, y: 0, z: 0, label: `D${i}` });
      }
      const state = await readState(harness, w.session_id);
      assert.equal(state.history.length, 32);
      assert.equal(state.history[0].label, 'D3');
      assert.equal(state.history[31].label, 'D34');
      assert.equal(state.stats.destinations_set, 5 + 35);
      assert.equal(state.next_dest_seq, 5 + 35 + 1);
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: E interaction opens nearest menu, selection wraps over enabled entries, confirm and close', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      await harness.write(w.session_id, 'map.addBlip', {
        blip_id: 'pickup-1', kind: 'pickup', label: 'Duffel Bag', x: 5, y: 0, z: 0,
        order_id: 'ord-7', menu_entries: pickupEntries(),
      });

      // Nearby: default E-range and explicit radius/position behavior.
      const nearDefault = await harness.read(w.session_id, 'map.getNearby', {});
      assert.deepEqual(nearDefault.value.position, { x: 0, y: 0, z: 0 });
      assert.equal(nearDefault.value.radius_m, 12);
      assert.equal(nearDefault.value.count, 1);
      assert.deepEqual(nearDefault.value.nearby[0], {
        source: 'blip', id: 'pickup-1', kind: 'pickup', label: 'Duffel Bag', x: 5, y: 0, z: 0,
        distance_m: 5, radius_m: 12, interactive: true, menu_count: 3, order_id: 'ord-7',
      });
      const far = await harness.read(w.session_id, 'map.getNearby', { position: { x: 100, y: 0, z: 0 } });
      assert.equal(far.value.count, 0);

      // Entity radius caps the search even when a larger radius argument is given.
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'tiny', kind: 'pickup', label: 'Tiny', x: 0, y: 0, z: 8, radius_m: 5 });
      const smallRadius = await harness.read(w.session_id, 'map.getNearby', { radius: 50 });
      assert.deepEqual(smallRadius.value.nearby.map((n) => n.id), ['pickup-1']);
      assert.equal(smallRadius.value.radius_m, 50);

      // Large seed point radius is still clamped by search radius; point interactivity needs metadata.interactive.
      const airportDefault = await harness.read(w.session_id, 'map.getNearby', { position: { x: -2400, y: 30, z: -1150 } });
      assert.equal(airportDefault.value.count, 0);
      const airportWide = await harness.read(w.session_id, 'map.getNearby', { position: { x: -2400, y: 30, z: -1150 }, radius: 100 });
      assert.equal(airportWide.value.count, 1);
      assert.equal(airportWide.value.nearby[0].id, 'airport_vas');
      assert.equal(airportWide.value.nearby[0].distance_m, 50);
      assert.equal(airportWide.value.nearby[0].interactive, false);
      await assert.rejects(harness.read(w.session_id, 'map.getNearby', { radius: 5001 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.read(w.session_id, 'map.getNearby', { radius: -1 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.read(w.session_id, 'map.getNearby', { position: { x: 1, y: 2 } }), (e) => e.code === MAP_ARG);

      // Expired blips are excluded from getNearby when game_time_s is given.
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'exp-1', kind: 'pickup', label: 'Expiring', x: 0, y: 0, z: 0, expires_at_s: 30 });
      const withExp = await harness.read(w.session_id, 'map.getNearby', { game_time_s: 10 });
      assert.ok(withExp.value.nearby.some((n) => n.id === 'exp-1'));
      const expired = await harness.read(w.session_id, 'map.getNearby', { game_time_s: 30 });
      assert.equal(expired.value.nearby.some((n) => n.id === 'exp-1'), false);

      // Wrong key is rejected; nothing nearby does not open.
      await assert.rejects(harness.write(w.session_id, 'map.pressInteract', { key: 'Q' }), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.pressInteract', { key: 7 }), (e) => e.code === MAP_ARG);
      const nothing = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 100, y: 0, z: 0 } });
      assert.equal(nothing.value.opened, false);
      assert.equal(nothing.value.reason, 'nothing_nearby');
      assert.equal(nothing.value.interaction.open, false);

      // Near a pickup: opens menu, selects first enabled entry.
      const opened = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 5, y: 0, z: 0 } });
      assert.equal(opened.value.opened, true);
      const inter = opened.value.interaction;
      assert.equal(inter.open, true);
      assert.equal(inter.key, 'E');
      assert.equal(inter.source, 'blip');
      assert.equal(inter.blip_id, 'pickup-1');
      assert.equal(inter.point_id, null);
      assert.equal(inter.title, 'Duffel Bag');
      assert.equal(inter.selected_index, 0);
      assert.equal(inter.entries.length, 3);
      assert.equal(inter.entries[1].enabled, false);
      assert.equal(inter.order_id, 'ord-7');
      assert.deepEqual((await harness.read(w.session_id, 'map.getInteraction', {})).value, inter);

      const again = await harness.write(w.session_id, 'map.pressInteract', { key: 'e' });
      assert.equal(again.value.opened, false);
      assert.equal(again.value.already_open, true);

      // Selection: delta wraps across enabled entries only (0 -> 2 -> 0 -> 2).
      const d1 = await harness.write(w.session_id, 'map.selectInteraction', { delta: 1 });
      assert.equal(d1.value.selected_index, 2);
      assert.equal(d1.value.entry.id, 'more');
      const d2 = await harness.write(w.session_id, 'map.selectInteraction', { delta: 1 });
      assert.equal(d2.value.selected_index, 0);
      const d3 = await harness.write(w.session_id, 'map.selectInteraction', { delta: -1 });
      assert.equal(d3.value.selected_index, 2);
      const byId = await harness.write(w.session_id, 'map.selectInteraction', { entry_id: 'take' });
      assert.equal(byId.value.selected_index, 0);
      assert.equal(byId.value.entry.action, 'pickup.take');
      const byIndex = await harness.write(w.session_id, 'map.selectInteraction', { index: 2 });
      assert.equal(byIndex.value.selected_index, 2);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { index: 1 }), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { entry_id: 'leave' }), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { entry_id: 'missing' }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { index: 3 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { delta: 1.5 }), (e) => e.code === MAP_ARG);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', {}), (e) => e.code === MAP_ARG);

      // Disabled entry cannot be confirmed and leaves the menu open.
      await assert.rejects(harness.write(w.session_id, 'map.confirmInteraction', { entry_id: 'leave' }), (e) => e.code === MAP_STATE);
      await harness.write(w.session_id, 'map.selectInteraction', { index: 1 }).catch(() => {});
      assert.equal((await readState(harness, w.session_id)).interaction.open, true);

      // Confirm with entry_id selects it first, closes the menu and records history.
      const confirmed = await harness.write(w.session_id, 'map.confirmInteraction', { entry_id: 'take' });
      assert.deepEqual(confirmed.value, {
        confirmed: true,
        entry: { id: 'take', label: 'Take package', action: 'pickup.take', enabled: true },
        source: 'blip',
        point_id: null,
        blip_id: 'pickup-1',
        order_id: 'ord-7',
        title: 'Duffel Bag',
      });
      let state = await readState(harness, w.session_id);
      assert.equal(state.interaction.open, false);
      assert.equal(state.stats.interactions_opened, 1);
      assert.equal(state.stats.entries_chosen, 1);
      assert.equal(state.history.length, 1);
      assert.equal(state.history[0].type, 'interaction');
      assert.equal(state.history[0].entry_id, 'take');
      assert.equal(state.history[0].order_id, 'ord-7');
      await assert.rejects(harness.write(w.session_id, 'map.confirmInteraction', {}), (e) => e.code === MAP_STATE);
      await assert.rejects(harness.write(w.session_id, 'map.selectInteraction', { delta: 1 }), (e) => e.code === MAP_STATE);

      // Close is idempotent.
      await harness.write(w.session_id, 'map.pressInteract', { position: { x: 5, y: 0, z: 0 } });
      const closed = await harness.write(w.session_id, 'map.closeInteraction', {});
      assert.equal(closed.value.closed, true);
      assert.equal(closed.value.interaction.open, false);
      const closedAgain = await harness.write(w.session_id, 'map.closeInteraction', {});
      assert.equal(closedAgain.value.closed, false);

      // Multiple nearby: picks closest.
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'near-a', kind: 'pickup', label: 'A', x: 9, y: 0, z: 0, menu_entries: [{ id: 'a', label: 'A' }] });
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'near-b', kind: 'pickup', label: 'B', x: 2, y: 0, z: 0, menu_entries: [{ id: 'b', label: 'B' }] });
      const nearest = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 0, y: 0, z: 0 } });
      assert.equal(nearest.value.opened, true);
      assert.equal(nearest.value.interaction.blip_id, 'near-b');
      await harness.write(w.session_id, 'map.closeInteraction', {});

      // Point interaction requires metadata.interactive === true.
      await harness.write(w.session_id, 'map.registerPoint', {
        point_id: 'prop-1', kind: 'property', label: 'Ocean View', x: 0, y: 0, z: 30, radius_m: 10,
        menu_entries: [{ id: 'buy', label: 'Buy property', action: 'property.buy' }],
        metadata: { interactive: true },
      });
      await harness.write(w.session_id, 'map.registerPoint', {
        point_id: 'prop-2', kind: 'property', label: 'Locked', x: 0, y: 0, z: 31, radius_m: 10,
        menu_entries: [{ id: 'buy', label: 'Buy property', action: 'property.buy' }],
      });
      const pointNear = await harness.read(w.session_id, 'map.getNearby', { position: { x: 0, y: 0, z: 30 } });
      const p2 = pointNear.value.nearby.find((n) => n.id === 'prop-2');
      assert.equal(p2.interactive, false);
      const pointOpen = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 0, y: 0, z: 30 } });
      assert.equal(pointOpen.value.interaction.source, 'point');
      assert.equal(pointOpen.value.interaction.point_id, 'prop-1');
      assert.equal(pointOpen.value.interaction.blip_id, null);
      const pointConfirm = await harness.write(w.session_id, 'map.confirmInteraction', {});
      assert.equal(pointConfirm.value.source, 'point');
      assert.equal(pointConfirm.value.point_id, 'prop-1');
      assert.equal(pointConfirm.value.order_id, null);
      assert.equal(pointConfirm.value.entry.id, 'buy');

      // Non-string key rejected as ARG.
      await assert.rejects(harness.write(w.session_id, 'map.pressInteract', { key: 1 }), (e) => e.code === MAP_ARG);
      state = await readState(harness, w.session_id);
      assert.equal(state.stats.interactions_opened, 4);
      assert.equal(state.stats.entries_chosen, 2);
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: hotpatch surfaces for config, memory, vtable, function hook and api intercept', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      // config_hot: interactionRadiusM drives getNearby and pressInteract.
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'far-20', kind: 'pickup', label: 'Far', x: 20, y: 0, z: 0, radius_m: 50, menu_entries: [{ id: 'use', label: 'Use' }] });
      const before = await harness.read(w.session_id, 'map.getNearby', {});
      assert.equal(before.value.count, 0);
      harness.kernel.setConfigOverride('map', 'interactionRadiusM', 25);
      const during = await harness.read(w.session_id, 'map.getNearby', {});
      assert.equal(during.value.radius_m, 25);
      assert.equal(during.value.count, 1);
      assert.equal(during.value.nearby[0].distance_m, 20);
      const opened = await harness.write(w.session_id, 'map.pressInteract', { position: { x: 0, y: 0, z: 0 } });
      assert.equal(opened.value.opened, true);
      assert.equal(opened.value.interaction.blip_id, 'far-20');
      await harness.write(w.session_id, 'map.closeInteraction', {});
      harness.kernel.clearConfigOverride('map', 'interactionRadiusM');
      const restored = await harness.read(w.session_id, 'map.getNearby', {});
      assert.equal(restored.value.count, 0);

      // memory_bytes: maxBlips word in map.render.config controls the effective blip limit.
      harness.kernel.writeMemory('map.render.config', 0, Buffer.from('01000000', 'hex'), { expect: Buffer.from('40000000', 'hex') });
      const mem = await harness.read(w.session_id, 'map.getRuntimeMemory', {});
      assert.deepEqual(mem.value, { max_blips: 1, interaction_radius_cm: 1200, max_points: 32, hex: '01000000b00400002000000000000000' });
      await assert.rejects(harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Over', x: 0, y: 0, z: 0 }), (e) => e.code === MAP_LIMIT);
      harness.kernel.writeMemory('map.render.config', 0, Buffer.from('40000000', 'hex'), { expect: Buffer.from('01000000', 'hex') });

      // vtable: swap blip dispatch pointer.
      harness.kernel.setVtable('map.blip.dispatch', 0x7ff600801100);
      let state = await readState(harness, w.session_id);
      assert.equal(state.blipDispatch, 'alternate');
      harness.kernel.setVtable('map.blip.dispatch', 0x7ff600801000);
      state = await readState(harness, w.session_id);
      assert.equal(state.blipDispatch, 'default');

      // function_hook: map.routeSpeed wraps map.getRoute and scales eta_s.
      await harness.write(w.session_id, 'map.setDestination', { x: 13.4, y: 0, z: 0 });
      const baseRoute = await harness.read(w.session_id, 'map.getRoute', {});
      assert.equal(baseRoute.value.route.eta_s, 1);
      assert.equal(baseRoute.value.route.hook, undefined);
      const hook = harness.runtime.hotpatchManager.hooks['map.routeSpeed'];
      assert.ok(hook);
      harness.kernel.createHandlerOverride('map.getRoute', (ctx, args) => hook.handler(ctx, args, {}));
      const scaled = await harness.read(w.session_id, 'map.getRoute', {});
      assert.equal(scaled.value.route.eta_s, 0.5);
      assert.equal(scaled.value.route.hook, 'map.routeSpeed');
      assert.equal(scaled.value.route.distance_m, 13.4);
      assert.equal(scaled.value.route.destination.x, 13.4);
      harness.kernel.removeHandlerOverride('map.getRoute');
      harness.kernel.createHandlerOverride('map.getRoute', (ctx, args) => hook.handler(ctx, args, { scale: 2 }));
      const doubled = await harness.read(w.session_id, 'map.getRoute', {});
      assert.equal(doubled.value.route.eta_s, 2);
      assert.equal(doubled.value.route.hook, 'map.routeSpeed');
      harness.kernel.removeHandlerOverride('map.getRoute');
      const plain = await harness.read(w.session_id, 'map.getRoute', {});
      assert.equal(plain.value.route.eta_s, 1);
      assert.equal(plain.value.route.hook, undefined);

      // api_intercept: intercept map.getState through the kernel interceptor list.
      const added = harness.kernel.addInterceptor({
        kit: 'map',
        method: 'map.getState',
        patchId: 'map-tag-test',
        fn: (result) => ({ ...result, stateTag: 'intercepted' }),
      });
      assert.ok(added.id);
      const tagged = await readState(harness, w.session_id);
      assert.equal(tagged.stateTag, 'intercepted');
      assert.equal(tagged.stats.blips_added, 1);
      assert.equal(harness.kernel.removeInterceptorsByPatch('map-tag-test'), 1);
      const untagged = await readState(harness, w.session_id);
      assert.equal(untagged.stateTag, undefined);
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: reset restores initial state, ids, stats and history', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    await harness.withWrite(['map'], async (w) => {
      await harness.write(w.session_id, 'map.registerPoint', { kind: 'custom', label: 'Mine', x: 1, y: 1, z: 1 });
      await harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Item', x: 0, y: 0, z: 0, menu_entries: pickupEntries() });
      await harness.write(w.session_id, 'map.setDestination', { point_id: 'dock_port' });
      await harness.write(w.session_id, 'map.pressInteract', { position: { x: 0, y: 0, z: 0 } });
      await harness.write(w.session_id, 'map.confirmInteraction', {});
      await harness.write(w.session_id, 'map.setPlayerPosition', { x: 50, y: 5, z: 50 });
      await harness.write(w.session_id, 'map.removePoint', { point_id: 'airport_vas' });

      const reset = await harness.write(w.session_id, 'map.reset', {});
      assert.equal(reset.value.blipDispatch, 'default');
      assert.equal(reset.value.player_position.x, 0);
      const state = await readState(harness, w.session_id);
      assert.deepEqual(state.player_position, { x: 0, y: 0, z: 0 });
      assert.deepEqual(state.point_order, SEED_IDS);
      assert.equal(state.points.airport_vas.source, 'seed');
      assert.equal(state.points.airport_vas.label, 'Vice City International Airport');
      assert.equal(state.point_1, undefined);
      assert.deepEqual(state.blips, {});
      assert.deepEqual(state.blip_order, []);
      assert.equal(state.next_blip_id, 1);
      assert.equal(state.next_point_id, 1);
      assert.equal(state.next_dest_seq, 1);
      assert.equal(state.destination, null);
      assert.deepEqual(state.history, []);
      assert.deepEqual(state.stats, { destinations_set: 0, blips_added: 0, interactions_opened: 0, entries_chosen: 0 });
      assert.equal(state.interaction.open, false);
      assert.equal(state.interaction.entries.length, 0);

      const p = await harness.write(w.session_id, 'map.registerPoint', { kind: 'custom', label: 'Again', x: 0, y: 0, z: 0 });
      assert.equal(p.value.id, 'point_1');
      const b = await harness.write(w.session_id, 'map.addBlip', { kind: 'pickup', label: 'Again', x: 0, y: 0, z: 0 });
      assert.equal(b.value.id, 'blip_1');
      const d = await harness.write(w.session_id, 'map.setDestination', { point_id: 'point_1' });
      assert.equal(d.value.id, 'dest_1');
    });
  } finally {
    await harness.cleanup();
  }
});

test('map kit: permissions, probes and read/write gating', async () => {
  const harness = await createHarness({ kits: ['map'] });
  try {
    const readOnly = harness.session({ permissions: ['map.read'] });
    const state = await readState(harness, readOnly.session_id);
    assert.equal(state.point_order.length, 5);
    await assert.rejects(harness.write(readOnly.session_id, 'map.addBlip', { kind: 'pickup', label: 'X', x: 0, y: 0, z: 0 }), (e) => e.code === ERROR_CODES.PERMISSION);

    const noPerms = harness.session({ permissions: [] });
    await assert.rejects(harness.read(noPerms.session_id, 'map.getState', {}), (e) => e.code === ERROR_CODES.PERMISSION);

    const allPerms = harness.session({ permissions: harness.grantAll() });
    await assert.rejects(harness.write(allPerms.session_id, 'map.addBlip', { kind: 'pickup', label: 'X', x: 0, y: 0, z: 0 }), (e) => e.code === ERROR_CODES.WRITE_WINDOW);

    const probes = [];
    harness.kernel.setProbeSink((point, data) => probes.push({ point, data }));
    await harness.withWrite(['map'], async (w) => {
      await harness.write(w.session_id, 'map.setPlayerPosition', { x: 3, y: 0, z: 4 });
      await harness.write(w.session_id, 'map.addBlip', { blip_id: 'probe-1', kind: 'pickup', label: 'Probe', x: 3, y: 0, z: 4, menu_entries: [{ id: 'ok', label: 'OK', action: 'probe.ok' }] });
      await harness.write(w.session_id, 'map.setDestination', { blip_id: 'probe-1' });
      await harness.read(w.session_id, 'map.getRoute', {});
      await harness.write(w.session_id, 'map.pressInteract', {});
      await harness.write(w.session_id, 'map.selectInteraction', { delta: 1 });
      await harness.write(w.session_id, 'map.confirmInteraction', {});
      await harness.write(w.session_id, 'map.reset', {});
    });
    const points = new Set(probes.map((p) => p.point));
    for (const expected of ['map.destination', 'map.blip', 'map.interaction', 'map.route', 'map.point', 'map.reset']) {
      assert.ok(points.has(expected), `missing probe ${expected}`);
    }
    const destinationProbe = probes.find((p) => p.point === 'map.destination');
    assert.equal(destinationProbe.data.source, 'blip');
    const playerProbe = probes.find((p) => p.point === 'map.point');
    assert.deepEqual({ x: playerProbe.data.x, y: playerProbe.data.y, z: playerProbe.data.z }, { x: 3, y: 0, z: 4 });
  } finally {
    await harness.cleanup();
  }
});
