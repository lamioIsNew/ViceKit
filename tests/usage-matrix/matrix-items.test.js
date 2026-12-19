import test from 'node:test';
import { UsageMatrixRegistry, MATRIX_KITS } from '../../core/usage-matrix/registry.js';
import { runAutomation } from '../helpers/matrix-cases.js';

const registry = new UsageMatrixRegistry();
const startupErrors = [...registry.errors];
const automatedItems = startupErrors.length === 0 ? registry.list({ status: 'automated' }) : [];

test('usage-matrix registry loads and validates all six kits', () => {
  if (startupErrors.length > 0) throw new Error(`matrix registry errors:\n${startupErrors.join('\n')}`);
  for (const kit of MATRIX_KITS) {
    const count = registry.list({ kit }).length;
    if (count === 0) throw new Error(`kit ${kit} has no matrix items`);
  }
});

const matrixRegistry = {
  has: (id) => registry.has(id),
  get: (id) => registry.get(id),
};

for (const item of automatedItems) {
  test(`${item.id} ${item.scenario}`, async () => {
    if (!item.automation) throw new Error(`automated item ${item.id} lacks automation spec`);
    if (!Array.isArray(item.test_ids) || !item.test_ids.includes(`matrix:${item.id}`)) {
      throw new Error(`automated item ${item.id} must map test_ids ["matrix:${item.id}"]`);
    }
    await runAutomation(item, item.automation, { matrixRegistry });
  });
}
