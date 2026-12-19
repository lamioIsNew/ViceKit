import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../../tests/helpers/harness.js';
import { meta } from '../../kits/character/index.js';

const ARG = 'VK_E_CHARACTER_ARG';
const NOT_FOUND = 'VK_E_CHARACTER_NOT_FOUND';
const STATE_ERR = 'VK_E_CHARACTER_STATE';

async function withKit(fn) {
  const h = await createHarness({ kits: ['character'] });
  try {
    return await fn(h);
  } finally {
    await h.cleanup();
  }
}

async function withWrite(h, fn) {
  const ctx = await h.openWrite(['character']);
  try {
    const out = await fn(ctx);
    await ctx.finish();
    return out;
  } catch (err) {
    await ctx.abort('test_error').catch(() => {});
    throw err;
  }
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('CharacterKit meta and initial state (reads never mutate)', async () => {
  assert.equal(meta.name, 'character');
  assert.equal(meta.version, '0.1.0');
  assert.deepEqual(meta.permissions, { read: 'character.read', write: 'character.write' });
  assert.deepEqual(meta.errorCodes, [ARG, NOT_FOUND, STATE_ERR, 'VK_E_CHARACTER_UNSUPPORTED']);
  assert.equal(meta.probePoints.length, 7);
  assert.equal(meta.hotpatchCandidates.length, 5);
  assert.match(meta.description, /CharacterKit/);

  await withKit(async (h) => {
    const s = h.session({ permissions: ['character.read'] });
    const state = await h.read(s.session_id, 'character.getState');
    assert.equal(state.value.protagonist.model, 'default');
    assert.equal(state.value.protagonist.health, 100);
    assert.equal(state.value.protagonist.maxHealth, 100);
    assert.equal(state.value.protagonist.armor, 0);
    assert.equal(state.value.protagonist.stamina, 100);
    assert.equal(state.value.protagonist.state, 'onFoot');
    assert.deepEqual(state.value.protagonist.position, { x: 0, y: 0, z: 0 });
    assert.deepEqual(state.value.protagonist.rotation, { yaw: 0, pitch: 0, roll: 0 });
    assert.deepEqual(state.value.protagonist.animation, { name: 'idle', speed: 1, loop: true, playing: false });
    assert.deepEqual(state.value.protagonist.equipment, { weapon: 'fist', outfit: 'casual', accessories: [] });
    assert.deepEqual(state.value.protagonist.inventory, { weapons: ['fist'], items: [] });
    assert.deepEqual(state.value.protagonist.stats, { strength: 1, driving: 1, shooting: 1, stamina: 1 });
    assert.deepEqual(state.value.protagonist.statsCounters, { animationsPlayed: 0, damageTaken: 0 });
    assert.equal(state.value.protagonist.invincible, false);
    assert.equal(state.value.protagonist.wantedLevel, 0);
    assert.equal(state.value.protagonist.inVehicleId, null);
    assert.equal(state.value.protagonist.lastDamage, null);
    assert.equal(state.value.protagonist.ragdollRemainingMs, 0);
    assert.equal(state.value.animationDispatch, 'default');
    assert.ok(!Number.isNaN(Date.parse(state.value.protagonist.updatedAt)));

    const versionBefore = state.resource_version;
    const inv = await h.read(s.session_id, 'character.getInventory');
    assert.deepEqual(inv.value.weapons, ['fist']);
    assert.equal(inv.value.equippedWeapon, 'fist');
    const app = await h.read(s.session_id, 'character.getAppearance');
    assert.deepEqual(app.value, { hair: 'short', skin: 0, outfit: 'casual' });
    const mem = await h.read(s.session_id, 'character.getRuntimeMemory');
    assert.deepEqual(mem.value, {
      maxHealth: 100,
      maxArmor: 100,
      damageScaleBp: 100,
      maxWantedLevel: 5,
      hex: '64000000640000006400000005000000',
    });
    assert.equal(h.kernel.getVersion('character'), versionBefore, 'reads must not bump resource version');
    assert.equal(h.kernel.getMemoryInfo('character.stats.config').baseAddress, 0x7ff600600000);
  });
});

test('playAnimation validates args and rejects downed/ragdoll/cutscene; stopAnimation is idempotent', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'Run!' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'r' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'run', speed: 0.05 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'run', speed: 3.5 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'run', loop: 'yes' }), ARG);

      const play = await h.write(ctx.session_id, 'character.playAnimation', { name: 'run', speed: 1.5, loop: true });
      assert.deepEqual(play.value.animation, { name: 'run', speed: 1.5, loop: true, playing: true });
      assert.equal(play.value.animationsPlayed, 1);
      assert.equal(play.resource_version, 2);

      const stopped = await h.write(ctx.session_id, 'character.stopAnimation', {});
      assert.equal(stopped.value.animation.playing, false);
      const stoppedAgain = await h.write(ctx.session_id, 'character.stopAnimation', {});
      assert.equal(stoppedAgain.value.animation.playing, false);
      assert.equal(h.kernel.getState('character').protagonist.animation.name, 'run');

      await h.write(ctx.session_id, 'character.playAnimation', { name: 'walk' });
      await h.write(ctx.session_id, 'character.setHealth', { health: 0 });
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'walk' }), STATE_ERR);

      await h.write(ctx.session_id, 'character.setHealth', { health: 50 });
      await h.write(ctx.session_id, 'character.setState', { state: 'ragdoll' });
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'walk' }), STATE_ERR);

      await h.write(ctx.session_id, 'character.setState', { state: 'cutscene' });
      await expectCode(h.write(ctx.session_id, 'character.playAnimation', { name: 'walk' }), STATE_ERR);

      await h.write(ctx.session_id, 'character.setState', { state: 'onFoot' });
      const ok = await h.write(ctx.session_id, 'character.playAnimation', { name: 'sprint_2' });
      assert.deepEqual(ok.value.animation, { name: 'sprint_2', speed: 1, loop: true, playing: true });
      assert.equal(ok.value.animationsPlayed, 3);
    });
  });
});

