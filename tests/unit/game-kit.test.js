import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

async function withHarness(kits, fn, opts = {}) {
  const h = await createHarness({ kits, ...opts });
  try {
    await fn(h);
  } finally {
    await h.cleanup();
  }
}

const call = (h, method, args = {}) => h.kernel.call(method, args);
const readValue = async (h, sid, method, args = {}) => (await h.read(sid, method, args)).value;
const writeValue = async (h, sid, method, args = {}) => (await h.write(sid, method, args)).value;

function expectCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

async function applyTestPatch(h, { target, patch_type, original = {}, patched = {}, preconditions = [], matrix_item_id }) {
  const artifact = h.runtime.artifactStore.writeArtifact({
    type: 'hotpatch_evidence',
    resource_versions: h.kernel.resourceVersions(),
    data: { note: 'game-kit test evidence' },
  });
  const rec = h.runtime.hotpatchManager.discover({
    target,
    patch_type,
    matrix_item_id,
    evidence_artifact_ids: [artifact.artifact_id],
  });
  h.runtime.hotpatchManager.analyze(rec.patch_id, {
    original,
    patched,
    preconditions,
    verification_plan: [{ type: 'custom', name: 'effect_ok' }],
    rollback_plan: { snapshot_scope: ['game'] },
  });
  h.runtime.hotpatchManager.propose(rec.patch_id, { proposed_by: 'tester' });
  h.runtime.hotpatchManager.approve(rec.patch_id, { approver: 'tester' });
  const w = await h.openWrite(['game'], { ai_id: 'tester' });
  try {
    await h.runtime.hotpatchManager.apply(rec.patch_id, { windowId: w.window.window_id, taskId: w.task_id });
    const verified = await h.runtime.hotpatchManager.verify(rec.patch_id, { passed: true, checks: { effect_ok: true } });
    assert.equal(verified.ok, true);
    await w.finish();
    return rec.patch_id;
  } catch (err) {
    await w.abort('unit_patch_cleanup').catch(() => {});
    throw err;
  }
}

test('game kit: initial state, runtime memory, clock and read surfaces', async () => {
  await withHarness(['game'], async (h) => {
    const reader = h.session({ permissions: ['game.read'] });
    const state = await readValue(h, reader.session_id, 'game.getState');
    assert.deepEqual(state.clock, { day: 0, time_of_day_s: 0, total_s: 0 });
    assert.deepEqual(state.player, {
      position: { x: 0, y: 0, z: 0 },
      zone: null,
      current_vehicle_id: null,
      illegal_activity_flag: false,
      illegal_activity_note: null,
    });
    assert.deepEqual(state.accounts, { buckme: 250000, cash: 25000 });
    assert.deepEqual(state.wanted, { level: 0, crimes: [], next_crime_id: 1 });
    assert.deepEqual(state.inventory, {
      weapons: { fist: 1 },
      weapon_order: ['fist'],
      equipped: 'fist',
      carrying: false,
      armor: 0,
    });
    assert.deepEqual(state.vehicles, { owned: {}, order: [] });
    assert.deepEqual(state.keys, {});
    assert.deepEqual(state.properties, { owned: {}, order: [] });
    assert.deepEqual(state.prompts, { active: null, history: [], next_id: 1 });
    assert.deepEqual(state.subtitles, { current: null, history: [], next_id: 1 });
    assert.equal(state.stats.registrations, 0);
    assert.equal(state.stats.properties_bought, 0);
    assert.equal(state.lawDispatch, 'default');
    assert.equal(state.resource_version, 1);

    const mem = await readValue(h, reader.session_id, 'game.getRuntimeMemory');
    assert.deepEqual(mem, {
      registration_fee_bps: 300,
      max_wanted_level: 5,
      crime_memory_seconds: 600,
      day_length_seconds: 86400,
      hex: '2c010000050000005802000080510100',
    });

    const clock = await readValue(h, reader.session_id, 'game.getClock');
    assert.deepEqual(clock, {
      day: 0,
      hour: 0,
      minute: 0,
      second: 0,
      time_of_day_s: 0,
      total_s: 0,
      day_length_s: 86400,
      formatted: 'Day 1 00:00',
    });

    const balances = await readValue(h, reader.session_id, 'game.getBalances');
    assert.deepEqual(balances, { buckme: 250000, cash: 25000, total: 275000 });

    const wanted = await readValue(h, reader.session_id, 'game.getWanted');
    assert.deepEqual(wanted, { level: 0, max_level: 5, crimes: [], wanted: false });

    const player = await readValue(h, reader.session_id, 'game.getPlayer');
    assert.deepEqual(player, {
      position: { x: 0, y: 0, z: 0 },
      zone: null,
      current_vehicle_id: null,
      illegal_activity: false,
      carrying_weapon: false,
      equipped_weapon: 'fist',
      owns_aircraft: false,
      armed: false,
    });

    const inv = await readValue(h, reader.session_id, 'game.getInventory');
    assert.deepEqual(inv, {
      weapons: [{ weapon: 'fist', quantity: 1 }],
      equipped: 'fist',
      carrying: false,
      armor: 0,
    });

    const fist = await readValue(h, reader.session_id, 'game.hasWeapon', { weapon: 'fist' });
    assert.deepEqual(fist, { weapon: 'fist', owned: true, quantity: 1, carrying: false });
    await expectCode(h.read(reader.session_id, 'game.hasWeapon', { weapon: '   ' }), ERROR_CODES.GAME_ARG);

    assert.deepEqual(await readValue(h, reader.session_id, 'game.getOwnedVehicles'), { count: 0, order: [], vehicles: [] });
    assert.deepEqual(await readValue(h, reader.session_id, 'game.getOwnedProperties'), { count: 0, order: [], properties: [] });
    await expectCode(h.read(reader.session_id, 'game.getVehicleRegistration', { vehicle_id: 'nope' }), ERROR_CODES.GAME_NOT_FOUND);
    assert.deepEqual(await readValue(h, reader.session_id, 'game.getPrompt'), { active: null });
    assert.deepEqual(await readValue(h, reader.session_id, 'game.getSubtitle'), { active: null });
    assert.deepEqual(await readValue(h, reader.session_id, 'game.getSubtitles'), { count: 0, subtitles: [] });
    await expectCode(h.read(reader.session_id, 'game.getSubtitles', { limit: 0 }), ERROR_CODES.GAME_ARG);

    const priv = await readValue(h, reader.session_id, 'game.getAirportPrivileges');
    assert.deepEqual(priv, {
      owns_aircraft: false,
      aircraft_owned_ids: [],
      airport_weapon_exempt: true,
      owned_aircraft_no_wanted: true,
      zone: null,
    });

    const clean = await readValue(h, reader.session_id, 'game.isCleanRecord');
    assert.deepEqual(clean, {
      clean: true,
      wanted_level: 0,
      active_crimes: 0,
      illegal_activity: false,
      reason: 'clean',
    });

    // Permission and write-window enforcement.
    await expectCode(h.write(reader.session_id, 'game.advanceTime', { seconds: 1 }), ERROR_CODES.PERMISSION);
    const noPerms = h.session({ permissions: [] });
    await expectCode(h.read(noPerms.session_id, 'game.getState', {}), ERROR_CODES.PERMISSION);
    const allPerms = h.session({ permissions: h.grantAll() });
    await expectCode(h.write(allPerms.session_id, 'game.advanceTime', { seconds: 1 }), ERROR_CODES.WRITE_WINDOW);
  });
});

