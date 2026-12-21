import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { UsageMatrixRegistry, MATRIX_KITS, REPO_ROOT, summarizeMatrix } from '../../core/usage-matrix/registry.js';
import { apiCoverageCheck } from '../../tools/usage-matrix/validate.js';

const registry = new UsageMatrixRegistry();
const summary = summarizeMatrix(registry.list());

test('all kit matrices exist and pass JSON Schema + semantic validation', () => {
  assert.deepEqual(registry.errors, []);
  assert.deepEqual(registry.kits().sort(), [...MATRIX_KITS].sort());
});

test('P0/P1 items are never uncovered and have automated tests or explicit manual steps', () => {
  for (const item of registry.list()) {
    if (item.priority === 'P0' || item.priority === 'P1') {
      assert.notEqual(item.coverage_status, 'uncovered', `${item.id} is ${item.priority} but uncovered`);
      if (item.coverage_status === 'manual') {
        assert.ok(Array.isArray(item.manual_steps) && item.manual_steps.length > 0, `${item.id} manual item needs manual_steps`);
        assert.ok(item.test_ids.length > 0, `${item.id} manual item needs test_ids (manual:<ID>)`);
      }
      if (item.coverage_status === 'automated') {
        assert.ok(item.automation, `${item.id} automated item needs automation`);
        assert.ok(item.test_ids.includes(`matrix:${item.id}`), `${item.id} needs test_ids ["matrix:${item.id}"]`);
      }
    }
    if (item.coverage_status === 'uncovered') {
      assert.ok(item.uncovered_reason && item.uncovered_reason.length > 5, `${item.id} uncovered item needs uncovered_reason`);
    }
  }
});

test('every public kit API is mapped to at least one matrix item', async () => {
  const api = await apiCoverageCheck(registry);
  assert.deepEqual(api.missing, [], `unmapped public APIs: ${JSON.stringify(api.missing)}`);
  for (const kit of MATRIX_KITS) assert.ok((api.totalApis[kit] ?? 0) >= 10, `kit ${kit} should expose a real API surface`);
});

test('each kit has exhaustive volume and dimension spread', () => {
  const minimums = { phone: 110, camera: 70, vehicle: 70, texture: 70, character: 70, npc: 70, map: 70, game: 70 };
  for (const kit of MATRIX_KITS) {
    const items = registry.list({ kit });
    assert.ok(items.length >= minimums[kit], `${kit} has ${items.length} items, expected >= ${minimums[kit]}`);
    const dims = new Set(items.map((i) => i.dimension));
    for (const required of ['normal', 'boundary', 'exception', 'permission', 'sandbox', 'hotpatch', 'rollback', 'compatibility', 'performance', 'resource', 'disk', 'version']) {
      assert.ok(dims.has(required), `${kit} matrix is missing dimension '${required}'`);
    }
    const auto = items.filter((i) => i.coverage_status === 'automated').length;
    assert.ok(auto / items.length >= 0.6, `${kit} automated ratio ${(auto / items.length * 100).toFixed(1)}% is below 60%`);
    assert.ok(items.some((i) => i.coverage_status === 'uncovered'), `${kit} must explicitly list uncovered items (no 100% claims)`);
  }
});

test('hotpatch matrix items reference existing hotpatch candidates and write windows', () => {
  const hp = registry.list().filter((i) => i.hotpatch === true);
  assert.ok(hp.length >= 25, `expected at least 25 hotpatch matrix items, got ${hp.length}`);
  for (const item of hp) {
    if (item.coverage_status === 'automated') {
      assert.equal(item.requires_write_window, true, `${item.id} automated hotpatch item must require a write window`);
      assert.equal(item.automation.case, 'hotpatch_cycle', `${item.id} automated hotpatch item should use hotpatch_cycle`);
    }
    // Process/session-level items (e.g. cross-restart persistence) may be uncovered/manual without a write window.
    if (item.coverage_status === 'manual') {
      assert.ok(Array.isArray(item.manual_steps) && item.manual_steps.length > 0, `${item.id} manual hotpatch item needs manual_steps`);
    }
  }
});

test('human-readable matrix docs exist for every kit and mention uncovered items and residual risk', () => {
  for (const kit of MATRIX_KITS) {
    const file = path.join(REPO_ROOT, 'docs', 'usage-matrix', `${kit}.md`);
    assert.ok(fs.existsSync(file), `missing docs/usage-matrix/${kit}.md`);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(/uncovered/i.test(text), `${kit}.md must document uncovered items`);
    assert.ok(/residual risk|残余风险/i.test(text), `${kit}.md must document residual risks`);
    assert.ok(text.includes(kit.toUpperCase()), `${kit}.md should reference matrix IDs`);
  }
});

test('summary is non-trivial and does not claim complete coverage', () => {
  assert.ok(summary.total >= 450, `total items ${summary.total}`);
  assert.ok(summary.by_status.automated > summary.by_status.uncovered);
  assert.ok(summary.by_status.uncovered > 0);
  assert.ok(summary.by_status.manual > 0);
});