test('damage absorbs through armor and forces downed at zero health', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      const armor = await h.write(ctx.session_id, 'character.setArmor', { armor: 50 });
      assert.equal(armor.value.armor, 50);

      const first = await h.write(ctx.session_id, 'character.damage', { amount: 40, source: 'test' });
      assert.equal(first.value.health, 80);
      assert.equal(first.value.armor, 30);
      assert.equal(first.value.applied, 20);
      assert.equal(first.value.absorbedByArmor, 20);
      assert.equal(first.value.state, 'onFoot');
      assert.equal(first.value.ignored, false);

      let state = h.kernel.getState('character').protagonist;
      assert.deepEqual(state.statsCounters, { animationsPlayed: 0, damageTaken: 40 });
      assert.equal(state.lastDamage.amount, 40);
      assert.equal(state.lastDamage.source, 'test');
      assert.ok(!Number.isNaN(Date.parse(state.lastDamage.at)));

      await h.write(ctx.session_id, 'character.playAnimation', { name: 'hit_react' });
      const lethal = await h.write(ctx.session_id, 'character.damage', { amount: 200 });
      assert.equal(lethal.value.health, 0);
      assert.equal(lethal.value.armor, 0);
      assert.equal(lethal.value.absorbedByArmor, 30);
      assert.equal(lethal.value.applied, 80);
      assert.equal(lethal.value.state, 'downed');
      assert.equal(lethal.value.ignored, false);

      state = h.kernel.getState('character').protagonist;
      assert.equal(state.state, 'downed');
      assert.equal(state.animation.playing, false);
      assert.deepEqual(state.velocity, { x: 0, y: 0, z: 0 });
      assert.equal(state.lastDamage.source, 'unknown');

      await expectCode(h.write(ctx.session_id, 'character.damage', { amount: -1 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.damage', { amount: 1001 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.damage', { amount: 10, source: '' }), ARG);
    });
  });
});

test('invincible ignores damage without mutating health', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      await expectCode(h.write(ctx.session_id, 'character.setInvincible', { enabled: 'yes' }), ARG);
      const on = await h.write(ctx.session_id, 'character.setInvincible', { enabled: true });
      assert.equal(on.value.invincible, true);
      const versionBefore = h.kernel.getVersion('character');
      const res = await h.write(ctx.session_id, 'character.damage', { amount: 30, source: 'bullet' });
      assert.deepEqual(res.value, {
        health: 100,
        armor: 0,
        applied: 0,
        absorbedByArmor: 0,
        state: 'onFoot',
        ignored: true,
      });
      assert.equal(h.kernel.getVersion('character'), versionBefore, 'ignored damage must not mutate state');
      assert.equal(h.kernel.getState('character').protagonist.lastDamage, null);

      await h.write(ctx.session_id, 'character.setInvincible', { enabled: false });
      const hurt = await h.write(ctx.session_id, 'character.damage', { amount: 30 });
      assert.equal(hurt.value.health, 70);
      assert.equal(hurt.value.ignored, false);
    });
  });
});

