import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHarness } from '../helpers/harness.js';
import { ModLoader } from '../../core/loader/loader.js';
import { packDirectory } from '../../core/loader/package.js';
import { REPO_ROOT } from '../../core/usage-matrix/registry.js';

const KITS = ['phone', 'vehicle', 'npc', 'map', 'game'];
const AI_ID = 'mod:com.vicekit.vibay';

async function withVibay(fn) {
  const h = await createHarness({ kits: KITS });
  let w = null;
  const loader = new ModLoader({ runtime: h.runtime });
  try {
    w = await h.openWrite(KITS, { ai_id: AI_ID, permissions: h.grantAll(), ttl_ms: 120000, window_ttl_ms: 120000 });
    const packed = packDirectory(path.join(REPO_ROOT, 'mods', 'vibay'));
    const loaded = await loader.loadPackage(packed.buffer, { task_id: w.task_id, ai_id: AI_ID });
    assert.equal(loaded.ok, true);
    const call = async (name, args = {}) => {
      const r = await loader.callMod(loaded.mod_id, name, [args]);
      assert.equal(r.ok, true, `${name} failed: ${JSON.stringify(r.error)} logs=${JSON.stringify(r.logs)}`);
      return r.value;
    };
    const host = async (method, args = {}) => (await h.write(w.session_id, method, args)).value;
    const hostRead = async (method, args = {}) => (await h.read(w.session_id, method, args)).value;
    await fn({ h, call, host, hostRead, loaded });
  } finally {
    await loader.unloadAll().catch(() => {});
    if (w) await w.abort('test_cleanup').catch(() => {});
    await h.cleanup();
  }
}

async function chooseCollect(call, order) {
  const pos = { x: order.pickup.x, y: order.pickup.y, z: order.pickup.z };
  const pressed = await call('vibay_press_e', { key: 'E', position: pos });
  assert.equal(pressed.opened, true, `E menu did not open: ${JSON.stringify(pressed)}`);
  assert.equal(pressed.interaction.order_id, order.order_id);
  const result = await call('vibay_confirm', { position: pos });
  return { pressed, result };
}

test('viBay mod: manifest, pack, on_load and compact catalog (12 merchants / 331 products)', async () => {
  await withVibay(async ({ call, loaded }) => {
    assert.equal(loaded.manifest.id, 'com.vicekit.vibay');
    assert.equal(loaded.manifest.version, '0.2.0');
    assert.deepEqual(loaded.manifest.kits, ['phone', 'map', 'npc', 'game', 'vehicle']);
    const load = await call('on_load');
    assert.equal(load.mod, 'vibay');
    assert.equal(load.merchants, 12);
    assert.equal(load.products, 331);
    const catalog = await call('vibay_catalog', { limit: 5 });
    assert.equal(catalog.merchants.length, 12);
    assert.equal(catalog.products_total, 331);
    assert.equal(catalog.count, 5);
    const weapons = await call('vibay_catalog', { kind: 'weapon', limit: 50 });
    assert.equal(weapons.filtered_total, 78);
    const properties = await call('vibay_catalog', { kind: 'property', limit: 50 });
    assert.equal(properties.filtered_total, 39);
    const aircraft = await call('vibay_catalog', { merchant: 'elitas_travel', limit: 50 });
    assert.equal(aircraft.filtered_total, 17);
    assert.ok(aircraft.products.every((p) => p.is_aircraft === true));
  });
});