test('game kit: advanceTime day rollover, prompt/subtitle expiry and crime pruning', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const t1 = await writeValue(h, sid, 'game.advanceTime', { seconds: 38160 });
      assert.equal(t1.clock.total_s, 38160);
      assert.equal(t1.clock.day, 0);
      assert.equal(t1.expired_prompt, false);
      assert.equal(t1.expired_subtitle, false);
      assert.equal(t1.pruned_crimes, 0);
      const c1 = await readValue(h, sid, 'game.getClock');
      assert.equal(c1.formatted, 'Day 1 10:36');
      assert.equal(c1.hour, 10);
      assert.equal(c1.minute, 36);

      const dayRoll = await writeValue(h, sid, 'game.advanceTime', { seconds: 86400 - 38160 });
      assert.equal(dayRoll.clock.day, 1);
      assert.equal(dayRoll.clock.time_of_day_s, 0);
      assert.equal((await readValue(h, sid, 'game.getClock')).formatted, 'Day 2 00:00');

      await expectCode(h.write(sid, 'game.advanceTime', { seconds: -1 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.advanceTime', { seconds: 7 * 86400 + 1 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.advanceTime', { seconds: Number.NaN }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.advanceTime', { seconds: '5' }), ERROR_CODES.GAME_ARG);

      // Crime memory pruning after crimeMemorySeconds (600).
      const reported = await writeValue(h, sid, 'game.reportCrime', { type: 'speeding', description: 'ran a red light' });
      assert.equal(reported.suppressed, false);
      assert.equal(reported.wanted_level, 1);
      assert.equal(reported.crime.id, 'crime_1');
      assert.equal(reported.crime.at_s, dayRoll.clock.total_s);
      assert.deepEqual(reported.crime.position, { x: 0, y: 0, z: 0 });
      let wanted = await readValue(h, sid, 'game.getWanted');
      assert.equal(wanted.crimes.length, 1);
      assert.equal(wanted.wanted, true);

      const stillFresh = await writeValue(h, sid, 'game.advanceTime', { seconds: 300 });
      assert.equal(stillFresh.pruned_crimes, 0);
      assert.equal((await readValue(h, sid, 'game.getWanted')).crimes.length, 1);

      const stale = await writeValue(h, sid, 'game.advanceTime', { seconds: 301 });
      assert.equal(stale.pruned_crimes, 1);
      wanted = await readValue(h, sid, 'game.getWanted');
      assert.equal(wanted.crimes.length, 0);
      assert.equal(wanted.level, 1, 'pruning crimes does not lower the wanted level');

      // setWantedLevel(0) clears crimes.
      await writeValue(h, sid, 'game.setWantedLevel', { level: 0 });
      assert.equal((await readValue(h, sid, 'game.getWanted')).level, 0);
      await expectCode(h.write(sid, 'game.setWantedLevel', { level: 6 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.setWantedLevel', { level: 1.5 }), ERROR_CODES.GAME_ARG);

      // Prompt timeout expiry.
      await writeValue(h, sid, 'game.showChoice', {
        prompt: 'Continue?',
        options: [{ id: 'accept', label: 'Accept', key: 'SPACE' }],
        timeout_s: 10,
      });
      const half = await writeValue(h, sid, 'game.advanceTime', { seconds: 5 });
      assert.equal(half.expired_prompt, false);
      assert.ok((await readValue(h, sid, 'game.getPrompt')).active);
      const timedOut = await writeValue(h, sid, 'game.advanceTime', { seconds: 5 });
      assert.equal(timedOut.expired_prompt, true);
      assert.equal((await readValue(h, sid, 'game.getPrompt')).active, null);
      const gs = await readValue(h, sid, 'game.getState');
      assert.equal(gs.prompts.history.length, 1);
      assert.equal(gs.prompts.history[0].expired, true);
      assert.equal(gs.prompts.history[0].prompt_id, 'prompt_1');
      assert.equal(gs.prompts.active, null);

      // Subtitle expiry.
      await writeValue(h, sid, 'game.showSubtitle', { text: 'Stay tuned', duration_s: 4 });
      const subHalf = await writeValue(h, sid, 'game.advanceTime', { seconds: 2 });
      assert.equal(subHalf.expired_subtitle, false);
      const subExpired = await writeValue(h, sid, 'game.advanceTime', { seconds: 2 });
      assert.equal(subExpired.expired_subtitle, true);
      assert.equal((await readValue(h, sid, 'game.getSubtitle')).active, null);
      const subs = await readValue(h, sid, 'game.getSubtitles');
      assert.equal(subs.count, 1);
      assert.equal(subs.subtitles[0].text, 'Stay tuned');
      assert.equal(subs.subtitles[0].expired, true);

      // Reset restores fresh defaults.
      const reset = await writeValue(h, sid, 'game.reset');
      assert.equal(reset.reset, true);
      const afterReset = await readValue(h, sid, 'game.getState');
      assert.equal(afterReset.accounts.buckme, 250000);
      assert.equal(afterReset.clock.total_s, 0);
      assert.equal(afterReset.prompts.next_id, 1);
      assert.equal(afterReset.subtitles.next_id, 1);
      assert.equal(afterReset.stats.crimes_reported, 0);
    });
  });
});

test('game kit: balances set, credit, debit and insufficient funds', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const credit = await writeValue(h, sid, 'game.credit', { method: 'buckme', amount: 5000, reason: 'bonus' });
      assert.deepEqual(credit, {
        method: 'buckme',
        amount: 5000,
        balance: 255000,
        balances: { buckme: 255000, cash: 25000, total: 280000 },
        reason: 'bonus',
      });

      const debit = await writeValue(h, sid, 'game.debit', { method: 'cash', amount: 5000, reason: 'repair' });
      assert.deepEqual(debit, {
        method: 'cash',
        amount: 5000,
        balance: 20000,
        balances: { buckme: 255000, cash: 20000, total: 275000 },
        reason: 'repair',
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.total_paid_cash, 5000);
      assert.equal(state.stats.total_paid_buckme, 0);

      const debit2 = await writeValue(h, sid, 'game.debit', { method: 'buckme', amount: 1000 });
      assert.equal(debit2.reason, null);
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.total_paid_buckme, 1000);

      // Insufficient funds leaves balances unchanged and reports details.
      await assert.rejects(h.write(sid, 'game.debit', { method: 'buckme', amount: 1000000 }), (err) => {
        assert.equal(err.code, ERROR_CODES.GAME_INSUFFICIENT_FUNDS);
        assert.deepEqual(err.details, {
          method: 'buckme',
          balance: 254000,
          required: 1000000,
          shortfall: 746000,
        });
        return true;
      });
      assert.deepEqual(await readValue(h, sid, 'game.getBalances'), { buckme: 254000, cash: 20000, total: 274000 });

      const set = await writeValue(h, sid, 'game.setBalance', { method: 'cash', amount: 1234 });
      assert.deepEqual(set, { buckme: 254000, cash: 1234, total: 255234 });

      await expectCode(h.write(sid, 'game.setBalance', { method: 'gold', amount: 1 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.setBalance', { method: 'cash', amount: -1 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.setBalance', { method: 'cash', amount: 1000000000 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.credit', { method: 'cash', amount: 0 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.credit', { method: 'cash', amount: Number.POSITIVE_INFINITY }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.debit', { method: 'cash', amount: -10 }), ERROR_CODES.GAME_ARG);

      await writeValue(h, sid, 'game.setBalance', { method: 'buckme', amount: 999999999 });
      await assert.rejects(h.write(sid, 'game.credit', { method: 'buckme', amount: 1 }), (err) => {
        assert.equal(err.code, ERROR_CODES.GAME_LIMIT);
        assert.equal(err.details.max, 999999999);
        assert.equal(err.details.balance, 999999999);
        return true;
      });
      assert.equal((await readValue(h, sid, 'game.getBalances')).buckme, 999999999);
    });
  });
});