test('heal and revive transitions', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      await h.write(ctx.session_id, 'character.damage', { amount: 60 });
      const healed = await h.write(ctx.session_id, 'character.heal', { amount: 100 });
      assert.equal(healed.value.health, 100);
      assert.equal(healed.value.healed, 60);
      assert.equal(healed.value.state, 'onFoot');

      await expectCode(h.write(ctx.session_id, 'character.heal', { amount: 0 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.heal', { amount: 1001 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.heal', { amount: '10' }), ARG);

      const down = await h.write(ctx.session_id, 'character.setHealth', { health: 0 });
      assert.equal(down.value.state, 'downed');
      await expectCode(h.write(ctx.session_id, 'character.revive', { health: 101 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.revive', { health: 0 }), ARG);
      const revived = await h.write(ctx.session_id, 'character.revive', { health: 75 });
      assert.equal(revived.value.health, 75);
      assert.equal(revived.value.state, 'onFoot');
      await expectCode(h.write(ctx.session_id, 'character.revive', {}), STATE_ERR);

      await h.write(ctx.session_id, 'character.damage', { amount: 500 });
      assert.equal(h.kernel.getState('character').protagonist.state, 'downed');
      const defaultRevive = await h.write(ctx.session_id, 'character.revive', {});
      assert.equal(defaultRevive.value.health, 50);
      assert.equal(defaultRevive.value.state, 'onFoot');

      await h.write(ctx.session_id, 'character.setHealth', { health: 0 });
      const healedDowned = await h.write(ctx.session_id, 'character.heal', { amount: 10 });
      assert.equal(healedDowned.value.health, 10);
      assert.equal(healedDowned.value.state, 'onFoot');

      await expectCode(h.write(ctx.session_id, 'character.setHealth', { health: 101 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setHealth', { health: -1 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setArmor', { armor: 101 }), ARG);
    });
  });
});

test('equip/unequip weapons, unknown weapon NOT_FOUND, downed state guard', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      const equip = await h.write(ctx.session_id, 'character.equip', { item: 'pistol' });
      assert.equal(equip.value.weapon, 'pistol');
      assert.deepEqual(equip.value.inventory.weapons, ['fist', 'pistol']);
      const again = await h.write(ctx.session_id, 'character.equip', { item: 'pistol' });
      assert.deepEqual(again.value.inventory.weapons, ['fist', 'pistol'], 'no duplicate weapons');

      await expectCode(h.write(ctx.session_id, 'character.equip', { item: 'bazooka' }), NOT_FOUND);
      await expectCode(h.write(ctx.session_id, 'character.equip', { item: 'nuke' }), NOT_FOUND);
      await expectCode(h.write(ctx.session_id, 'character.equip', { item: '' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.equip', { item: 42 }), ARG);

      const unequip = await h.write(ctx.session_id, 'character.unequip', { slot: 'weapon' });
      assert.equal(unequip.value.equipment.weapon, 'fist');
      await expectCode(h.write(ctx.session_id, 'character.unequip', { slot: 'hat' }), ARG);

      const inv = await h.read(ctx.session_id, 'character.getInventory');
      assert.deepEqual(inv.value.weapons, ['fist', 'pistol']);
      assert.equal(inv.value.equippedWeapon, 'fist');

      for (const weapon of ['fist', 'pistol', 'rifle', 'shotgun', 'bat', 'knife', 'camera', 'phone']) {
        const res = await h.write(ctx.session_id, 'character.equip', { item: weapon });
        assert.equal(res.value.weapon, weapon);
      }

      await h.write(ctx.session_id, 'character.setHealth', { health: 0 });
      await expectCode(h.write(ctx.session_id, 'character.equip', { item: 'rifle' }), STATE_ERR);
      await h.write(ctx.session_id, 'character.revive', {});
      const rifle = await h.write(ctx.session_id, 'character.equip', { item: 'rifle' });
      assert.equal(rifle.value.weapon, 'rifle');
    });
  });
});

