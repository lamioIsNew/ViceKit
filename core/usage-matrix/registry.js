import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { validateSchema, formatErrors } from '../schema/validator.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const MATRIX_DIR = path.join(REPO_ROOT, 'docs', 'usage-matrix');
export const MATRIX_SCHEMA_PATH = path.join(REPO_ROOT, 'sdk', 'schema', 'usage-matrix.schema.json');

export const MATRIX_KITS = Object.freeze(['phone', 'camera', 'vehicle', 'texture', 'character', 'npc', 'map', 'game']);
export const MATRIX_PRIORITIES = Object.freeze(['P0', 'P1', 'P2']);
export const MATRIX_STATUSES = Object.freeze(['automated', 'manual', 'uncovered']);

const PREFIX = { phone: 'PHONE', camera: 'CAMERA', vehicle: 'VEHICLE', texture: 'TEXTURE', character: 'CHARACTER', npc: 'NPC', map: 'MAP', game: 'GAME' };

export const MATRIX_DIMENSIONS = Object.freeze([
  'normal', 'boundary', 'exception', 'concurrency', 'timing', 'permission', 'sandbox', 'hotpatch', 'rollback',
  'performance', 'resource', 'disk', 'compatibility', 'input', 'resolution_dpi', 'localization', 'accessibility', 'version',
  'ui_state', 'rendering', 'lifecycle', 'state_machine', 'physics', 'pathfinding', 'relationship', 'streaming', 'platform', 'security', 'recovery',
]);

export function validateMatrixItem(item, schema, index = -1) {
  const errors = [];
  const res = validateSchema(schema, item);
  if (!res.valid) errors.push(...res.errors.map((e) => `${e.path} ${e.message}`));
  if (item && typeof item === 'object') {
    const prefix = PREFIX[item.kit];
    if (prefix && !String(item.id ?? '').startsWith(`${prefix}-`)) errors.push(`$.id item id must start with ${prefix}- for kit ${item.kit}`);
    if (item.coverage_status === 'automated' && item.priority !== 'P2' && (!item.test_ids || item.test_ids.length === 0)) errors.push('P0/P1 automated item requires test_ids');
    if (item.coverage_status === 'manual' && (!Array.isArray(item.manual_steps) || item.manual_steps.length === 0)) errors.push('manual item requires manual_steps');
    if (item.coverage_status === 'uncovered' && !item.uncovered_reason) errors.push('uncovered item requires uncovered_reason');
    // Process/session-level hotpatch items (e.g. restart persistence) may legitimately have no single API target.
  }
  return errors.map((e) => `item[${index}] ${item?.id ?? '?'}: ${e}`);
}

export function loadMatrixFile(filePath, { schema = null } = {}) {
  const schemaObj = schema ?? JSON.parse(fs.readFileSync(MATRIX_SCHEMA_PATH, 'utf8'));
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new ViceKitError(ERROR_CODES.MATRIX, `cannot parse matrix file ${path.basename(filePath)}: ${err.message}`);
  }
  const errors = [];
  if (!doc || typeof doc !== 'object') errors.push('matrix file must be a JSON object');
  if (!MATRIX_KITS.includes(doc?.kit)) errors.push(`invalid kit: ${doc?.kit}`);
  if (!Array.isArray(doc?.items)) errors.push('items must be an array');
  const items = Array.isArray(doc?.items) ? doc.items : [];
  if (Array.isArray(doc?.items)) doc.items.forEach((item, i) => errors.push(...validateMatrixItem(item, schemaObj, i)));
  const seen = new Set();
  for (const item of items) {
    if (item && seen.has(item.id)) errors.push(`duplicate matrix item id: ${item.id}`);
    if (item) seen.add(item.id);
  }
  if (errors.length > 0) {
    throw new ViceKitError(ERROR_CODES.MATRIX, `matrix ${path.basename(filePath)} is invalid: ${errors.slice(0, 5).join('; ')}`, { errors });
  }
  return { ...doc, file: filePath };
}

/**
 * Registry of all kit usage matrices. HotpatchManager can use it to ensure a
 * patch references a real matrix item from the same kit.
 */