test('game kit: registration fee validation, rounding and auto keys', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const quote = await readValue(h, sid, 'game.computeRegistrationFee', { price: 100000 });
      assert.deepEqual(quote, { price: 100000, fee_rate_bps: 300, rate_percent: 3, fee: 3000 });
      const quote2 = await readValue(h, sid, 'game.computeRegistrationFee', { price: 12345, fee_rate_bps: 333 });
      assert.equal(quote2.fee, 411);
      assert.equal(quote2.rate_percent, 3.33);
      const minFee = await readValue(h, sid, 'game.computeRegistrationFee', { price: 1, fee_rate_bps: 200 });
      assert.equal(minFee.fee, 1);
      const maxFee = await readValue(h, sid, 'game.computeRegistrationFee', { price: 100000, fee_rate_bps: 500 });
      assert.equal(maxFee.fee, 5000);
      assert.equal(maxFee.rate_percent, 5);

      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 0 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: -5 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1e12 + 1 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1000, fee_rate_bps: 199 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1000, fee_rate_bps: 501 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1000, fee_rate_bps: 250.5 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1000, fee_rate_bps: '300' }), ERROR_CODES.GAME_ARG);

      // Config override outside 200..500 must be rejected too.
      h.kernel.setConfigOverride('game', 'registrationFeeBps', 100);
      await expectCode(h.read(sid, 'game.computeRegistrationFee', { price: 1000 }), ERROR_CODES.GAME_ARG);
      h.kernel.setConfigOverride('game', 'registrationFeeBps', 250);
      assert.equal((await readValue(h, sid, 'game.computeRegistrationFee', { price: 100000 })).fee, 2500);
      h.kernel.clearConfigOverride('game', 'registrationFeeBps');

      // Register vehicle: fee debited, registration + auto keys granted in one mutation.
      const reg = await writeValue(h, sid, 'game.registerVehicle', {
        vehicle_id: 'car_1',
        price: 100000,
        model: 'stallion',
      });
      assert.equal(reg.fee, 3000);
      assert.equal(reg.unlocked_by_keys, true);
      assert.deepEqual(reg.registration, {
        vehicle_id: 'car_1',
        owner: 'player',
        model: 'stallion',
        category: 'land',
        is_aircraft: false,
        price: 100000,
        fee_rate_bps: 300,
        fee: 3000,
        payment_method: 'buckme',
        registered_at_s: 0,
        registered_day: 0,
      });
      assert.deepEqual(reg.keys, {
        vehicle_id: 'car_1',
        source: 'vibay_purchase',
        granted_at_s: 0,
        granted_day: 0,
      });
      assert.deepEqual(reg.balances, { buckme: 247000, cash: 25000, total: 272000 });

      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.registrations, 1);
      assert.equal(state.stats.fees_collected, 3000);
      assert.equal(state.stats.total_paid_buckme, 3000);
      assert.equal(state.stats.keys_granted, 1);
      assert.deepEqual(state.vehicles.order, ['car_1']);
      assert.ok(state.keys.car_1);

      const got = await readValue(h, sid, 'game.getVehicleRegistration', { vehicle_id: 'car_1' });
      assert.deepEqual(got, reg.registration);
      const owned = await readValue(h, sid, 'game.getOwnedVehicles');
      assert.equal(owned.count, 1);
      assert.deepEqual(owned.order, ['car_1']);
      assert.deepEqual(owned.vehicles, [reg.registration]);
      assert.deepEqual(await readValue(h, sid, 'game.hasVehicleKeys', { vehicle_id: 'car_1' }), {
        vehicle_id: 'car_1',
        has_keys: true,
        owned: true,
      });
      assert.deepEqual(await readValue(h, sid, 'game.canEnterVehicle', { vehicle_id: 'car_1' }), {
        allowed: true,
        has_keys: true,
        owned: true,
        reason: 'owned_with_keys',
      });

      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'car_1', price: 100000 }),
        ERROR_CODES.GAME_STATE,
      );
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'car_x', price: 100000, fee_rate_bps: 900 }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'car_x', price: 0 }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: '', price: 100 }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'car_x', price: 100, category: '' }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'car_x', price: 100, payment_method: 'card' }),
        ERROR_CODES.GAME_ARG,
      );

      // Insufficient fee leaves state completely unchanged.
      h.kernel.setConfigOverride('game', 'registrationFeeBps', 500);
      await writeValue(h, sid, 'game.setBalance', { method: 'cash', amount: 100 });
      const before = await readValue(h, sid, 'game.getState');
      await assert.rejects(
        h.write(sid, 'game.registerVehicle', {
          vehicle_id: 'car_cash',
          price: 100000,
          payment_method: 'cash',
        }),
        (err) => {
          assert.equal(err.code, ERROR_CODES.GAME_INSUFFICIENT_FUNDS);
          assert.deepEqual(err.details, { method: 'cash', balance: 100, required: 5000, shortfall: 4900 });
          return true;
        },
      );
      const after = await readValue(h, sid, 'game.getState');
      assert.deepEqual(after.accounts, before.accounts);
      assert.deepEqual(after.vehicles, before.vehicles);
      assert.deepEqual(after.keys, before.keys);
      assert.deepEqual(after.stats, before.stats);
      h.kernel.clearConfigOverride('game', 'registrationFeeBps');

      // Category/is_aircraft normalization.
      await writeValue(h, sid, 'game.setBalance', { method: 'cash', amount: 50000 });
      const heli = await writeValue(h, sid, 'game.registerVehicle', {
        vehicle_id: 'heli_1',
        price: 200000,
        category: 'helicopter',
        payment_method: 'cash',
      });
      assert.equal(heli.registration.is_aircraft, true);
    });
  });
});

test('game kit: registration checks VehicleKit resource existence when loaded', async () => {
  await withHarness(['game', 'vehicle'], async (h) => {
    await h.withWrite(['game', 'vehicle'], async (w) => {
      const sid = w.session_id;
      await writeValue(h, sid, 'vehicle.spawnVehicle', { vehicleId: 'veh_1', model: 'stallion' });
      const reg = await writeValue(h, sid, 'game.registerVehicle', { vehicle_id: 'veh_1', price: 100000 });
      assert.equal(reg.fee, 3000);
      assert.equal(reg.registration.model, null);
      assert.equal(reg.registration.vehicle_id, 'veh_1');
      await expectCode(
        h.write(sid, 'game.registerVehicle', { vehicle_id: 'veh_missing', price: 100000 }),
        ERROR_CODES.GAME_NOT_FOUND,
      );
    });
  });

  // Without VehicleKit loaded the existence check is skipped.
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const reg = await writeValue(h, w.session_id, 'game.registerVehicle', { vehicle_id: 'ghost_1', price: 100000 });
      assert.equal(reg.registration.vehicle_id, 'ghost_1');
    });
  });
});