test('setOutfit validates outfits and stays in sync with appearance', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      const res = await h.write(ctx.session_id, 'character.setOutfit', { outfit: 'beach' });
      assert.equal(res.value.outfit, 'beach');
      assert.equal(res.value.equipment.outfit, 'beach');
      assert.equal(res.value.appearance.outfit, 'beach');
      const state = h.kernel.getState('character').protagonist;
      assert.equal(state.equipment.outfit, 'beach');
      assert.equal(state.appearance.outfit, 'beach');

      await expectCode(h.write(ctx.session_id, 'character.setOutfit', { outfit: 'gala' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setOutfit', { outfit: '' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setOutfit', { outfit: 5 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setOutfit', {}), ARG);

      for (const outfit of ['casual', 'formal', 'street', 'beach', 'tactical', 'default']) {
        const out = await h.write(ctx.session_id, 'character.setOutfit', { outfit });
        assert.equal(out.value.outfit, outfit);
      }
      const unequipped = await h.write(ctx.session_id, 'character.unequip', { slot: 'outfit' });
      assert.equal(unequipped.value.equipment.outfit, 'casual');
      assert.equal(unequipped.value.appearance.outfit, 'casual');
      const app = await h.read(ctx.session_id, 'character.getAppearance');
      assert.equal(app.value.outfit, 'casual');
    });
  });
});

test('setModel, setRotation, setStat and setWantedLevel validation', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      await expectCode(h.write(ctx.session_id, 'character.setModel', { model: '' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setModel', { model: 'x'.repeat(65) }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setModel', { model: 7 }), ARG);
      const model = await h.write(ctx.session_id, 'character.setModel', { model: 'protagonist_v2' });
      assert.equal(model.value.model, 'protagonist_v2');

      const rot = await h.write(ctx.session_id, 'character.setRotation', { yaw: 270, pitch: 200, roll: -200 });
      assert.deepEqual(rot.value.rotation, { yaw: -90, pitch: 180, roll: -180 });
      const wrap = await h.write(ctx.session_id, 'character.setRotation', { yaw: -180 });
      assert.equal(wrap.value.rotation.yaw, 180);
      const wrap2 = await h.write(ctx.session_id, 'character.setRotation', { yaw: 540 });
      assert.equal(wrap2.value.rotation.yaw, 180);
      await expectCode(h.write(ctx.session_id, 'character.setRotation', { yaw: 'north' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setPosition', { x: 1, y: 2 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setPosition', { x: 1, y: 2, z: Infinity }), ARG);

      const stat = await h.write(ctx.session_id, 'character.setStat', { stat: 'strength', value: 50 });
      assert.equal(stat.value.value, 50);
      assert.equal(stat.value.stats.strength, 50);
      await expectCode(h.write(ctx.session_id, 'character.setStat', { stat: 'charisma', value: 10 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setStat', { stat: 'strength', value: 101 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setStat', { stat: 'strength', value: -1 }), ARG);

      const wanted = await h.write(ctx.session_id, 'character.setWantedLevel', { level: 5 });
      assert.equal(wanted.value.wantedLevel, 5);
      await expectCode(h.write(ctx.session_id, 'character.setWantedLevel', { level: 6 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setWantedLevel', { level: 1.5 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setWantedLevel', { level: -1 }), ARG);
      assert.equal(h.kernel.getState('character').protagonist.wantedLevel, 5);
    });
  });
});

test('ragdoll step recovery and state machine guards', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      const downed = await h.write(ctx.session_id, 'character.setState', { state: 'downed' });
      assert.equal(downed.value.state, 'downed');
      await h.write(ctx.session_id, 'character.revive', {});
      await expectCode(h.write(ctx.session_id, 'character.setState', { state: 'inVehicle' }), STATE_ERR);
      await expectCode(h.write(ctx.session_id, 'character.setState', { state: 'flying' }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.setState', {}), ARG);

      await h.write(ctx.session_id, 'character.playAnimation', { name: 'run' });
      const ragdoll = await h.write(ctx.session_id, 'character.setState', { state: 'ragdoll' });
      assert.equal(ragdoll.value.state, 'ragdoll');
      assert.equal(ragdoll.value.ragdollRemainingMs, 1500);
      assert.equal(ragdoll.value.animation.playing, false);

      const partial = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 1000 });
      assert.equal(partial.value.state, 'ragdoll');
      assert.equal(partial.value.ragdollRemainingMs, 500);
      const recovered = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 500 });
      assert.equal(recovered.value.state, 'onFoot');
      assert.equal(recovered.value.ragdollRemainingMs, 0);

      await expectCode(h.write(ctx.session_id, 'character.stepCharacter', { dtMs: -1 }), ARG);
      await expectCode(h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 1001 }), ARG);

      await h.write(ctx.session_id, 'character.setState', { state: 'cutscene' });
      const cut = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 100 });
      assert.equal(cut.value.state, 'cutscene');
      await h.write(ctx.session_id, 'character.setState', { state: 'recovering' });
      const rec = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 100 });
      assert.equal(rec.value.state, 'recovering');
    });
  });
});