test('viBay mod: BuckMe vehicle purchase -> registration/keys -> MapKit destination -> E menu -> NPC handover -> completed', async () => {
  await withVibay(async ({ call, hostRead }) => {
    const before = await hostRead('game.getBalances');
    const res = await call('vibay_purchase', { product_id: 'buffalo', payment_method: 'buckme', appearance_chance: 1.0, seed: 2 });
    assert.equal(res.ok, true, JSON.stringify(res));
    const o = res.order;
    assert.equal(o.status, 'awaiting_pickup');
    assert.equal(o.delivery_mode, 'ground_pickup');
    assert.equal(o.within_one_mile, true);
    assert.ok(o.pickup.distance_m > 0 && o.pickup.distance_m <= 1609);
    assert.equal(o.keys_granted, true);
    assert.equal(o.registration.owner, 'player');
    assert.equal(o.registration.fee_rate_bps, 300);
    assert.equal(o.fee, Math.round(42000 * 0.03));
    assert.equal(res.balances.buckme, before.buckme - 42000 - 1260);
    assert.equal(o.listing_condition.looks_good, true);
    assert.ok(o.listing_condition.health_percent >= 90);
    assert.equal(o.actual_condition, undefined, 'actual condition must stay hidden until pickup');
    assert.equal(o.cash_due, 0);

    const veh = await hostRead('vehicle.getVehicle', { vehicleId: o.vehicle_id });
    assert.equal(veh.model, 'buffalo');
    assert.equal(veh.locked, true);
    assert.equal(veh.damage.condition_rolled, false);
    const keys = await hostRead('game.hasVehicleKeys', { vehicle_id: o.vehicle_id });
    assert.equal(keys.has_keys, true);
    const blip = await hostRead('map.getBlip', { blip_id: o.pickup.blip_id });
    assert.equal(blip.order_id, o.order_id);
    assert.deepEqual(blip.menu_entries.map((e) => e.id), ['collect', 'route', 'details']);
    const dest = await hostRead('map.getDestination');
    assert.equal(dest.active, true);
    assert.equal(dest.destination.blip_id, o.pickup.blip_id);

    await call('vibay_press_e', { key: 'E', position: { x: 0, y: 0, z: 0 } }).then((r) => {
      assert.equal(r.opened, false);
      assert.equal(r.reason, 'nothing_nearby');
    });

    const { pressed, result } = await chooseCollect(call, o);
    assert.equal(pressed.interaction.title, "'07 Bravado Buffalo pickup");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'completed');
    assert.equal(result.appeared, true);
    assert.equal(result.npc_present, true);
    assert.equal(result.keys, true);
    assert.equal(result.condition.bait, false);
    assert.ok(result.condition.health_percent >= 90);
    assert.deepEqual(result.condition.cosmetic_damage, []);
    assert.equal(result.order.actual_condition.health_percent, result.condition.health_percent);

    const afterVeh = await hostRead('vehicle.getVehicle', { vehicleId: o.vehicle_id });
    assert.equal(afterVeh.locked, false);
    assert.equal(afterVeh.damage.health_percent, result.condition.health_percent);
    assert.equal(afterVeh.damage.condition_rolled, true);
    const destination = await hostRead('map.getDestination');
    assert.equal(destination.active, false);
    const blipAfter = await hostRead('map.listBlips');
    assert.equal(blipAfter.count, 0);
    const handovers = await hostRead('npc.listHandovers', { game_time_s: 10 });
    assert.equal(handovers.handovers[0].status, 'completed');
    const state = await hostRead('game.getState');
    assert.equal(state.stats.registrations, 1);
    assert.equal(state.stats.fees_collected, 1260);
    assert.equal(state.stats.total_paid_buckme, 42000 + 1260);
  });
});