test('game kit: keys, unlock allowed/denied, canEnterVehicle and enter/exit', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      await expectCode(h.write(sid, 'game.unlockVehicle', { vehicle_id: 'car_9' }), ERROR_CODES.GAME_LOCKED);
      await expectCode(h.write(sid, 'game.grantVehicleKeys', { vehicle_id: '' }), ERROR_CODES.GAME_ARG);
      assert.deepEqual(await readValue(h, sid, 'game.canEnterVehicle', { vehicle_id: 'car_9' }), {
        allowed: false,
        has_keys: false,
        owned: false,
        reason: 'keys_required',
      });
      assert.deepEqual(await readValue(h, sid, 'game.hasVehicleKeys', { vehicle_id: 'car_9' }), {
        vehicle_id: 'car_9',
        has_keys: false,
        owned: false,
      });

      const first = await writeValue(h, sid, 'game.grantVehicleKeys', { vehicle_id: 'car_9', source: 'mission' });
      assert.deepEqual(first, {
        vehicle_id: 'car_9',
        granted: true,
        already_had_keys: false,
        keys: { vehicle_id: 'car_9', source: 'mission', granted_at_s: 0, granted_day: 0 },
      });
      const second = await writeValue(h, sid, 'game.grantVehicleKeys', { vehicle_id: 'car_9', source: 'other' });
      assert.deepEqual(second, {
        vehicle_id: 'car_9',
        granted: false,
        already_had_keys: true,
        keys: { vehicle_id: 'car_9', source: 'mission', granted_at_s: 0, granted_day: 0 },
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.keys_granted, 1);

      assert.deepEqual(await readValue(h, sid, 'game.hasVehicleKeys', { vehicle_id: 'car_9' }), {
        vehicle_id: 'car_9',
        has_keys: true,
        owned: false,
      });
      assert.deepEqual(await readValue(h, sid, 'game.canEnterVehicle', { vehicle_id: 'car_9' }), {
        allowed: true,
        has_keys: true,
        owned: false,
        reason: 'owned_with_keys',
      });
      assert.deepEqual(await writeValue(h, sid, 'game.unlockVehicle', { vehicle_id: 'car_9' }), {
        vehicle_id: 'car_9',
        unlocked: true,
        method: 'keys',
      });

      // Non-owned vehicle entry is allowed without theft crime.
      const entered = await writeValue(h, sid, 'game.enterVehicle', { vehicle_id: 'car_9' });
      assert.deepEqual(entered, {
        vehicle_id: 'car_9',
        entered: true,
        owned: false,
        owned_aircraft: false,
        wanted_raised: false,
        crime_stats_updated: false,
        wanted_level: 0,
      });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.player.current_vehicle_id, 'car_9');
      assert.equal(state.stats.vehicles_entered, 1);
      assert.equal(state.stats.crimes_reported, 0);
      assert.equal(state.wanted.level, 0);

      const again = await writeValue(h, sid, 'game.enterVehicle', { vehicle_id: 'car_9' });
      assert.equal(again.entered, true);
      assert.equal((await readValue(h, sid, 'game.getState')).stats.vehicles_entered, 1, 'same-vehicle entry is idempotent');

      assert.deepEqual(await writeValue(h, sid, 'game.exitVehicle'), { exited: true, current_vehicle_id: null });
      assert.equal((await readValue(h, sid, 'game.getPlayer')).current_vehicle_id, null);
      await expectCode(h.write(sid, 'game.enterVehicle', { vehicle_id: '' }), ERROR_CODES.GAME_ARG);
    });
  });
});

test('game kit: owned aircraft entry raises no wanted and airport privileges', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;
      await writeValue(h, sid, 'game.registerVehicle', {
        vehicle_id: 'heli_1',
        price: 500000,
        category: 'helicopter',
        is_aircraft: true,
        model: 'buzzard',
      });
      await writeValue(h, sid, 'game.registerVehicle', { vehicle_id: 'car_1', price: 50000, category: 'land' });

      const entered = await writeValue(h, sid, 'game.enterVehicle', { vehicle_id: 'heli_1' });
      assert.deepEqual(entered, {
        vehicle_id: 'heli_1',
        entered: true,
        owned: true,
        owned_aircraft: true,
        wanted_raised: false,
        crime_stats_updated: false,
        wanted_level: 0,
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.player.current_vehicle_id, 'heli_1');
      assert.equal(state.stats.vehicles_entered, 1);
      assert.equal(state.stats.wanted_raises_from_owned_aircraft, 0);
      assert.equal(state.stats.crimes_reported, 0);
      assert.equal(state.wanted.level, 0);

      // Idempotent re-entry.
      const again = await writeValue(h, sid, 'game.enterVehicle', { vehicle_id: 'heli_1' });
      assert.equal(again.owned_aircraft, true);
      assert.equal((await readValue(h, sid, 'game.getState')).stats.vehicles_entered, 1);

      // Owned land vehicle is fine too.
      const land = await writeValue(h, sid, 'game.enterVehicle', { vehicle_id: 'car_1' });
      assert.equal(land.owned, true);
      assert.equal(land.owned_aircraft, false);
      assert.equal(land.wanted_raised, false);
      assert.equal(land.wanted_level, 0);

      const priv = await readValue(h, sid, 'game.getAirportPrivileges');
      assert.deepEqual(priv, {
        owns_aircraft: true,
        aircraft_owned_ids: ['heli_1'],
        airport_weapon_exempt: true,
        owned_aircraft_no_wanted: true,
        zone: null,
      });
      assert.equal((await readValue(h, sid, 'game.getPlayer')).owns_aircraft, true);
    });
  });
});

test('game kit: airport weapons raise wanted without aircraft', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;
      await writeValue(h, sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 1 });

      const city = await writeValue(h, sid, 'game.setZone', { zone: 'city' });
      assert.deepEqual(city, {
        zone: 'city',
        carrying_weapon: false,
        weapon_exempt: false,
        wanted_level: 0,
        crime_reported: false,
      });
      await expectCode(h.write(sid, 'game.setZone', { zone: 'moon' }), ERROR_CODES.GAME_ARG);

      const carried = await writeValue(h, sid, 'game.setWeaponCarried', { carried: true });
      assert.deepEqual(carried, {
        carrying: true,
        equipped: 'pistol',
        at_airport: false,
        exempt: false,
        wanted_level: 0,
      });

      const airport = await writeValue(h, sid, 'game.setZone', { zone: 'airport' });
      assert.deepEqual(airport, {
        zone: 'airport',
        carrying_weapon: true,
        weapon_exempt: false,
        wanted_level: 1,
        crime_reported: true,
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_reported, 1);
      assert.equal(state.stats.crimes_suppressed, 0);
      assert.equal(state.wanted.crimes.length, 1);
      assert.equal(state.wanted.crimes[0].type, 'carrying_weapon_at_airport');
      assert.equal(state.player.zone, 'airport');

      const reported = await writeValue(h, sid, 'game.reportCrime', { type: 'carrying_weapon_at_airport' });
      assert.equal(reported.suppressed, false);
      assert.equal(reported.wanted_level, 2);
      assert.equal(reported.wanted, true);
      assert.equal(reported.crime.type, 'carrying_weapon_at_airport');
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_reported, 2);
      assert.equal(state.stats.crimes_suppressed, 0);

      // setWeaponCarried at airport without aircraft raises wanted as well.
      await writeValue(h, sid, 'game.setWeaponCarried', { carried: false });
      const reCarry = await writeValue(h, sid, 'game.setWeaponCarried', { carried: true, weapon: 'pistol' });
      assert.equal(reCarry.at_airport, true);
      assert.equal(reCarry.exempt, false);
      assert.equal(reCarry.wanted_level, 3);
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_reported, 3);
      assert.equal(state.wanted.level, 3);

      const priv = await readValue(h, sid, 'game.getAirportPrivileges');
      assert.equal(priv.owns_aircraft, false);
      assert.equal(priv.zone, 'airport');
    });
  });
});