test('stepCharacter integrates movement, velocity decay and stamina drain/recovery', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      await h.write(ctx.session_id, 'character.setPosition', { x: 1, y: 2, z: 3 });
      h.kernel.mutate('character', (s) => {
        s.protagonist.velocity = { x: 20, y: -10, z: 0 };
        s.protagonist.stamina = 50;
      });
      await h.write(ctx.session_id, 'character.playAnimation', { name: 'run', speed: 1 });

      const step = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 100 });
      assert.equal(step.value.position.x, 3);
      assert.equal(step.value.position.y, 1);
      assert.equal(step.value.position.z, 3);
      assert.equal(step.value.velocity.x, 16);
      assert.equal(step.value.velocity.y, -8);
      assert.equal(step.value.stamina, 49.5);
      assert.equal(step.value.animation.name, 'run');

      await h.write(ctx.session_id, 'character.stopAnimation', {});
      await h.write(ctx.session_id, 'character.playAnimation', { name: 'idle' });
      const idleStep = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 1000 });
      assert.equal(idleStep.value.position.x, 19);
      assert.equal(idleStep.value.position.y, -7);
      assert.equal(idleStep.value.velocity.x, 0);
      assert.equal(idleStep.value.velocity.y, 0);
      assert.equal(idleStep.value.stamina, 52.5);

      await h.write(ctx.session_id, 'character.playAnimation', { name: 'sprint', speed: 2 });
      h.kernel.mutate('character', (s) => {
        s.protagonist.stamina = 0.5;
      });
      const drained = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 100 });
      assert.equal(drained.value.stamina, 0, 'stamina clamps at zero');

      h.kernel.mutate('character', (s) => {
        s.protagonist.velocity = { x: 10, y: 0, z: 0 };
      });
      const posBefore = { ...h.kernel.getState('character').protagonist.position };
      await h.write(ctx.session_id, 'character.setState', { state: 'downed' });
      const noMove = await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 500 });
      assert.deepEqual(noMove.value.position, posBefore);
      assert.equal(noMove.value.state, 'downed');
    });
  });
});

test('config damageScale override affects damage, rollback restores baseline', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      h.kernel.setConfigOverride('character', 'damageScale', 0.5, { patchId: 'cfg-test' });
      assert.equal(h.kernel.getConfig('character', 'damageScale'), 0.5);
      const applied = await h.write(ctx.session_id, 'character.damage', { amount: 20 });
      assert.equal(applied.value.health, 90);
      assert.equal(applied.value.applied, 10);
      assert.equal(h.kernel.getState('character').protagonist.statsCounters.damageTaken, 10);

      await h.write(ctx.session_id, 'character.resetCharacter', {});
      const cleared = h.kernel.clearConfigOverride('character', 'damageScale');
      assert.equal(cleared.had, true);
      assert.equal(h.kernel.getConfig('character', 'damageScale'), 1.0);
      const afterRollback = await h.write(ctx.session_id, 'character.damage', { amount: 20 });
      assert.equal(afterRollback.value.health, 80);
      assert.equal(afterRollback.value.applied, 20);
    });
  });
});

test('function_hook character.damageScale scales damage and can be removed', async () => {
  await withKit(async (h) => {
    await withWrite(h, async (ctx) => {
      const hook = h.runtime.hotpatchManager.hooks['character.damageScale'];
      assert.ok(hook && hook.type === 'function_hook');
      h.kernel.createHandlerOverride(
        'character.damage',
        (c, args) => hook.handler(c, args, { scale: 0.5 }, { kernel: h.kernel, patchId: 'test-hook' }),
        { patchId: 'test-hook' },
      );
      const hooked = await h.write(ctx.session_id, 'character.damage', { amount: 20 });
      assert.equal(hooked.value.health, 90);
      assert.equal(hooked.value.applied, 10);
      assert.equal(hooked.value.hook, 'character.damageScale');

      h.kernel.removeHandlerOverride('character.damage', { patchId: 'test-hook' });
      await h.write(ctx.session_id, 'character.resetCharacter', {});
      const base = await h.write(ctx.session_id, 'character.damage', { amount: 20 });
      assert.equal(base.value.health, 80);
      assert.equal(base.value.hook, undefined);
    });
  });
});