test('viBay mod: Cash vehicle purchase pays fee now, price at handover; unattended handover has no NPC', async () => {
  await withVibay(async ({ call, hostRead }) => {
    const before = await hostRead('game.getBalances');
    const res = await call('vibay_purchase', { product_id: 'futo', payment_method: 'cash', appearance_chance: 0.0, seed: 3 });
    assert.equal(res.ok, true, JSON.stringify(res));
    const o = res.order;
    assert.equal(o.payment_method, 'cash');
    assert.equal(o.cash_due, 18000);
    assert.equal(o.fee, 540);
    assert.equal(res.balances.buckme, before.buckme, 'BuckMe untouched for cash order');
    assert.equal(res.balances.cash, before.cash - 540, 'registration fee paid in Cash at purchase');
    assert.equal(o.keys_granted, true, 'keys granted at purchase even for cash');

    const { result } = await chooseCollect(call, o);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.appeared, false, 'appearance_chance 0 gives unattended handover');
    assert.equal(result.npc_present, false);
    assert.equal(result.status, 'completed');
    assert.equal(result.payment.paid_now, 18000);
    assert.equal(result.payment.method, 'cash');
    const after = await hostRead('game.getBalances');
    assert.equal(after.cash, before.cash - 540 - 18000);
    assert.equal(after.buckme, before.buckme);
    const sim = await hostRead('game.getState');
    assert.equal(sim.stats.total_paid_cash, 540 + 18000);
    const list = await hostRead('npc.listNpcs');
    assert.equal(list.count, 0, 'unattended handover leaves no NPC behind');
  });
});

test('viBay mod: 1% bait roll hides actual 80% damage on listing and reveals it only at delivery', async () => {
  await withVibay(async ({ h, call, hostRead }) => {
    let baitSeed = null;
    for (let seed = 1; seed < 5000; seed++) {
      const c = await h.kernel.call('vehicle.rollDeliveryCondition', { seed, bait_chance: 0.01 });
      if (c.bait) { baitSeed = seed; break; }
    }
    assert.ok(baitSeed !== null, 'expected a bait seed within 5000 tries');
    const res = await call('vibay_purchase', { product_id: 'buffalo', payment_method: 'buckme', appearance_chance: 1.0, seed: baitSeed });
    assert.equal(res.ok, true, JSON.stringify(res));
    const o = res.order;
    assert.equal(o.listing_condition.health_percent, 96);
    assert.equal(o.listing_condition.looks_good, true);
    assert.equal(o.actual_condition, undefined);
    const hidden = await call('vibay_get_order', { order_id: o.order_id, reveal: true });
    assert.equal(hidden.order.hidden_condition.bait, true);
    assert.equal(hidden.order.hidden_condition.damage_percent, 80);
    assert.equal(hidden.order.hidden_condition.health_percent, 20);
    assert.ok(hidden.order.hidden_condition.cosmetic_damage.length >= 5);

    const { result } = await chooseCollect(call, o);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.condition.bait, true);
    assert.equal(result.condition.health_percent, 20);
    assert.equal(result.condition.damage_percent, 80);
    assert.equal(result.condition.listed_health_percent, 96);
    assert.equal(result.condition.exterior_condition, 'wrecked');
    assert.ok(result.condition.cosmetic_damage.length >= 5);
    const veh = await hostRead('vehicle.getVehicle', { vehicleId: o.vehicle_id });
    assert.equal(veh.health, 200);
    assert.equal(veh.damage.bait, true);
    assert.equal(veh.locked, false);
  });
});