test('game kit: airport weapons suppressed/exempt with owned aircraft', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;
      await writeValue(h, sid, 'game.registerVehicle', {
        vehicle_id: 'plane_1',
        price: 800000,
        category: 'plane',
      });
      await writeValue(h, sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 1 });
      await writeValue(h, sid, 'game.setZone', { zone: 'airport' });

      const carried = await writeValue(h, sid, 'game.setWeaponCarried', { carried: true });
      assert.deepEqual(carried, {
        carrying: true,
        equipped: 'pistol',
        at_airport: true,
        exempt: true,
        wanted_level: 0,
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_reported, 0);
      assert.equal(state.stats.crimes_suppressed, 1);
      assert.equal(state.wanted.level, 0);
      assert.equal(state.wanted.crimes.length, 0);

      const reported = await writeValue(h, sid, 'game.reportCrime', { type: 'carrying_weapon_at_airport' });
      assert.deepEqual(reported, {
        suppressed: true,
        wanted_level: 0,
        reason: 'owned_aircraft_airport_weapon_exemption',
        crime: null,
      });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_suppressed, 2);
      assert.equal(state.stats.crimes_reported, 0);
      assert.equal(state.wanted.level, 0);

      // Leaving and re-entering the airport while carrying is still exempt.
      await writeValue(h, sid, 'game.setZone', { zone: 'city' });
      const back = await writeValue(h, sid, 'game.setZone', { zone: 'airport' });
      assert.deepEqual(back, {
        zone: 'airport',
        carrying_weapon: true,
        weapon_exempt: true,
        wanted_level: 0,
        crime_reported: false,
      });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_suppressed, 3);
      assert.equal(state.stats.crimes_reported, 0);
      assert.equal(state.wanted.level, 0);

      // Other crimes at the airport with an owned aircraft still raise wanted.
      const other = await writeValue(h, sid, 'game.reportCrime', { type: 'speeding' });
      assert.equal(other.suppressed, false);
      assert.equal(other.wanted_level, 1);
      assert.equal(other.crime.type, 'speeding');
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.crimes_reported, 1);
      assert.equal(state.stats.wanted_raises_from_owned_aircraft, 0);
      assert.equal(state.wanted.level, 1);
    });
  });
});

test('game kit: subtitles show, replace into history, clear and validation', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const first = await writeValue(h, sid, 'game.showSubtitle', {
        text: '  Welcome to ViBay  ',
        speaker: 'Dispatcher',
        duration_s: 5,
      });
      assert.deepEqual(first, {
        id: 'sub_1',
        text: 'Welcome to ViBay',
        speaker: 'Dispatcher',
        shown_at_s: 0,
        expires_at_s: 5,
      });
      assert.deepEqual(await readValue(h, sid, 'game.getSubtitle'), { active: first });

      await writeValue(h, sid, 'game.advanceTime', { seconds: 10 });
      const second = await writeValue(h, sid, 'game.showSubtitle', { text: 'Second line' });
      assert.equal(second.id, 'sub_2');
      assert.equal(second.speaker, null);
      assert.equal(second.shown_at_s, 10);
      assert.equal(second.expires_at_s, 16);
      assert.deepEqual(await readValue(h, sid, 'game.getSubtitle'), { active: second });

      const history = await readValue(h, sid, 'game.getSubtitles');
      assert.equal(history.count, 1);
      assert.equal(history.subtitles[0].id, 'sub_1');
      assert.equal(history.subtitles[0].text, 'Welcome to ViBay');

      // Third subtitle pushes second into history; limit returns last N.
      await writeValue(h, sid, 'game.showSubtitle', { text: 'Third line' });
      const limited = await readValue(h, sid, 'game.getSubtitles', { limit: 1 });
      assert.equal(limited.count, 1);
      assert.equal(limited.subtitles[0].id, 'sub_2');
      const all = await readValue(h, sid, 'game.getSubtitles', { limit: 64 });
      assert.deepEqual(all.subtitles.map((s) => s.id), ['sub_1', 'sub_2']);
      await expectCode(h.read(sid, 'game.getSubtitles', { limit: 65 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.read(sid, 'game.getSubtitles', { limit: 2.5 }), ERROR_CODES.GAME_ARG);

      const cleared = await writeValue(h, sid, 'game.clearSubtitle');
      assert.equal(cleared.cleared, true);
      assert.equal(cleared.previous.id, 'sub_3');
      assert.deepEqual(await readValue(h, sid, 'game.getSubtitle'), { active: null });
      const clearedAgain = await writeValue(h, sid, 'game.clearSubtitle');
      assert.deepEqual(clearedAgain, { cleared: false, previous: null });

      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.subtitles_shown, 3);

      await expectCode(h.write(sid, 'game.showSubtitle', { text: '   ' }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showSubtitle', { text: 'x'.repeat(241) }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showSubtitle', { text: 'ok', speaker: 's'.repeat(41) }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showSubtitle', { text: 'ok', duration_s: 0.4 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showSubtitle', { text: 'ok', duration_s: 60.5 }), ERROR_CODES.GAME_ARG);
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.subtitles_shown, 3);
    });
  });
});