export class UsageMatrixRegistry {
  constructor({ dir = MATRIX_DIR, schemaPath = MATRIX_SCHEMA_PATH, allowMissing = false } = {}) {
    this.dir = dir;
    this.schemaPath = schemaPath;
    this.allowMissing = allowMissing;
    this.items = new Map();
    this.docs = new Map();
    this.errors = [];
    this.load();
  }

  load() {
    this.items.clear();
    this.docs.clear();
    this.errors = [];
    const schema = JSON.parse(fs.readFileSync(this.schemaPath, 'utf8'));
    for (const kit of MATRIX_KITS) {
      const file = path.join(this.dir, `${kit}.json`);
      if (!fs.existsSync(file)) {
        if (this.allowMissing) continue;
        this.errors.push(`missing matrix file: docs/usage-matrix/${kit}.json`);
        continue;
      }
      try {
        const doc = loadMatrixFile(file, { schema });
        if (doc.kit !== kit) {
          this.errors.push(`${kit}.json declares kit '${doc.kit}'`);
          continue;
        }
        this.docs.set(kit, doc);
        for (const item of doc.items) {
          if (this.items.has(item.id)) {
            this.errors.push(`duplicate matrix item across kits: ${item.id}`);
            continue;
          }
          this.items.set(item.id, item);
        }
      } catch (err) {
        this.errors.push(err.message);
      }
    }
    return this;
  }

  assertValid() {
    if (this.errors.length > 0) {
      throw new ViceKitError(ERROR_CODES.MATRIX, `usage matrix validation failed: ${this.errors.slice(0, 5).join('; ')}`, { errors: this.errors });
    }
    return true;
  }

  has(id) {
    return this.items.has(id);
  }

  get(id) {
    const item = this.items.get(id);
    if (!item) throw new ViceKitError(ERROR_CODES.MATRIX, `matrix item not found: ${id}`);
    return item;
  }

  list({ kit = null, priority = null, status = null, dimension = null } = {}) {
    return [...this.items.values()].filter(
      (i) => (kit === null || i.kit === kit) && (priority === null || i.priority === priority) && (status === null || i.coverage_status === status) && (dimension === null || i.dimension === dimension),
    );
  }

  kits() {
    return [...this.docs.keys()];
  }
}

let defaultRegistry = null;
/** Cached registry of the repository's usage matrices (used by GameRuntime for patch validation). */
export function getDefaultMatrixRegistry() {
  if (!defaultRegistry) defaultRegistry = new UsageMatrixRegistry();
  return defaultRegistry;
}

export function summarizeMatrix(items) {
  const out = {
    total: items.length,
    by_status: Object.fromEntries(MATRIX_STATUSES.map((s) => [s, 0])),
    by_priority: Object.fromEntries(MATRIX_PRIORITIES.map((p) => [p, 0])),
    by_priority_status: Object.fromEntries(MATRIX_PRIORITIES.map((p) => [p, Object.fromEntries(MATRIX_STATUSES.map((s) => [s, 0]))])),
    by_dimension: {},
    by_kit: {},
  };
  for (const item of items) {
    out.by_status[item.coverage_status] = (out.by_status[item.coverage_status] ?? 0) + 1;
    out.by_priority[item.priority] = (out.by_priority[item.priority] ?? 0) + 1;
    out.by_priority_status[item.priority][item.coverage_status] += 1;
    out.by_dimension[item.dimension] ??= { total: 0, automated: 0, manual: 0, uncovered: 0 };
    out.by_dimension[item.dimension].total += 1;
    out.by_dimension[item.dimension][item.coverage_status] += 1;
    out.by_kit[item.kit] ??= { total: 0, automated: 0, manual: 0, uncovered: 0, p0: 0, p1: 0, p2: 0 };
    out.by_kit[item.kit].total += 1;
    out.by_kit[item.kit][item.coverage_status] += 1;
    out.by_kit[item.kit][item.priority.toLowerCase()] += 1;
  }
  return out;
}

export { formatErrors };