test('viBay mod: unpaid order with NPC disappears after one game day and prepaid BuckMe is refunded', async () => {
  await withVibay(async ({ call, hostRead }) => {
    const before = await hostRead('game.getBalances');
    const res = await call('vibay_purchase', { product_id: 'buffalo', payment_method: 'buckme', appearance_chance: 1.0, seed: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.order.expires_at_s, 86400);
    // No pickup within one in-game day: NPC handover disappears and prepaid money is refunded.
    const expired = await call('vibay_expire', { game_time_s: 86400 });
    assert.equal(expired.ok, true);
    assert.equal(expired.count, 1);
    assert.equal(expired.orders.length, 1);
    const view = await call('vibay_get_order', { order_id: res.order.order_id });
    assert.equal(view.order.status, 'expired');
    const after = await hostRead('game.getBalances');
    assert.equal(after.buckme, before.buckme - res.order.fee, 'prepaid price refunded after expiry; registration fee is retained');
    const dest = await hostRead('map.getDestination');
    assert.equal(dest.active, false);
    const npcs = await hostRead('npc.listNpcs');
    assert.equal(npcs.count, 0, 'handover NPC removed after expiry');
  });
});

test('viBay mod: weapon delivery at military base - clean record, exact subtitle, Accept(SPACE) grants weapon', async () => {
  await withVibay(async ({ call, hostRead }) => {
    const res = await call('vibay_purchase', { product_id: 'duke_1922', payment_method: 'buckme' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const o = res.order;
    assert.equal(o.delivery_mode, 'military_base');
    assert.equal(o.pickup.point_id, 'military_fort');
    assert.equal(o.pickup.within_one_mile, true);
    assert.equal(o.within_one_mile, true);

    const { result } = await chooseCollect(call, o);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.appeared, true);
    assert.equal(result.status, 'awaiting_choice');
    assert.equal(result.dialogue.line, 'Bro, please keep your mouth shut. I nearly lost my life getting this piece of shit out of here. Will you?');
    assert.deepEqual(result.dialogue.options.map((x) => [x.id, x.key, x.label]), [['accept', 'SPACE', 'Accept'], ['decline', 'R', 'Decline']]);
    assert.equal(result.subtitle.text, 'Bro, please keep your mouth shut. I nearly lost my life getting this piece of shit out of here. Will you?');
    assert.equal(result.prompt.prompt_id, 'prompt_1');
    assert.equal(result.prompt.options[0].key, 'SPACE');
    assert.equal(result.prompt.options[1].key, 'R');
    // Clean player at a military base raises no wanted level.
    const wanted = await hostRead('game.getWanted');
    assert.equal(wanted.level, 0);

    const ans = await call('vibay_respond', { key: 'SPACE' });
    assert.equal(ans.ok, true, JSON.stringify(ans));
    assert.equal(ans.choice, 'accept');
    assert.equal(ans.status, 'completed');
    assert.equal(ans.subtitle.text, 'Pleasure doing business. Now get lost before we both catch a case.');
    const inv = await hostRead('game.getInventory');
    assert.ok(inv.weapons.some((w) => w.weapon === 'duke_1922'));
    assert.equal(inv.carrying, true);
    assert.equal((await hostRead('map.listBlips')).count, 0);
    const hn = await hostRead('npc.getHandover', { handover_id: o.pickup.handover_id });
    assert.equal(hn.status, 'completed');
  });
});

test('viBay mod: weapon decline (R) refunds BuckMe and grants nothing; illegal activity blocks NPC until clean', async () => {
  await withVibay(async ({ call, host, hostRead }) => {
    const before = await hostRead('game.getBalances');
    const res = await call('vibay_purchase', { product_id: 'duke_1922', payment_method: 'buckme' });
    assert.equal(res.ok, true);
    const o = res.order;
    await host('game.setIllegalActivity', { active: true, note: 'aiming at base guard' });
    const pos = { x: o.pickup.x, y: o.pickup.y, z: o.pickup.z };
    await call('vibay_press_e', { key: 'E', position: pos });
    const blocked = await call('vibay_confirm', { position: pos });
    assert.equal(blocked.ok, true, JSON.stringify(blocked));
    assert.equal(blocked.appeared, false);
    assert.equal(blocked.reason, 'illegal_activity');
    assert.equal(blocked.status, 'scheduled');
    assert.equal(blocked.subtitle, 'You brought heat to my drop zone? Get lost and come back clean.');
    assert.equal((await hostRead('npc.listNpcs')).count, 0);
    assert.equal((await hostRead('game.getPrompt')).active, null);
    await host('game.setIllegalActivity', { active: false });
    // Re-open the E menu and try again clean.
    await call('vibay_press_e', { key: 'E', position: pos });
    const clean = await call('vibay_confirm', { position: pos });
    assert.equal(clean.status, 'awaiting_choice');
    const declined = await call('vibay_respond', { key: 'R' });
    assert.equal(declined.ok, true, JSON.stringify(declined));
    assert.equal(declined.choice, 'decline');
    assert.equal(declined.status, 'declined');
    assert.equal(declined.refund, 1800);
    assert.equal(declined.subtitle.text, "Your loss. I ain't sticking around.");
    const after = await hostRead('game.getBalances');
    assert.equal(after.buckme, before.buckme, 'price refunded on decline');
    const inv = await hostRead('game.getInventory');
    assert.equal(inv.weapons.some((w) => w.weapon === 'duke_1922'), false);
    assert.equal((await hostRead('game.getPrompt')).active, null);
  });
});

test('viBay mod: aircraft delivers at airport and enables weapon-carry exemption plus no-wanted owned-aircraft flight', async () => {
  await withVibay(async ({ call, host, hostRead }) => {
    await host('game.credit', { method: 'buckme', amount: 300000, reason: 'test_topup' });
    const res = await call('vibay_purchase', { product_id: 'dodo', payment_method: 'buckme', appearance_chance: 1.0, seed: 9 });
    assert.equal(res.ok, true, JSON.stringify(res));
    const o = res.order;
    assert.equal(o.delivery_mode, 'airport');
    assert.equal(o.pickup.point_id, 'airport_vas');
    assert.equal(o.pickup.label, 'Vice City International Airport');
    assert.equal(o.within_one_mile, true, 'airport delivery is exempt from the ground-pickup 1 mile rule');
    assert.equal(o.registration.is_aircraft, true);
    assert.equal(o.fee, Math.round(480000 * 0.03));

    const { result } = await chooseCollect(call, o);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, 'completed');
    assert.equal(result.appeared, true);
    const veh = await hostRead('vehicle.getVehicle', { vehicleId: o.vehicle_id });
    assert.equal(veh.model, 'dodo');
    assert.equal(veh.locked, false);

    // Player is at the airport after handover because viBay set GameKit zone to airport.
    const priv = await hostRead('game.getAirportPrivileges');
    assert.equal(priv.owns_aircraft, true);
    assert.equal(priv.zone, 'airport');
    await host('game.giveWeapon', { weapon: 'duke_1922' });
    await host('game.setWeaponCarried', { carried: true, weapon: 'duke_1922' });
    const airportState = await hostRead('game.getState');
    assert.equal(airportState.wanted.level, 0, 'carrying weapon at airport is exempt with owned aircraft');
    assert.equal(airportState.player.illegal_activity_flag, false);
    const report = await host('game.reportCrime', { type: 'carrying_weapon_at_airport' });
    assert.equal(report.suppressed, true);
    assert.equal(report.wanted_level, 0);
    const entered = await host('game.enterVehicle', { vehicle_id: o.vehicle_id });
    assert.equal(entered.owned_aircraft, true);
    assert.equal(entered.wanted_raised, false);
    assert.equal(entered.crime_stats_updated, false);
    const state = await hostRead('game.getState');
    assert.equal(state.stats.wanted_raises_from_owned_aircraft, 0);
    assert.equal(state.stats.crimes_reported, 0);
  });
});

test('viBay mod: property purchase is instant ownership with no MapKit blip', async () => {
  await withVibay(async ({ call, host, hostRead }) => {
    await host('game.credit', { method: 'buckme', amount: 100000, reason: 'test_topup' });
    const before = await hostRead('game.getBalances');
    const res = await call('vibay_purchase', { product_id: 'bayside_apartment', payment_method: 'buckme' });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.order.status, 'completed');
    assert.equal(res.order.delivery_mode, 'instant');
    assert.equal(res.order.pickup.label, 'Owned property (no pickup)');
    const after = await hostRead('game.getBalances');
    assert.equal(after.buckme, before.buckme - 285000);
    const props = await hostRead('game.getOwnedProperties');
    assert.equal(props.count, 1);
    assert.equal(props.order[0], 'bayside_apartment');
    assert.equal((await hostRead('map.listBlips')).count, 0);
  });
});