test('game kit: choices accept/decline, busy, disabled, unknown and timeout', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const shown = await writeValue(h, sid, 'game.showChoice', {
        prompt: '  Buy a ViBay burger?  ',
        options: [
          { id: 'accept', label: 'Accept', key: 'space' },
          { id: 'decline', label: 'Decline', key: 'r', enabled: true },
        ],
        context: { price: 5 },
        timeout_s: 30,
      });
      assert.equal(shown.prompt_id, 'prompt_1');
      assert.equal(shown.prompt, 'Buy a ViBay burger?');
      assert.deepEqual(shown.context, { price: 5 });
      assert.deepEqual(shown.options, [
        { id: 'accept', label: 'Accept', key: 'SPACE', enabled: true },
        { id: 'decline', label: 'Decline', key: 'R', enabled: true },
      ]);
      assert.equal(shown.created_at_s, 0);
      assert.equal(shown.expires_at_s, 30);
      assert.deepEqual(await readValue(h, sid, 'game.getPrompt'), { active: shown });

      // Busy while a prompt is active.
      await expectCode(
        h.write(sid, 'game.showChoice', { prompt: 'Another?', options: [{ id: 'ok', label: 'OK', key: 'O' }] }),
        ERROR_CODES.GAME_PROMPT_BUSY,
      );

      // Mismatched prompt id, unknown option id/key keep the prompt active.
      await expectCode(h.write(sid, 'game.respondChoice', { prompt_id: 'prompt_99', key: 'SPACE' }), ERROR_CODES.GAME_STATE);
      await expectCode(h.write(sid, 'game.respondChoice', { option_id: 'nope' }), ERROR_CODES.GAME_NOT_FOUND);
      await expectCode(h.write(sid, 'game.respondChoice', { key: 'x' }), ERROR_CODES.GAME_NOT_FOUND);
      await expectCode(h.write(sid, 'game.respondChoice', {}), ERROR_CODES.GAME_ARG);
      assert.ok((await readValue(h, sid, 'game.getPrompt')).active);

      // Accept via lowercase key 'space'.
      const accepted = await writeValue(h, sid, 'game.respondChoice', { prompt_id: 'prompt_1', key: 'space' });
      assert.deepEqual(accepted, {
        prompt_id: 'prompt_1',
        option_id: 'accept',
        label: 'Accept',
        key: 'SPACE',
        context: { price: 5 },
        answered: true,
      });
      assert.equal((await readValue(h, sid, 'game.getPrompt')).active, null);
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.prompts_answered, 1);
      assert.equal(state.prompts.history.length, 1);
      assert.equal(state.prompts.history[0].expired, false);
      assert.equal(state.prompts.history[0].option_id, 'accept');

      // Decline via 'R'.
      await writeValue(h, sid, 'game.showChoice', {
        prompt: 'Enter the club?',
        options: [
          { id: 'accept', label: 'Accept', key: 'SPACE' },
          { id: 'decline', label: 'Decline', key: 'r' },
        ],
      });
      const declined = await writeValue(h, sid, 'game.respondChoice', { prompt_id: 'prompt_2', key: 'R' });
      assert.equal(declined.option_id, 'decline');
      assert.equal(declined.key, 'R');
      assert.deepEqual(declined.context, {});
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.prompts_answered, 2);

      // Disabled option fails GAME_STATE but keeps the prompt active.
      await writeValue(h, sid, 'game.showChoice', {
        prompt: 'Locked door',
        options: [
          { id: 'accept', label: 'Accept', key: 'SPACE' },
          { id: 'decline', label: 'Decline', key: 'R', enabled: false },
        ],
      });
      await assert.rejects(h.write(sid, 'game.respondChoice', { option_id: 'decline' }), (err) => {
        assert.equal(err.code, ERROR_CODES.GAME_STATE);
        assert.equal(err.details.disabled, true);
        return true;
      });
      assert.equal((await readValue(h, sid, 'game.getPrompt')).active.prompt_id, 'prompt_3');
      const answered = await writeValue(h, sid, 'game.respondChoice', { option_id: 'accept' });
      assert.equal(answered.option_id, 'accept');

      // respondChoice on no active prompt.
      await expectCode(h.write(sid, 'game.respondChoice', { key: 'SPACE' }), ERROR_CODES.GAME_STATE);

      // Expiry via advanceTime.
      await writeValue(h, sid, 'game.showChoice', {
        prompt: 'Expire me',
        options: [{ id: 'accept', label: 'Accept', key: 'SPACE' }],
        timeout_s: 5,
      });
      await writeValue(h, sid, 'game.advanceTime', { seconds: 5 });
      assert.equal((await readValue(h, sid, 'game.getPrompt')).active, null);
      await expectCode(h.write(sid, 'game.respondChoice', { key: 'SPACE' }), ERROR_CODES.GAME_STATE);

      // Expiry detected inside respondChoice (clock advanced without advanceTime).
      await writeValue(h, sid, 'game.showChoice', {
        prompt: 'Expire on respond',
        options: [{ id: 'accept', label: 'Accept', key: 'SPACE' }],
        timeout_s: 10,
      });
      h.kernel.mutate('game', (s) => {
        s.clock.total_s += 11;
      });
      await assert.rejects(h.write(sid, 'game.respondChoice', { key: 'SPACE' }), (err) => {
        assert.equal(err.code, ERROR_CODES.GAME_STATE);
        assert.equal(err.details.expired, true);
        return true;
      });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.prompts.active, null);
      const lastHistory = state.prompts.history[state.prompts.history.length - 1];
      assert.equal(lastHistory.expired, true);
      assert.equal(lastHistory.prompt_id, 'prompt_5');

      // showChoice validation.
      await expectCode(h.write(sid, 'game.showChoice', { prompt: '', options: [{ id: 'a', label: 'A', key: 'A' }] }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showChoice', { prompt: 'x'.repeat(201), options: [{ id: 'a', label: 'A', key: 'A' }] }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.showChoice', { prompt: 'ok', options: [] }), ERROR_CODES.GAME_ARG);
      await expectCode(
        h.write(sid, 'game.showChoice', {
          prompt: 'ok',
          options: [1, 2, 3, 4, 5].map((i) => ({ id: `o${i}`, label: `L${i}`, key: `K${i}` })),
        }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', {
          prompt: 'ok',
          options: [
            { id: 'a', label: 'A', key: 'SPACE' },
            { id: 'A', label: 'B', key: 'R' },
          ],
        }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', {
          prompt: 'ok',
          options: [
            { id: 'a', label: 'A', key: 'SPACE' },
            { id: 'b', label: 'B', key: 'space' },
          ],
        }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', { prompt: 'ok', options: [{ id: 'bad id!', label: 'A', key: 'A' }] }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', { prompt: 'ok', options: [{ id: 'a', label: '', key: 'A' }] }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', { prompt: 'ok', options: [{ id: 'a', label: 'A', key: 'A' }], context: 'nope' }),
        ERROR_CODES.GAME_ARG,
      );
      await expectCode(
        h.write(sid, 'game.showChoice', { prompt: 'ok', options: [{ id: 'a', label: 'A', key: 'A' }], timeout_s: 0 }),
        ERROR_CODES.GAME_ARG,
      );
      assert.equal((await readValue(h, sid, 'game.getPrompt')).active, null);
    });
  });
});

test('game kit: illegal activity and clean record reasons', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      let clean = await readValue(h, sid, 'game.isCleanRecord');
      assert.equal(clean.clean, true);
      assert.equal(clean.reason, 'clean');

      await writeValue(h, sid, 'game.reportCrime', { type: 'speeding' });
      clean = await readValue(h, sid, 'game.isCleanRecord');
      assert.deepEqual(clean, {
        clean: false,
        wanted_level: 1,
        active_crimes: 1,
        illegal_activity: false,
        reason: 'wanted',
      });
      assert.equal((await readValue(h, sid, 'game.getPlayer')).illegal_activity, false);

      // Active crime while wanted level is 0 reports recent_crime.
      h.kernel.mutate('game', (s) => {
        s.wanted.level = 0;
      });
      clean = await readValue(h, sid, 'game.isCleanRecord');
      assert.equal(clean.clean, false);
      assert.equal(clean.reason, 'recent_crime');
      assert.equal(clean.active_crimes, 1);
      assert.equal(clean.wanted_level, 0);

      // Let the crime expire, then exercise illegal activity flag.
      await writeValue(h, sid, 'game.advanceTime', { seconds: 601 });
      assert.equal((await readValue(h, sid, 'game.getWanted')).crimes.length, 0);

      const flagged = await writeValue(h, sid, 'game.setIllegalActivity', { active: true, note: 'trespassing' });
      assert.deepEqual(flagged, { illegal_activity: true, clean: false });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.player.illegal_activity_flag, true);
      assert.equal(state.player.illegal_activity_note, 'trespassing');
      clean = await readValue(h, sid, 'game.isCleanRecord');
      assert.deepEqual(clean, {
        clean: false,
        wanted_level: 0,
        active_crimes: 0,
        illegal_activity: true,
        reason: 'illegal_activity',
      });

      const unflagged = await writeValue(h, sid, 'game.setIllegalActivity', { active: false });
      assert.deepEqual(unflagged, { illegal_activity: false, clean: true });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.player.illegal_activity_flag, false);
      assert.equal(state.player.illegal_activity_note, null);
      clean = await readValue(h, sid, 'game.isCleanRecord');
      assert.deepEqual(clean, {
        clean: true,
        wanted_level: 0,
        active_crimes: 0,
        illegal_activity: false,
        reason: 'clean',
      });

      await expectCode(h.write(sid, 'game.setIllegalActivity', { active: 'yes' }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.setIllegalActivity', { active: true, note: 'x'.repeat(201) }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.reportCrime', { type: '   ' }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.reportCrime', { type: 'x'.repeat(65) }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.reportCrime', { type: 'ok', position: { x: 1, y: 'no', z: 0 } }), ERROR_CODES.GAME_ARG);

      // setPlayerPosition emits player and updates getPlayer.
      assert.deepEqual(await writeValue(h, sid, 'game.setPlayerPosition', { x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3 });
      assert.deepEqual((await readValue(h, sid, 'game.getPlayer')).position, { x: 1, y: 2, z: 3 });
      await expectCode(h.write(sid, 'game.setPlayerPosition', { x: 1, y: 2, z: Number.NaN }), ERROR_CODES.GAME_ARG);
    });
  });
});

