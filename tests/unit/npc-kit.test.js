import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { ERROR_CODES } from '../../core/errors.js';

async function withHarness(fn) {
  const h = await createHarness({ kits: ['npc'] });
  try {
    await fn(h);
  } finally {
    await h.cleanup();
  }
}

const call = (h, method, args = {}) => h.kernel.call(method, args);

async function rejectsCode(fn, code) {
  await assert.rejects(fn, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

function approx(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be within ${eps} of ${expected}`);
}

async function applyTestPatch(h, { target, patch_type, original = {}, patched = {}, preconditions = [], matrix_item_id }) {
  const artifact = h.runtime.artifactStore.writeArtifact({
    type: 'hotpatch_evidence',
    resource_versions: h.kernel.resourceVersions(),
    data: { note: 'npc-kit test evidence' },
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
    rollback_plan: { snapshot_scope: ['npc'] },
  });
  h.runtime.hotpatchManager.propose(rec.patch_id, { proposed_by: 'tester' });
  h.runtime.hotpatchManager.approve(rec.patch_id, { approver: 'tester' });
  const w = await h.openWrite(['npc'], { ai_id: 'tester' });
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

test('spawn defaults, list, getNpc and default max limit 16', async () => {
  await withHarness(async (h) => {
    const npc = await call(h, 'npc.spawnNpc', { model: 'a_m_y_skater_01' });
    assert.equal(npc.id, 'npc_1');
    assert.equal(npc.model, 'a_m_y_skater_01');
    assert.equal(npc.role, 'civilian');
    assert.deepEqual(npc.position, { x: 0, y: 0, z: 0 });
    assert.deepEqual(npc.rotation, { yaw: 0 });
    assert.equal(npc.health, 100);
    assert.equal(npc.maxHealth, 100);
    assert.equal(npc.state, 'idle');
    assert.equal(npc.behavior, 'idle');
    assert.deepEqual(npc.relationship, { value: 0, group: 'civilian', hostile: false });
    assert.deepEqual(npc.path, []);
    assert.equal(npc.pathIndex, 0);
    assert.equal(npc.speed, 1.4);
    assert.equal(npc.loop, false);
    assert.equal(npc.waitUntilMs, null);
    assert.equal(npc.lastEvent, null);
    assert.equal(typeof npc.spawnedAt, 'string');

    const state = await call(h, 'npc.getState');
    assert.equal(state.behaviorDispatch, 'default');
    assert.equal(state.stats.spawned, 1);
    assert.deepEqual(state.order, ['npc_1']);

    const listed = await call(h, 'npc.listNpcs');
    assert.equal(listed.count, 1);
    assert.equal(listed.npcs[0].id, 'npc_1');

    const fetched = await call(h, 'npc.getNpc', { npcId: 'npc_1' });
    assert.equal(fetched.model, 'a_m_y_skater_01');
    await rejectsCode(() => call(h, 'npc.getNpc', { npcId: 'missing' }), ERROR_CODES.NPC_NOT_FOUND);

    for (let i = 0; i < 15; i += 1) await call(h, 'npc.spawnNpc', { model: `crowd_${i}` });
    assert.equal((await call(h, 'npc.listNpcs')).count, 16);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'overflow' }), ERROR_CODES.NPC_LIMIT);

    const cfg = await call(h, 'npc.getState');
    assert.equal(cfg.stats.spawned, 16);
  });
});

test('spawn validation: id pattern, duplicate id, model, role, speed, health, relationship', async () => {
  await withHarness(async (h) => {
    const npc = await call(h, 'npc.spawnNpc', { npcId: 'hero_1', model: 'm', role: 'vendor', speed: 2.5, health: 60, relationship: { value: 10, group: 'police', hostile: true } });
    assert.equal(npc.id, 'hero_1');
    assert.equal(npc.role, 'vendor');
    assert.equal(npc.speed, 2.5);
    assert.equal(npc.health, 60);
    assert.deepEqual(npc.relationship, { value: 10, group: 'police', hostile: true });

    await rejectsCode(() => call(h, 'npc.spawnNpc', { npcId: 'hero_1', model: 'm' }), ERROR_CODES.NPC_STATE);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { npcId: 'bad id!', model: 'm' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { npcId: 'x'.repeat(33), model: 'm' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: '' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'x'.repeat(65) }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', role: '' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', speed: 0.05 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', speed: 11 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', health: 0 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', health: 101 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', behavior: 'dance' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', position: { x: 0, y: 'bad', z: 0 } }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', relationship: { value: 101 } }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', relationship: { value: 1.5 } }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', relationship: { group: 'aliens' } }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', relationship: { hostile: 'yes' } }), ERROR_CODES.NPC_ARG);

    // Failed spawns must not mutate state or version.
    const state = await call(h, 'npc.getState');
    assert.equal(state.stats.spawned, 1);
    assert.deepEqual(state.order, ['hero_1']);
  });
});

test('spawn path validation and behavior-to-state mapping', async () => {
  await withHarness(async (h) => {
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', behavior: 'patrol' }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', behavior: 'patrol', path: [] }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', path: [{ x: 0, y: 0, z: 'n' }] }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', path: 'not-array' }), ERROR_CODES.NPC_PATH);
    const tooLong = Array.from({ length: 65 }, () => ({ x: 1, y: 0, z: 0 }));
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm', path: tooLong }), ERROR_CODES.NPC_PATH);

    const walk = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'wander' });
    assert.equal(walk.state, 'idle');
    const patrol = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'patrol', path: [{ x: 1, y: 0, z: 0 }] });
    assert.equal(patrol.state, 'walk');
    assert.equal(patrol.path.length, 1);
    const follow = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'follow' });
    assert.equal(follow.state, 'idle');
    const followPath = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'follow', path: [{ x: 2, y: 0, z: 0 }] });
    assert.equal(followPath.state, 'walk');
    const flee = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'flee' });
    assert.equal(flee.state, 'flee');
    const combat = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'combat' });
    assert.equal(combat.state, 'combat');
    const talk = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'talk' });
    assert.equal(talk.state, 'talk');
    const scripted = await call(h, 'npc.spawnNpc', { model: 'm', behavior: 'scripted' });
    assert.equal(scripted.state, 'scripted');
  });
});

test('despawnNpc and clearAllNpcs update order, limits and stats', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'a', model: 'm' });
    await call(h, 'npc.spawnNpc', { npcId: 'b', model: 'm' });
    await call(h, 'npc.spawnNpc', { npcId: 'c', model: 'm' });

    const res = await call(h, 'npc.despawnNpc', { npcId: 'b' });
    assert.deepEqual(res, { npcId: 'b', despawned: true, remaining: 2 });
    await rejectsCode(() => call(h, 'npc.despawnNpc', { npcId: 'b' }), ERROR_CODES.NPC_NOT_FOUND);
    let state = await call(h, 'npc.getState');
    assert.deepEqual(state.order, ['a', 'c']);
    assert.equal(state.npcs.b, undefined);
    assert.equal(state.stats.despawned, 1);

    h.kernel.setConfigOverride('npc', 'maxNpcs', 2);
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm' }), ERROR_CODES.NPC_LIMIT);
    await call(h, 'npc.despawnNpc', { npcId: 'a' });
    const spawned = await call(h, 'npc.spawnNpc', { model: 'm' });
    assert.equal(spawned.id, 'npc_1');

    const cleared = await call(h, 'npc.clearAllNpcs');
    assert.equal(cleared.removed, 2);
    state = await call(h, 'npc.getState');
    assert.deepEqual(state.order, []);
    assert.deepEqual(state.npcs, {});
    assert.equal(state.stats.despawned, 2);
  });
});

test('setBehavior mapping, patrol path requirement and dead guard', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'a', model: 'm' });

    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'wander' })).state, 'idle');
    // patrol without path fails and leaves prior behavior
    await rejectsCode(() => call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'patrol' }), ERROR_CODES.NPC_PATH);
    assert.equal((await call(h, 'npc.getNpc', { npcId: 'a' })).behavior, 'wander');

    await call(h, 'npc.setPath', { npcId: 'a', waypoints: [{ x: 1, y: 0, z: 0 }] });
    const patrol = await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'patrol' });
    assert.deepEqual(patrol, { npcId: 'a', behavior: 'patrol', state: 'walk' });

    const follow = await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'follow' });
    assert.equal(follow.state, 'walk');
    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'flee' })).state, 'flee');
    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'combat' })).state, 'combat');
    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'talk' })).state, 'talk');
    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'scripted' })).state, 'scripted');
    assert.equal((await call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'idle' })).state, 'idle');

    await rejectsCode(() => call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'sleep' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setBehavior', { npcId: 'missing', behavior: 'idle' }), ERROR_CODES.NPC_NOT_FOUND);

    await call(h, 'npc.damageNpc', { npcId: 'a', amount: 100 });
    await rejectsCode(() => call(h, 'npc.setBehavior', { npcId: 'a', behavior: 'idle' }), ERROR_CODES.NPC_STATE);
  });
});

test('setRelationship validates and updates only provided fields within bounds', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'a', model: 'm' });
    const r1 = await call(h, 'npc.setRelationship', { npcId: 'a', value: -100 });
    assert.deepEqual(r1, { value: -100, group: 'civilian', hostile: false });
    const r2 = await call(h, 'npc.setRelationship', { npcId: 'a', group: 'gang' });
    assert.deepEqual(r2, { value: -100, group: 'gang', hostile: false });
    const r3 = await call(h, 'npc.setRelationship', { npcId: 'a', hostile: true });
    assert.deepEqual(r3, { value: -100, group: 'gang', hostile: true });
    assert.equal((await call(h, 'npc.setRelationship', { npcId: 'a', value: 100 })).value, 100);
    for (const group of ['civilian', 'gang', 'police', 'friend']) {
      assert.equal((await call(h, 'npc.setRelationship', { npcId: 'a', group })).group, group);
    }
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'a', value: 101 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'a', value: -101 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'a', value: 2.5 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'a', group: 'aliens' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'a', hostile: 'yes' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setRelationship', { npcId: 'missing', value: 0 }), ERROR_CODES.NPC_NOT_FOUND);
    const persisted = await call(h, 'npc.getNpc', { npcId: 'a' });
    assert.deepEqual(persisted.relationship, { value: 100, group: 'friend', hostile: true });
  });
});

test('setPath validates waypoints and sets walk state', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'a', model: 'm' });
    const out = await call(h, 'npc.setPath', { npcId: 'a', waypoints: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }], loop: true });
    assert.deepEqual(out, { npcId: 'a', path: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }], pathIndex: 0, loop: true, state: 'walk' });
    const npc = await call(h, 'npc.getNpc', { npcId: 'a' });
    assert.equal(npc.behavior, 'idle');
    assert.equal(npc.state, 'walk');
    assert.equal(npc.loop, true);

    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: [] }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: Array.from({ length: 65 }, () => ({ x: 0, y: 0, z: 0 })) }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: [{ x: 0, y: Infinity, z: 0 }] }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: 'nope' }), ERROR_CODES.NPC_PATH);
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: [{ x: 0, y: 0, z: 0 }], loop: 'yes' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'missing', waypoints: [{ x: 0, y: 0, z: 0 }] }), ERROR_CODES.NPC_NOT_FOUND);

    await call(h, 'npc.damageNpc', { npcId: 'a', amount: 500 });
    await rejectsCode(() => call(h, 'npc.setPath', { npcId: 'a', waypoints: [{ x: 0, y: 0, z: 0 }] }), ERROR_CODES.NPC_STATE);
  });
});

test('advanceNpc moves along path, faces target, completes and loops', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', {
      npcId: 'walker',
      model: 'm',
      behavior: 'patrol',
      speed: 2,
      path: [{ x: 10, y: 0, z: 0 }, { x: 10, y: 0, z: 10 }],
    });
    const first = await call(h, 'npc.advanceNpc', { npcId: 'walker', dtMs: 1000 });
    assert.equal(first.moved, true);
    assert.equal(first.state, 'walk');
    assert.equal(first.behavior, 'patrol');
    approx(first.position.x, 2);
    approx(first.position.z, 0);
    assert.equal(first.pathIndex, 0);
    assert.equal(first.path.length, 2);
    approx((await call(h, 'npc.getNpc', { npcId: 'walker' })).rotation.yaw, 90);

    // Reach waypoint 0 with large step (speed 20 via explicit npc object not allowed; use dt repeats).
    for (let i = 0; i < 4; i += 1) await call(h, 'npc.advanceNpc', { npcId: 'walker', dtMs: 1000 });
    const atCorner = await call(h, 'npc.getNpc', { npcId: 'walker' });
    assert.deepEqual(atCorner.position, { x: 10, y: 0, z: 0 });
    assert.equal(atCorner.pathIndex, 1);
    approx(atCorner.rotation.yaw, 90);
    // advancing toward +z faces yaw 0 and moves along the second leg
    const north = await call(h, 'npc.advanceNpc', { npcId: 'walker', dtMs: 1000 });
    approx(north.position.z, 2);
    assert.equal(north.pathIndex, 1);
    approx((await call(h, 'npc.getNpc', { npcId: 'walker' })).rotation.yaw, 0);

    // Single-waypoint completion non-loop.
    await call(h, 'npc.spawnNpc', { npcId: 'short', model: 'm', behavior: 'patrol', speed: 2, path: [{ x: 1, y: 0, z: 0 }] });
    const done = await call(h, 'npc.advanceNpc', { npcId: 'short', dtMs: 1000 });
    assert.equal(done.moved, true);
    assert.deepEqual(done.position, { x: 1, y: 0, z: 0 });
    assert.deepEqual(done.path, []);
    assert.equal(done.pathIndex, 0);
    assert.equal(done.state, 'idle');
    assert.equal(done.behavior, 'patrol');
    const idleAfter = await call(h, 'npc.advanceNpc', { npcId: 'short', dtMs: 1000 });
    assert.equal(idleAfter.moved, false);
    assert.deepEqual(idleAfter.position, { x: 1, y: 0, z: 0 });

    // Looping path wraps pathIndex back to 0 and stays walking.
    await call(h, 'npc.spawnNpc', { npcId: 'looper', model: 'm', speed: 2 });
    await call(h, 'npc.setPath', { npcId: 'looper', waypoints: [{ x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }], loop: true });
    const l1 = await call(h, 'npc.advanceNpc', { npcId: 'looper', dtMs: 1000 });
    assert.deepEqual(l1.position, { x: 1, y: 0, z: 0 });
    assert.equal(l1.pathIndex, 1);
    assert.equal(l1.state, 'walk');
    const l2 = await call(h, 'npc.advanceNpc', { npcId: 'looper', dtMs: 1000 });
    assert.deepEqual(l2.position, { x: 1, y: 0, z: 1 });
    assert.equal(l2.pathIndex, 0);
    assert.equal(l2.path.length, 2);
    assert.equal(l2.state, 'walk');

    // Validation.
    await rejectsCode(() => call(h, 'npc.advanceNpc', { npcId: 'looper', dtMs: -1 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.advanceNpc', { npcId: 'looper', dtMs: 1001 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.advanceNpc', { npcId: 'looper', dtMs: 'fast' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.advanceNpc', { npcId: 'missing', dtMs: 10 }), ERROR_CODES.NPC_NOT_FOUND);
  });
});

test('advanceNpc flee moves away from origin and combat faces origin', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'f', model: 'm', behavior: 'flee', speed: 2, position: { x: 3, y: 0, z: 4 } });
    const res = await call(h, 'npc.advanceNpc', { npcId: 'f', dtMs: 1000 });
    assert.equal(res.moved, true);
    assert.equal(res.state, 'flee');
    approx(res.position.x, 4.2);
    approx(res.position.y, 0);
    approx(res.position.z, 5.6);

    await call(h, 'npc.spawnNpc', { npcId: 'origin', model: 'm', behavior: 'flee', speed: 2 });
    const fromOrigin = await call(h, 'npc.advanceNpc', { npcId: 'origin', dtMs: 1000 });
    approx(fromOrigin.position.x, 2);
    approx(fromOrigin.position.y, 0);
    approx(fromOrigin.position.z, 0);

    await call(h, 'npc.spawnNpc', { npcId: 'fighter', model: 'm', behavior: 'combat', position: { x: 0, y: 0, z: 5 } });
    const combat = await call(h, 'npc.advanceNpc', { npcId: 'fighter', dtMs: 1000 });
    assert.equal(combat.moved, false);
    assert.deepEqual(combat.position, { x: 0, y: 0, z: 5 });
    approx((await call(h, 'npc.getNpc', { npcId: 'fighter' })).rotation.yaw, 180);

    await call(h, 'npc.spawnNpc', { npcId: 'talker', model: 'm', behavior: 'talk', speed: 2 });
    const still = await call(h, 'npc.advanceNpc', { npcId: 'talker', dtMs: 1000 });
    assert.equal(still.moved, false);
    assert.equal(still.state, 'talk');
  });
});

test('triggerEvent applies relationship and behaviour effects, logs bounded events', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'e', model: 'm' });

    let r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'greet', data: { by: 'player' } });
    assert.equal(r.seq, 1);
    assert.equal(r.npc.relationship.value, 5);
    assert.equal(r.npc.relationship.hostile, false);

    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'provoke' });
    assert.equal(r.npc.relationship.value, -15 + 5);
    assert.equal(r.npc.relationship.hostile, true);

    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'calm' });
    assert.equal(r.npc.relationship.value, 0);
    assert.equal(r.npc.relationship.hostile, false);

    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'alarm' });
    assert.equal(r.npc.relationship.value, -20);
    assert.equal(r.npc.relationship.hostile, true);
    assert.equal(r.npc.relationship.group, 'civilian');

    await call(h, 'npc.setRelationship', { npcId: 'e', value: 95, group: 'gang' });
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'greet' });
    assert.equal(r.npc.relationship.value, 100);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'alarm' });
    assert.equal(r.npc.relationship.group, 'gang');

    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'talk_start' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['talk', 'talk']);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'talk_end' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['idle', 'idle']);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'talk_end' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['idle', 'idle']);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'combat_start' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['combat', 'combat']);
    assert.equal(r.npc.relationship.hostile, true);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'flee_start' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['flee', 'flee']);
    r = await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'scripted_start' });
    assert.deepEqual([r.npc.behavior, r.npc.state], ['scripted', 'scripted']);

    const events = await call(h, 'npc.getEvents', { limit: 2 });
    assert.equal(events.count, 2);
    assert.deepEqual(events.events.map((e) => e.seq), [11, 12]);
    assert.equal(events.events[1].event, 'scripted_start');
    assert.equal(events.events[0].seq, 11);
    const all = await call(h, 'npc.getEvents');
    assert.equal(all.count, 12);
    assert.deepEqual(all.events[0].data, { by: 'player' });
    assert.equal((await call(h, 'npc.getNpc', { npcId: 'e' })).lastEvent, 'scripted_start');
    let state = await call(h, 'npc.getState');
    assert.equal(state.eventSeq, 12);
    assert.equal(state.stats.events, 12);

    // maxEvents trimming.
    h.kernel.setConfigOverride('npc', 'maxEvents', 3);
    for (let i = 0; i < 5; i += 1) await call(h, 'npc.triggerEvent', { npcId: 'e', event: 'greet' });
    state = await call(h, 'npc.getState');
    assert.equal(state.events.length, 3);
    assert.deepEqual(state.events.map((e) => e.seq), [15, 16, 17]);
    assert.equal((await call(h, 'npc.getEvents', { limit: 0 })).count, 0);
    await rejectsCode(() => call(h, 'npc.getEvents', { limit: 4 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.triggerEvent', { npcId: 'e', event: 'dance' }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.triggerEvent', { npcId: 'missing', event: 'greet' }), ERROR_CODES.NPC_NOT_FOUND);

    await call(h, 'npc.damageNpc', { npcId: 'e', amount: 100 });
    await rejectsCode(() => call(h, 'npc.triggerEvent', { npcId: 'e', event: 'greet' }), ERROR_CODES.NPC_STATE);
  });
});

test('damageNpc lethal/non-lethal transitions, revive and dead advance unchanged', async () => {
  await withHarness(async (h) => {
    await call(h, 'npc.spawnNpc', { npcId: 'd', model: 'm', path: [{ x: 1, y: 0, z: 0 }] });
    const hit = await call(h, 'npc.damageNpc', { npcId: 'd', amount: 30 });
    assert.deepEqual(hit, { npcId: 'd', health: 70, state: 'flee', behavior: 'flee' });
    let npc = await call(h, 'npc.getNpc', { npcId: 'd' });
    assert.equal(npc.relationship.hostile, true);
    assert.equal(npc.relationship.value, -20);

    await rejectsCode(() => call(h, 'npc.damageNpc', { npcId: 'd', amount: -1 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.damageNpc', { npcId: 'd', amount: 1001 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.damageNpc', { npcId: 'missing', amount: 10 }), ERROR_CODES.NPC_NOT_FOUND);

    const killed = await call(h, 'npc.damageNpc', { npcId: 'd', amount: 70 });
    assert.deepEqual(killed, { npcId: 'd', health: 0, state: 'dead', behavior: 'idle' });
    npc = await call(h, 'npc.getNpc', { npcId: 'd' });
    assert.deepEqual(npc.path, []);
    assert.equal(npc.pathIndex, 0);
    const state = await call(h, 'npc.getState');
    assert.equal(state.stats.damaged, 2);

    await rejectsCode(() => call(h, 'npc.damageNpc', { npcId: 'd', amount: 10 }), ERROR_CODES.NPC_STATE);

    // Dead advance returns unchanged without bumping version.
    const versionBefore = h.kernel.getVersion('npc');
    const advanced = await call(h, 'npc.advanceNpc', { npcId: 'd', dtMs: 100 });
    assert.deepEqual(advanced, { npcId: 'd', moved: false, state: 'dead', pathIndex: 0, position: { x: 0, y: 0, z: 0 } });
    assert.equal(h.kernel.getVersion('npc'), versionBefore);

    await rejectsCode(() => call(h, 'npc.reviveNpc', { npcId: 'd', health: 0 }), ERROR_CODES.NPC_ARG);
    await rejectsCode(() => call(h, 'npc.reviveNpc', { npcId: 'd', health: 101 }), ERROR_CODES.NPC_ARG);
    const revived = await call(h, 'npc.reviveNpc', { npcId: 'd' });
    assert.deepEqual(revived, { npcId: 'd', state: 'idle', behavior: 'idle', health: 50 });
    await rejectsCode(() => call(h, 'npc.reviveNpc', { npcId: 'd', health: 40 }), ERROR_CODES.NPC_STATE);
    await rejectsCode(() => call(h, 'npc.reviveNpc', { npcId: 'missing' }), ERROR_CODES.NPC_NOT_FOUND);

    await call(h, 'npc.spawnNpc', { npcId: 'd2', model: 'm' });
    await call(h, 'npc.damageNpc', { npcId: 'd2', amount: 200 });
    assert.equal((await call(h, 'npc.reviveNpc', { npcId: 'd2', health: 80 })).health, 80);
  });
});

test('getRuntimeMemory parses limits region and getState reports dispatch vtable', async () => {
  await withHarness(async (h) => {
    const mem = await call(h, 'npc.getRuntimeMemory');
    assert.equal(mem.maxNpcs, 16);
    assert.equal(mem.defaultSpeedCm, 140);
    assert.equal(mem.maxEvents, 100);
    assert.equal(mem.hex, '100000008c0000006400000000000000');
    assert.equal(mem.hex.length, 32);
    const state = await call(h, 'npc.getState');
    assert.equal(state.behaviorDispatch, 'default');
    assert.equal(h.kernel.getConfig('npc', 'pathSpeed'), 1.0);
    assert.equal(h.kernel.getConfig('npc', 'defaultSpeed'), 1.4);
    assert.equal(h.kernel.getConfig('npc', 'maxHealth'), 100);
  });
});

test('reads do not mutate state version and emit probes on writes', async () => {
  await withHarness(async (h) => {
    const points = [];
    h.kernel.setProbeSink((point) => points.push(point));
    await call(h, 'npc.spawnNpc', { npcId: 'p', model: 'm', behavior: 'flee' });
    const version = h.kernel.getVersion('npc');
    await call(h, 'npc.getState');
    await call(h, 'npc.listNpcs');
    await call(h, 'npc.getNpc', { npcId: 'p' });
    await call(h, 'npc.getEvents');
    await call(h, 'npc.getRuntimeMemory');
    assert.equal(h.kernel.getVersion('npc'), version);
    await call(h, 'npc.setBehavior', { npcId: 'p', behavior: 'combat' });
    await call(h, 'npc.setRelationship', { npcId: 'p', value: 5 });
    await call(h, 'npc.setPath', { npcId: 'p', waypoints: [{ x: 1, y: 0, z: 0 }] });
    await call(h, 'npc.advanceNpc', { npcId: 'p', dtMs: 10 });
    await call(h, 'npc.triggerEvent', { npcId: 'p', event: 'greet' });
    await call(h, 'npc.damageNpc', { npcId: 'p', amount: 10 });
    await call(h, 'npc.reviveNpc', { npcId: 'p' }).catch(() => {});
    await call(h, 'npc.despawnNpc', { npcId: 'p' });
    await call(h, 'npc.clearAllNpcs');
    for (const point of ['npc.spawn', 'npc.behavior', 'npc.relationship', 'npc.path', 'npc.advance', 'npc.event', 'npc.damage', 'npc.despawn']) {
      assert.ok(points.includes(point), `missing probe ${point}`);
    }
  });
});

test('hotpatch config_hot maxNpcs limits spawns and rollback restores 16', async () => {
  await withHarness(async (h) => {
    const patchId = await applyTestPatch(h, {
      target: { kit: 'npc', key: 'maxNpcs' },
      patch_type: 'config_hot',
      original: { value: 16 },
      patched: { value: 2 },
      preconditions: [{ config: 'npc.maxNpcs', op: 'eq', value: 16 }],
      matrix_item_id: 'NPC-HOTPATCH-001',
    });
    await call(h, 'npc.spawnNpc', { model: 'm1' });
    await call(h, 'npc.spawnNpc', { model: 'm2' });
    await rejectsCode(() => call(h, 'npc.spawnNpc', { model: 'm3' }), ERROR_CODES.NPC_LIMIT);
    await h.runtime.hotpatchManager.rollback(patchId, 'test_rollback');
    assert.equal(h.kernel.getConfig('npc', 'maxNpcs'), 16);
    const third = await call(h, 'npc.spawnNpc', { model: 'm3' });
    assert.equal(third.id, 'npc_1');
  });
});

test('hotpatch function_hook speedScale scales advanceNpc and rollback restores base', async () => {
  await withHarness(async (h) => {
    const patchId = await applyTestPatch(h, {
      target: { kit: 'npc', method: 'npc.advanceNpc', hook: 'npc.speedScale' },
      patch_type: 'function_hook',
      original: {},
      patched: { hook: 'npc.speedScale', params: { scale: 0.5 } },
      matrix_item_id: 'NPC-HOTPATCH-002',
    });
    await call(h, 'npc.spawnNpc', { npcId: 'speed', model: 'm', behavior: 'flee', speed: 2 });
    const hooked = await call(h, 'npc.advanceNpc', { npcId: 'speed', dtMs: 1000 });
    assert.equal(hooked.hook, 'npc.speedScale');
    approx(hooked.position.x, 1);
    await h.runtime.hotpatchManager.rollback(patchId, 'test_rollback');
    await call(h, 'npc.spawnNpc', { npcId: 'speed', model: 'm', behavior: 'flee', speed: 2 });
    const base = await call(h, 'npc.advanceNpc', { npcId: 'speed', dtMs: 1000 });
    assert.equal(base.hook, undefined);
    approx(base.position.x, 2);
  });
});

test('hotpatch memory_bytes, vtable and api_intercept apply and roll back', async () => {
  await withHarness(async (h) => {
    const memPatch = await applyTestPatch(h, {
      target: { kit: 'npc', region: 'npc.limits.config', offset: 0 },
      patch_type: 'memory_bytes',
      original: { hex: '10000000' },
      patched: { hex: '08000000' },
      matrix_item_id: 'NPC-HOTPATCH-003',
    });
    assert.equal((await call(h, 'npc.getRuntimeMemory')).maxNpcs, 8);
    await h.runtime.hotpatchManager.rollback(memPatch, 'test_rollback');
    assert.equal((await call(h, 'npc.getRuntimeMemory')).maxNpcs, 16);

    const vtPatch = await applyTestPatch(h, {
      target: { kit: 'npc', slot: 'npc.behavior.dispatch' },
      patch_type: 'vtable',
      original: { pointer: 0x7ff600701000 },
      patched: { pointer: 0x7ff600701100 },
      matrix_item_id: 'NPC-HOTPATCH-004',
    });
    assert.equal((await call(h, 'npc.getState')).behaviorDispatch, 'alternate');
    await h.runtime.hotpatchManager.rollback(vtPatch, 'test_rollback');
    assert.equal((await call(h, 'npc.getState')).behaviorDispatch, 'default');

    const icPatch = await applyTestPatch(h, {
      target: { kit: 'npc', method: 'npc.getState' },
      patch_type: 'api_intercept',
      patched: { mode: 'tag', field: 'intercepted', value: 'npc-tag' },
      matrix_item_id: 'NPC-HOTPATCH-005',
    });
    assert.equal((await call(h, 'npc.getState')).intercepted, 'npc-tag');
    await h.runtime.hotpatchManager.rollback(icPatch, 'test_rollback');
    assert.equal((await call(h, 'npc.getState')).intercepted, undefined);
  });
});

test('permissions and missing write window deny NPC reads and writes', async () => {
  await withHarness(async (h) => {
    const reader = h.session({ permissions: ['npc.read'] });
    const read = await h.read(reader.session_id, 'npc.getState');
    assert.equal(read.ok, true);
    assert.equal(read.value.behaviorDispatch, 'default');
    assert.equal(read.resource_version, 1);
    await assert.rejects(
      () => h.write(reader.session_id, 'npc.spawnNpc', { model: 'm' }),
      (err) => err.code === ERROR_CODES.PERMISSION,
    );

    const writerNoWindow = h.session({ permissions: ['npc.read', 'npc.write'] });
    await assert.rejects(
      () => h.write(writerNoWindow.session_id, 'npc.spawnNpc', { model: 'm' }),
      (err) => err.code === ERROR_CODES.WRITE_WINDOW,
    );

    const writerOnly = h.session({ permissions: ['npc.write'] });
    await assert.rejects(
      () => h.read(writerOnly.session_id, 'npc.listNpcs'),
      (err) => err.code === ERROR_CODES.PERMISSION,
    );

    await h.withWrite(['npc'], async (ctx) => {
      const spawned = await h.write(ctx.session_id, 'npc.spawnNpc', { model: 'm' });
      assert.equal(spawned.ok, true);
      assert.equal(spawned.value.id, 'npc_1');
      const state = await h.read(ctx.session_id, 'npc.getState');
      assert.equal(state.value.stats.spawned, 1);
    });

    const after = await h.read(reader.session_id, 'npc.getState');
    assert.equal(after.value.order.length, 1);
  });
});