test('memory_bytes and vtable hotpatch targets are observable via getRuntimeMemory/getState and restore', async () => {
  await withKit(async (h) => {
    const s = h.session({ permissions: ['character.read'] });
    const beforeMem = await h.read(s.session_id, 'character.getRuntimeMemory');
    assert.equal(beforeMem.value.damageScaleBp, 100);
    h.kernel.writeMemory('character.stats.config', 8, Buffer.from('32000000', 'hex'), { patchId: 'mem-test' });
    const patchedMem = await h.read(s.session_id, 'character.getRuntimeMemory');
    assert.equal(patchedMem.value.damageScaleBp, 50);
    assert.equal(patchedMem.value.hex, '64000000640000003200000005000000');
    assert.equal(patchedMem.value.maxHealth, 100);
    assert.equal(patchedMem.value.maxArmor, 100);
    assert.equal(patchedMem.value.maxWantedLevel, 5);
    h.kernel.writeMemory('character.stats.config', 8, Buffer.from('64000000', 'hex'), { patchId: null });

    const beforeState = await h.read(s.session_id, 'character.getState');
    assert.equal(beforeState.value.animationDispatch, 'default');
    h.kernel.setVtable('character.anim.dispatch', 0x7ff600601100, { patchId: 'vt-test' });
    const patchedState = await h.read(s.session_id, 'character.getState');
    assert.equal(patchedState.value.animationDispatch, 'alternate');
    h.kernel.setVtable('character.anim.dispatch', 0x7ff600601000, { patchId: null });
    const restoredState = await h.read(s.session_id, 'character.getState');
    assert.equal(restoredState.value.animationDispatch, 'default');
  });
});

test('permission and write-window denial for reads and writes', async () => {
  await withKit(async (h) => {
    const reader = h.session({ permissions: ['character.read'] });
    const read = await h.read(reader.session_id, 'character.getState');
    assert.equal(read.value.protagonist.health, 100);
    await expectCode(h.write(reader.session_id, 'character.setModel', { model: 'x' }), 'VK_E_PERMISSION');

    const nobody = h.session({ permissions: [] });
    await expectCode(h.read(nobody.session_id, 'character.getState'), 'VK_E_PERMISSION');
    await expectCode(h.write(nobody.session_id, 'character.setModel', { model: 'x' }), 'VK_E_PERMISSION');

    const writerNoWindow = h.session({ permissions: ['character.read', 'character.write'] });
    await expectCode(h.write(writerNoWindow.session_id, 'character.setModel', { model: 'x' }), 'VK_E_WRITE_WINDOW');
    await expectCode(h.write(writerNoWindow.session_id, 'character.setPosition', { x: 1, y: 2, z: 3 }), 'VK_E_WRITE_WINDOW');

    await withWrite(h, async (ctx) => {
      const ok = await h.write(ctx.session_id, 'character.setModel', { model: 'authorized' });
      assert.equal(ok.value.model, 'authorized');
    });
  });
});

test('resetCharacter restores defaults and probes fire for all probe points', async () => {
  await withKit(async (h) => {
    const seen = [];
    h.kernel.setProbeSink((point, data) => seen.push({ point, data }));
    await withWrite(h, async (ctx) => {
      await h.write(ctx.session_id, 'character.setPosition', { x: 5, y: 6, z: 7 });
      await h.write(ctx.session_id, 'character.playAnimation', { name: 'run' });
      await h.write(ctx.session_id, 'character.damage', { amount: 10 });
      await h.write(ctx.session_id, 'character.equip', { item: 'bat' });
      await h.write(ctx.session_id, 'character.setState', { state: 'recovering' });
      await h.write(ctx.session_id, 'character.stepCharacter', { dtMs: 50 });
      const reset = await h.write(ctx.session_id, 'character.resetCharacter', {});
      assert.equal(reset.value.reset, true);
      assert.equal(reset.value.protagonist.health, 100);
      assert.equal(reset.value.protagonist.state, 'onFoot');
      assert.equal(reset.value.protagonist.equipment.weapon, 'fist');
      assert.deepEqual(reset.value.protagonist.inventory, { weapons: ['fist'], items: [] });
      assert.deepEqual(reset.value.protagonist.position, { x: 0, y: 0, z: 0 });
      assert.deepEqual(reset.value.protagonist.statsCounters, { animationsPlayed: 0, damageTaken: 0 });
      assert.equal(reset.value.protagonist.lastDamage, null);
    });
    const points = new Set(seen.map((e) => e.point));
    for (const expected of meta.probePoints) {
      assert.ok(points.has(expected), `expected probe point ${expected} to be emitted; saw ${[...points].join(', ')}`);
    }
  });
});