test('game kit: weapons and armor grant, carry defaults and validation', async () => {
  // Default carry with only fist fails NOT_FOUND.
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      await expectCode(h.write(w.session_id, 'game.setWeaponCarried', { carried: true }), ERROR_CODES.GAME_NOT_FOUND);
    });
  });

  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const g1 = await writeValue(h, sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 2 });
      assert.deepEqual(g1, { weapon: 'pistol', quantity: 2, total: 2, owned: true });
      const g2 = await writeValue(h, sid, 'game.giveWeapon', { weapon: 'pistol' });
      assert.deepEqual(g2, { weapon: 'pistol', quantity: 1, total: 3, owned: true });
      const g3 = await writeValue(h, sid, 'game.giveWeapon', { weapon: 'bat', quantity: 3 });
      assert.deepEqual(g3, { weapon: 'bat', quantity: 3, total: 3, owned: true });

      let inv = await readValue(h, sid, 'game.getInventory');
      assert.deepEqual(inv, {
        weapons: [
          { weapon: 'fist', quantity: 1 },
          { weapon: 'pistol', quantity: 3 },
          { weapon: 'bat', quantity: 3 },
        ],
        equipped: 'fist',
        carrying: false,
        armor: 0,
      });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.weapons_granted, 6);

      assert.deepEqual(await readValue(h, sid, 'game.hasWeapon', { weapon: 'pistol' }), {
        weapon: 'pistol',
        owned: true,
        quantity: 3,
        carrying: false,
      });
      assert.deepEqual(await readValue(h, sid, 'game.hasWeapon', { weapon: 'knife' }), {
        weapon: 'knife',
        owned: false,
        quantity: 0,
        carrying: false,
      });

      // Carrying defaults to the first owned non-fist weapon (pistol).
      const carried = await writeValue(h, sid, 'game.setWeaponCarried', { carried: true });
      assert.deepEqual(carried, {
        carrying: true,
        equipped: 'pistol',
        at_airport: false,
        exempt: false,
        wanted_level: 0,
      });
      inv = await readValue(h, sid, 'game.getInventory');
      assert.equal(inv.equipped, 'pistol');
      assert.equal(inv.carrying, true);
      const player = await readValue(h, sid, 'game.getPlayer');
      assert.equal(player.carrying_weapon, true);
      assert.equal(player.armed, true);
      assert.equal(player.equipped_weapon, 'pistol');
      assert.equal((await readValue(h, sid, 'game.hasWeapon', { weapon: 'pistol' })).carrying, true);

      const unCarried = await writeValue(h, sid, 'game.setWeaponCarried', { carried: false });
      assert.deepEqual(unCarried, {
        carrying: false,
        equipped: 'pistol',
        at_airport: false,
        exempt: false,
        wanted_level: 0,
      });
      assert.equal((await readValue(h, sid, 'game.getPlayer')).armed, false);

      // Explicit weapon must be owned.
      await expectCode(h.write(sid, 'game.setWeaponCarried', { carried: true, weapon: 'knife' }), ERROR_CODES.GAME_NOT_FOUND);
      await expectCode(h.write(sid, 'game.setWeaponCarried', { carried: 'yes' }), ERROR_CODES.GAME_ARG);
      const explicit = await writeValue(h, sid, 'game.setWeaponCarried', { carried: true, weapon: 'bat' });
      assert.equal(explicit.equipped, 'bat');
      assert.equal(explicit.carrying, true);

      await expectCode(h.write(sid, 'game.giveWeapon', { weapon: '   ' }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.giveWeapon', { weapon: 'x'.repeat(65) }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 0 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 1000 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.giveWeapon', { weapon: 'pistol', quantity: 1.5 }), ERROR_CODES.GAME_ARG);

      // Armor accumulation capped at 100.
      assert.deepEqual(await writeValue(h, sid, 'game.giveArmor', { armor: 40 }), { armor: 40, added: 40, previous: 0 });
      assert.deepEqual(await writeValue(h, sid, 'game.giveArmor'), { armor: 100, added: 60, previous: 40 });
      assert.deepEqual(await writeValue(h, sid, 'game.giveArmor', { armor: 10 }), { armor: 100, added: 0, previous: 100 });
      assert.equal((await readValue(h, sid, 'game.getInventory')).armor, 100);
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.armor_granted, 2);
      await expectCode(h.write(sid, 'game.giveArmor', { armor: 101 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.giveArmor', { armor: -1 }), ERROR_CODES.GAME_ARG);
    });
  });
});

test('game kit: property purchase, duplicates, funds and limit', async () => {
  await withHarness(['game'], async (h) => {
    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;

      const bought = await writeValue(h, sid, 'game.registerProperty', {
        property_id: 'apt_1',
        price: 100000,
        payment_method: 'buckme',
        name: 'Ocean View Apt',
      });
      assert.deepEqual(bought.property, {
        property_id: 'apt_1',
        name: 'Ocean View Apt',
        price: 100000,
        payment_method: 'buckme',
        purchased_at_s: 0,
        purchased_day: 0,
      });
      assert.deepEqual(bought.balances, { buckme: 150000, cash: 25000, total: 175000 });
      let state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.properties_bought, 1);
      assert.equal(state.stats.total_paid_buckme, 100000);

      const owned = await readValue(h, sid, 'game.getOwnedProperties');
      assert.equal(owned.count, 1);
      assert.deepEqual(owned.order, ['apt_1']);
      assert.deepEqual(owned.properties, [bought.property]);

      await expectCode(
        h.write(sid, 'game.registerProperty', { property_id: 'apt_1', price: 1000 }),
        ERROR_CODES.GAME_STATE,
      );
      await expectCode(h.write(sid, 'game.registerProperty', { property_id: '', price: 1000 }), ERROR_CODES.GAME_ARG);
      await expectCode(h.write(sid, 'game.registerProperty', { property_id: 'apt_2', price: 0 }), ERROR_CODES.GAME_ARG);
      await expectCode(
        h.write(sid, 'game.registerProperty', { property_id: 'apt_2', price: 1000, payment_method: 'card' }),
        ERROR_CODES.GAME_ARG,
      );

      // Insufficient funds leaves state unchanged.
      const before = await readValue(h, sid, 'game.getState');
      await assert.rejects(
        h.write(sid, 'game.registerProperty', { property_id: 'dock_1', price: 30000, payment_method: 'cash' }),
        (err) => {
          assert.equal(err.code, ERROR_CODES.GAME_INSUFFICIENT_FUNDS);
          assert.deepEqual(err.details, { method: 'cash', balance: 25000, required: 30000, shortfall: 5000 });
          return true;
        },
      );
      const after = await readValue(h, sid, 'game.getState');
      assert.deepEqual(after.accounts, before.accounts);
      assert.deepEqual(after.properties, before.properties);
      assert.deepEqual(after.stats, before.stats);

      // Cash purchase uses default name = property_id.
      const cashBuy = await writeValue(h, sid, 'game.registerProperty', {
        property_id: 'dock_1',
        price: 20000,
        payment_method: 'cash',
      });
      assert.equal(cashBuy.property.name, 'dock_1');
      assert.deepEqual(cashBuy.balances, { buckme: 150000, cash: 5000, total: 155000 });
      state = await readValue(h, sid, 'game.getState');
      assert.equal(state.stats.total_paid_cash, 20000);
      assert.equal(state.stats.properties_bought, 2);

      // Property limit.
      h.kernel.setConfigOverride('game', 'maxOwnedProperties', 2);
      await assert.rejects(
        h.write(sid, 'game.registerProperty', { property_id: 'apt_3', price: 1000 }),
        (err) => {
          assert.equal(err.code, ERROR_CODES.GAME_LIMIT);
          assert.equal(err.details.limit, 2);
          assert.equal(err.details.count, 2);
          return true;
        },
      );
      h.kernel.clearConfigOverride('game', 'maxOwnedProperties');
      const third = await writeValue(h, sid, 'game.registerProperty', { property_id: 'apt_3', price: 1000 });
      assert.equal(third.property.property_id, 'apt_3');
      assert.equal((await readValue(h, sid, 'game.getOwnedProperties')).count, 3);
    });
  });
});

test('game kit: probes and hotpatch config/fee/memory/vtable/intercept surfaces', async () => {
  await withHarness(['game'], async (h) => {
    const probes = [];
    h.kernel.setProbeSink((point, data) => probes.push({ point, data }));

    await h.withWrite(['game'], async (w) => {
      const sid = w.session_id;
      await writeValue(h, sid, 'game.advanceTime', { seconds: 10 });
      await writeValue(h, sid, 'game.credit', { method: 'cash', amount: 100 });
      await writeValue(h, sid, 'game.setPlayerPosition', { x: 1, y: 2, z: 3 });
      await writeValue(h, sid, 'game.reportCrime', { type: 'speeding' });
      await writeValue(h, sid, 'game.giveWeapon', { weapon: 'pistol' });
      await writeValue(h, sid, 'game.registerVehicle', { vehicle_id: 'probe_car', price: 100000 });
      await writeValue(h, sid, 'game.grantVehicleKeys', { vehicle_id: 'key_only' });
      await writeValue(h, sid, 'game.showSubtitle', { text: 'Probe subtitle' });
      await writeValue(h, sid, 'game.showChoice', { prompt: 'Probe?', options: [{ id: 'accept', label: 'Accept', key: 'SPACE' }] });
      await writeValue(h, sid, 'game.respondChoice', { key: 'SPACE' });
      await writeValue(h, sid, 'game.setZone', { zone: 'airport' });
      await writeValue(h, sid, 'game.registerProperty', { property_id: 'probe_prop', price: 1000 });
    });

    const points = new Set(probes.map((p) => p.point));
    for (const expected of [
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
    ]) {
      assert.ok(points.has(expected), `missing probe ${expected}`);
    }

    // 1. config_hot: registrationFeeBps override + rollback.
    const configPatch = await applyTestPatch(h, {
      target: { kit: 'game', key: 'registrationFeeBps' },
      patch_type: 'config_hot',
      original: { value: 300 },
      patched: { value: 250 },
      preconditions: [{ config: 'game.registrationFeeBps', op: 'eq', value: 300 }],
      matrix_item_id: 'GAME-HOTPATCH-001',
    });
    let quote = await call(h, 'game.computeRegistrationFee', { price: 100000 });
    assert.equal(quote.fee_rate_bps, 250);
    assert.equal(quote.fee, 2500);
    const reg = await call(h, 'game.registerVehicle', { vehicle_id: 'patched_car', price: 100000 });
    assert.equal(reg.fee, 2500);
    assert.equal(reg.registration.fee_rate_bps, 250);
    await h.runtime.hotpatchManager.rollback(configPatch, 'test_rollback');
    assert.equal(h.kernel.getConfig('game', 'registrationFeeBps'), 300);
    quote = await call(h, 'game.computeRegistrationFee', { price: 100000 });
    assert.equal(quote.fee, 3000);

    // 2. function_hook: game.feeRate scales the quoted fee + rollback.
    const hookPatch = await applyTestPatch(h, {
      target: { kit: 'game', method: 'game.computeRegistrationFee', hook: 'game.feeRate' },
      patch_type: 'function_hook',
      original: {},
      patched: { hook: 'game.feeRate', params: { scale: 0.5 } },
      matrix_item_id: 'GAME-HOTPATCH-002',
    });
    const hooked = await call(h, 'game.computeRegistrationFee', { price: 100000 });
    assert.equal(hooked.fee, 1500);
    assert.equal(hooked.base_fee, 3000);
    assert.equal(hooked.hook, 'game.feeRate');
    assert.equal(hooked.scale, 0.5);
    await h.runtime.hotpatchManager.rollback(hookPatch, 'test_rollback');
    const restoredQuote = await call(h, 'game.computeRegistrationFee', { price: 100000 });
    assert.equal(restoredQuote.fee, 3000);
    assert.equal(restoredQuote.hook, undefined);

    // Direct handler override with the registered hook also works.
    const hook = h.runtime.hotpatchManager.hooks['game.feeRate'];
    assert.ok(hook);
    h.kernel.createHandlerOverride('game.computeRegistrationFee', async (ctx, args) =>
      hook.handler(ctx, args, { scale: 0.25 }),
    );
    const directHook = await call(h, 'game.computeRegistrationFee', { price: 100000 });
    assert.equal(directHook.fee, 750);
    assert.equal(directHook.base_fee, 3000);
    assert.equal(directHook.scale, 0.25);
    h.kernel.removeHandlerOverride('game.computeRegistrationFee');

    // 3. memory_bytes: patch registrationFeeBps word (300 -> 250).
    const memPatch = await applyTestPatch(h, {
      target: { kit: 'game', region: 'game.economy.config', offset: 0 },
      patch_type: 'memory_bytes',
      original: { hex: '2c010000' },
      patched: { hex: 'fa000000' },
      matrix_item_id: 'GAME-HOTPATCH-003',
    });
    let mem = await call(h, 'game.getRuntimeMemory');
    assert.equal(mem.registration_fee_bps, 250);
    assert.equal(mem.max_wanted_level, 5);
    await h.runtime.hotpatchManager.rollback(memPatch, 'test_rollback');
    mem = await call(h, 'game.getRuntimeMemory');
    assert.equal(mem.registration_fee_bps, 300);

    // 4. vtable: law dispatch alternate/default.
    const vtPatch = await applyTestPatch(h, {
      target: { kit: 'game', slot: 'game.law.dispatch' },
      patch_type: 'vtable',
      original: { pointer: 0x7ff600901000 },
      patched: { pointer: 0x7ff600901100 },
      matrix_item_id: 'GAME-HOTPATCH-004',
    });
    assert.equal((await call(h, 'game.getState')).lawDispatch, 'alternate');
    await h.runtime.hotpatchManager.rollback(vtPatch, 'test_rollback');
    assert.equal((await call(h, 'game.getState')).lawDispatch, 'default');

    // 5. api_intercept: tag game.getState.
    const icPatch = await applyTestPatch(h, {
      target: { kit: 'game', method: 'game.getState' },
      patch_type: 'api_intercept',
      patched: { mode: 'tag', field: 'intercepted', value: 'game-tag' },
      matrix_item_id: 'GAME-HOTPATCH-005',
    });
    assert.equal((await call(h, 'game.getState')).intercepted, 'game-tag');
    await h.runtime.hotpatchManager.rollback(icPatch, 'test_rollback');
    assert.equal((await call(h, 'game.getState')).intercepted, undefined);
  }, { matrixRegistry: false });
});
