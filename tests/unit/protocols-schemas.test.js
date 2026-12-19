import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ERROR_CODES } from '../../core/errors.js';
import {
  ARTIFACT_FIELDS,
  AUDIT_FIELDS,
  ENVELOPE_FIELDS,
  EVENT_FIELDS,
  PATCH_DESCRIPTOR_FIELDS,
  PATCH_STATE_VALUES,
  PROTO_REQUIRED_TOKENS,
  SNAPSHOT_FIELDS,
  TASK_DECLARATION_FIELDS,
  assertProtoFieldNames,
  decodePatchDescriptor,
  encodeArtifactMetadata,
  encodePatchDescriptor,
  makeEvent,
  normalizeCommandEnvelope,
  parseEventLine,
  serializeEventLine,
  validateArtifactMetadata,
} from '../../core/protocol/codec.js';
import { formatErrors, validateSchema } from '../../core/schema/validator.js';
import { Orchestrator } from '../../core/orchestrator/orchestrator.js';
import { EventBus } from '../../core/session/event-bus.js';
import { AuditLog } from '../../core/session/audit-log.js';
import { SnapshotStore } from '../../core/hotpatch/snapshot-store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));
const sorted = (arr) => [...arr].sort();
const isProtocolError = (err) => Boolean(err && err.code === ERROR_CODES.PROTOCOL);

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const ISO = '2026-12-20T10:00:00.000Z';

const samplePatch = {
  patch_id: 'pat_abc123',
  task_id: 'task_01',
  target: { kit: 'camera', key: 'maxPitchDeg' },
  patch_type: 'config_hot',
  original: { value: 80 },
  patched: { value: 60 },
  preconditions: [{ config: 'camera.maxPitchDeg', op: 'eq', value: 80 }],
  verification_plan: [{ type: 'custom', name: 'effect_ok' }],
  rollback_plan: { snapshot_scope: ['camera'] },
  resource_versions: { camera: 1 },
  created_at: ISO,
  hash: SHA_A,
  matrix_item_id: 'CAMERA-HOTPATCH-001',
  evidence_artifact_ids: ['art_a1b2c3d4'],
  state: 'PROPOSED',
};

const sampleArtifact = {
  artifact_id: 'art_a1b2c3d4',
  task_id: 'task_01',
  type: 'call_graph',
  schema_version: '1.0',
  resource_versions: { camera: 1 },
  created_at: ISO,
  hash: SHA_B,
  storage_uri: 'artifact://artifacts/call_graph-art_a1b2c3d4.json',
  size: 128,
  stored_size: 96,
  compression: 'gzip',
  retention: 'session',
  trace_id: null,
};

const sampleTask = {
  task_id: 'task_01',
  ai_id: 'observer-1',
  role: 'observer',
  priority: 5,
  deadline: null,
  read_resources: ['camera'],
  write_resources: [],
  dependencies: [],
  permissions: ['analysis.probe', 'artifact.write', 'artifact.read', 'camera.read'],
  patch_type: 'read_only_analysis',
  expected_artifacts: ['trace', 'event_sequence'],
  success_criteria: ['trace captures fov change'],
  failure_criteria: ['hash mismatch'],
  rollback_strategy: 'none',
  snapshot_scope: [],
  allow_state_change: false,
  disk_budget: { max_artifact_bytes: 524288, max_total_bytes: 2097152 },
};

const sampleMod = {
  id: 'com.example.demo',
  name: 'demo_mod',
  version: '1.0.0',
  api_version: '1.0',
  entry: 'scripts/main.vck',
  description: 'Demo mod for camera read',
  author: 'Lamio',
  kits: ['camera', 'phone'],
  permissions: ['camera.read', 'phone.read', 'artifact.read', 'artifact.write'],
  files: [
    { path: 'scripts/main.vck', kind: 'script', sha256: SHA_C },
    { path: 'resources/config.json', kind: 'resource' },
  ],
};

const samplePermissions = {
  kits: ['phone', 'camera'],
  permissions: ['phone.read', 'camera.read'],
};

function schemaFor(name) {
  return readJson(`sdk/schema/${name}`);
}

function assertSchemaValid(name, value, label = name) {
  const res = validateSchema(schemaFor(name), value);
  assert.equal(res.valid, true, `${label} should be valid: ${formatErrors(res.errors)}`);
}

function assertSchemaInvalid(name, value, label = name) {
  const res = validateSchema(schemaFor(name), value);
  assert.equal(res.valid, false, `${label} should be invalid`);
}

// ----------------------------------------------------------------- protocols
test('proto3 files exist and contain required services, RPCs, messages, enums and fields', () => {
  for (const [rel, spec] of Object.entries(PROTO_REQUIRED_TOKENS)) {
    assert.equal(existsSync(path.join(REPO_ROOT, rel)), true, `${rel} must exist`);
    const text = read(rel);
    assert.match(text, /syntax\s*=\s*"proto3"\s*;/, `${rel} must declare proto3`);
    assert.ok(text.includes(`package ${spec.package};`), `${rel} must declare package ${spec.package}`);

    if (spec.service) {
      assert.match(text, new RegExp(`service\\s+${spec.service}\\s*\\{`), `${rel} service`);
      for (const rpc of spec.rpcs) {
        assert.match(text, new RegExp(`rpc\\s+${rpc}\\s*\\(`), `${rel} rpc ${rpc}`);
      }
    }
    if (spec.messages) {
      for (const message of spec.messages) {
        assert.match(text, new RegExp(`message\\s+${message}\\s*\\{`), `${rel} message ${message}`);
      }
    }
    if (spec.enums) {
      for (const [enumName, values] of Object.entries(spec.enums)) {
        assert.match(text, new RegExp(`enum\\s+${enumName}\\s*\\{`), `${rel} enum ${enumName}`);
        for (const value of values) {
          assert.match(text, new RegExp(`\\b${value}\\s*=\\s*[0-9]+\\s*;`), `${rel} enum value ${value}`);
        }
      }
    }
    if (spec.fields) {
      assert.doesNotThrow(() => assertProtoFieldNames(text, spec.fields), `${rel} field tokens`);
    }
    if (spec.imports) {
      for (const imp of spec.imports) {
        assert.ok(text.includes(`import "${imp}";`), `${rel} import ${imp}`);
      }
    }
  }

  const orch = read('protocols/orchestrator.proto');
  for (const token of [
    'SubscribeEvents',
    'stream vicekit.events.Event',
    'vicekit.events.EventSubscribeRequest',
    'vicekit.hotpatch.PatchDescriptor',
    'protocols/events.proto',
    'protocols/hotpatch.proto',
    'Artifact',
    'PatchDecisionRequest',
    'RollbackRequest',
    'CommitCheckpoint',
  ]) {
    assert.ok(orch.includes(token), `orchestrator.proto should contain ${token}`);
  }
  assert.ok(orch.includes('ONE game process') || orch.includes('ONE Runtime Agent'), 'orchestrator invariants documented');

  const hotpatch = read('protocols/hotpatch.proto');
  for (const token of ['PatchState', 'PatchType', 'matrix_item_id', 'snapshot_id', 'rollback_reason', 'history', 'ExportLedgerRequest', 'ExportLedgerResponse']) {
    assert.ok(hotpatch.includes(token), `hotpatch.proto should contain ${token}`);
  }
  // Exactly 10 states and 7 patch types.
  assert.equal(PROTO_REQUIRED_TOKENS['protocols/hotpatch.proto'].enums.PatchState.length, 10);
  assert.equal(PROTO_REQUIRED_TOKENS['protocols/hotpatch.proto'].enums.PatchType.length, 7);

  const runtimeAgent = read('protocols/runtime-agent.proto');
  assert.ok(runtimeAgent.includes('vicekit.orchestrator.CommandEnvelope'), 'runtime-agent imports CommandEnvelope');
  assert.match(runtimeAgent, /full_memory[^\n]*ALWAYS REJECTED/i, 'full_memory documented as always rejected');
  assert.match(runtimeAgent, /full_dump[^\n]*ALWAYS REJECTED/i, 'full_dump documented as always rejected');
  for (const token of ['SessionAttachRequest', 'SessionAttachResponse', 'ProbeRegistration', 'HostCallRequest', 'HostCallResult', 'args_json', 'value_json', 'SnapshotMemoryRequest', 'RestoreMemoryRequest', 'RestoreMemoryResponse']) {
    assert.ok(runtimeAgent.includes(token), `runtime-agent.proto should contain ${token}`);
  }

  const events = read('protocols/events.proto');
  for (const token of ['EventSubscribeRequest', 'ProbeSample', 'AuditEntry', 'TaskEvent', 'ResourceUpdated', 'HotpatchEvent', 'ArtifactEvent']) {
    assert.ok(events.includes(token), `events.proto should contain ${token}`);
  }
  assert.ok(events.includes('append-only'), 'events.proto documents append-only audit');
});

test('assertProtoFieldNames reports missing tokens', () => {
  const text = 'message X { string alpha = 1; }';
  assert.equal(assertProtoFieldNames(text, ['alpha']), true);
  assert.throws(() => assertProtoFieldNames(text, ['alpha', 'beta']), isProtocolError);
  assert.throws(() => assertProtoFieldNames(null, ['alpha']), isProtocolError);
});

// -------------------------------------------------------------------- codec
test('normalizeCommandEnvelope applies CommandBus defaults and validates input', () => {
  const env = normalizeCommandEnvelope({
    method: 'camera.setFov',
    kit: 'camera',
    args: { fov: 90 },
    permissions: ['camera.write'],
    write_intent: true,
    read_version: 2,
    timeout_ms: 1000,
    priority: 3,
    task_id: 'task_01',
    session_id: 'sess_1',
    ai_id: 'builder-1',
    role: 'builder',
  });
  assert.equal(env.method, 'camera.setFov');
  assert.equal(env.kit, 'camera');
  assert.deepEqual(env.args, { fov: 90 });
  assert.deepEqual(env.resource_set, ['camera']);
  assert.deepEqual(env.permissions, ['camera.write']);
  assert.equal(env.write_intent, true);
  assert.equal(env.read_version, 2);
  assert.equal(env.timeout_ms, 1000);
  assert.equal(env.priority, 3);
  assert.equal(env.session_id, 'sess_1');
  assert.equal(env.task_id, 'task_01');
  assert.equal(env.ai_id, 'builder-1');
  assert.equal(env.role, 'builder');
  assert.match(env.command_id, /^cmd_/);
  assert.equal(env.idempotency_key, env.command_id);
  assert.match(env.trace_id, /^trc_/);
  assert.equal(env.disk_budget, null);
  assert.equal(env.write_window, null);
  assert.deepEqual(Object.keys(env).sort(), sorted(ENVELOPE_FIELDS));

  const min = normalizeCommandEnvelope({ method: 'camera.getState', permissions: ['camera.read'] });
  assert.equal(min.kit, 'camera');
  assert.deepEqual(min.resource_set, ['camera']);
  assert.equal(min.timeout_ms, 2000);
  assert.equal(min.priority, 5);
  assert.equal(min.write_intent, false);
  assert.deepEqual(min.args, {});
  assert.equal(min.ai_id, 'anonymous');
  assert.equal(min.role, 'script');
  assert.equal(min.session_id, null);
  assert.equal(min.task_id, null);
  assert.equal(min.patch_type, null);
  assert.equal(min.read_version, null);
  assert.equal(min.disk_budget, null);

  const who = normalizeCommandEnvelope({ method: 'runtime.ping', who: 'agent-9', permissions: [] });
  assert.equal(who.ai_id, 'agent-9');
  assert.equal(who.kit, 'runtime');

  const scoped = normalizeCommandEnvelope({ method: 'camera.setFov', kit: 'camera', resource_set: ['camera:ui'], permissions: [] });
  assert.deepEqual(scoped.resource_set, ['camera', 'camera:ui']);
  const already = normalizeCommandEnvelope({ method: 'camera.setFov', kit: 'camera', resource_set: ['camera', 'camera:ui'], permissions: [] });
  assert.deepEqual(already.resource_set, ['camera', 'camera:ui']);

  const invalid = [
    undefined,
    null,
    [],
    'x',
    {},
    { method: '' },
    { method: 123 },
    { method: 'camera.getState', permissions: 'camera.read' },
    { method: 'camera.getState', permissions: [42] },
    { method: 'camera.getState', resource_set: 'camera' },
    { method: 'camera.getState', resource_set: [1] },
    { method: 'camera.getState', timeout_ms: 0 },
    { method: 'camera.getState', timeout_ms: -5 },
    { method: 'camera.getState', timeout_ms: '100' },
    { method: 'camera.getState', write_intent: 'yes' },
    { method: 'camera.getState', args: [] },
    { method: 'camera.getState', read_version: '1' },
    { method: 'camera.getState', priority: '5' },
    { method: 'camera.getState', disk_budget: 'small' },
    { method: 'camera.getState', write_window: 12 },
  ];
  for (const bad of invalid) {
    assert.throws(() => normalizeCommandEnvelope(bad), isProtocolError, `should reject ${JSON.stringify(bad)}`);
  }
});

test('patch descriptor encode/decode roundtrip and validation', () => {
  assert.ok(Object.keys(samplePatch).every((key) => PATCH_DESCRIPTOR_FIELDS.includes(key)));

  const encoded = encodePatchDescriptor(samplePatch);
  assert.equal(typeof encoded, 'string');
  assert.deepEqual(JSON.parse(encoded), samplePatch);
  assert.deepEqual(decodePatchDescriptor(encoded), samplePatch);

  const { state: _ignored, ...withoutState } = samplePatch;
  assert.equal(decodePatchDescriptor(encodePatchDescriptor(withoutState)).state, 'DISCOVERED');

  for (const state of PATCH_STATE_VALUES) {
    const descriptor = { ...samplePatch, state };
    assert.deepEqual(decodePatchDescriptor(encodePatchDescriptor(descriptor)), descriptor);
  }

  // Optional manager lifecycle fields survive the roundtrip.
  const full = {
    ...samplePatch,
    state: 'SUCCEEDED',
    snapshot_id: 'snap_1234',
    approved_by: 'orchestrator',
    approved_at: ISO,
    applied_at: ISO,
    rolled_back_at: null,
    rollback_reason: null,
    failure: null,
    idempotency_key: 'camera:config_hot:CAMERA-HOTPATCH-001',
    disk_budget: { max_snapshot_bytes: 131072 },
    history: [{ state: 'DISCOVERED', at: ISO }],
    active: false,
    replay_blocked: true,
    resource_versions_after: { camera: 2 },
    idempotent_replays: 0,
  };
  assert.deepEqual(decodePatchDescriptor(encodePatchDescriptor(full)), full);

  const mutations = [
    (d) => delete d.hash,
    (d) => delete d.matrix_item_id,
    (d) => delete d.rollback_plan,
    (d) => delete d.verification_plan,
    (d) => delete d.evidence_artifact_ids,
    (d) => (d.matrix_item_id = 'CAMERA-1'),
    (d) => (d.matrix_item_id = 'RADIO-HOTPATCH-001'),
    (d) => (d.state = 'DONE'),
    (d) => (d.hash = 'abc'),
    (d) => (d.hash = 'A'.repeat(64)),
    (d) => (d.patch_type = 'native_hook'),
    (d) => (d.evidence_artifact_ids = []),
    (d) => (d.target = { kit: 'radio' }),
    (d) => (d.created_at = 'not-a-date'),
    (d) => (d.resource_versions = { camera: -1 }),
    (d) => (d.verification_plan = []),
  ];
  for (const mutate of mutations) {
    const copy = structuredClone(samplePatch);
    mutate(copy);
    assert.throws(() => encodePatchDescriptor(copy), isProtocolError, `encode should reject ${mutate.toString()}`);
  }
  assert.throws(() => decodePatchDescriptor('{bad'), isProtocolError);
  assert.throws(() => decodePatchDescriptor(''), isProtocolError);
  assert.throws(() => decodePatchDescriptor(JSON.stringify({ ...samplePatch, hash: null })), isProtocolError);
  assert.throws(() => encodePatchDescriptor(null), isProtocolError);
});

test('artifact metadata validation and encoding', () => {
  assert.deepEqual(Object.keys(sampleArtifact).sort(), sorted(ARTIFACT_FIELDS));
  assert.deepEqual(validateArtifactMetadata(sampleArtifact), sampleArtifact);
  assert.deepEqual(JSON.parse(encodeArtifactMetadata(sampleArtifact)), sampleArtifact);

  const nullTask = { ...sampleArtifact, task_id: null, trace_id: 'trc_1', compression: 'none' };
  assert.deepEqual(validateArtifactMetadata(nullTask), nullTask);

  const invalid = [
    { ...sampleArtifact, storage_uri: 'file:///C:/tmp/call_graph.json' },
    { ...sampleArtifact, storage_uri: '/abs/path/call_graph.json' },
    { ...sampleArtifact, storage_uri: 'artifact://' },
    { ...sampleArtifact, storage_uri: 'artifact://artifacts/../secret.json' },
    { ...sampleArtifact, hash: 'xyz' },
    { ...sampleArtifact, hash: 'G'.repeat(64) },
    { ...sampleArtifact, type: 'native_binary' },
    { ...sampleArtifact, size: -1 },
    { ...sampleArtifact, stored_size: 1.5 },
    { ...sampleArtifact, compression: 'br' },
    { ...sampleArtifact, artifact_id: 'art-123' },
    { ...sampleArtifact, retention: '' },
    { ...sampleArtifact, schema_version: 'v1' },
    { ...sampleArtifact, created_at: 'not-a-date' },
    { ...sampleArtifact, resource_versions: { camera: -1 } },
  ];
  for (const bad of invalid) {
    assert.throws(() => validateArtifactMetadata(bad), isProtocolError, `should reject ${JSON.stringify(bad).slice(0, 120)}`);
    assert.throws(() => encodeArtifactMetadata(bad), isProtocolError);
  }
  const missingTaskId = structuredClone(sampleArtifact);
  delete missingTaskId.task_id;
  assert.throws(() => validateArtifactMetadata(missingTaskId), isProtocolError);
  const missingTraceId = structuredClone(sampleArtifact);
  delete missingTraceId.trace_id;
  assert.throws(() => validateArtifactMetadata(missingTraceId), isProtocolError);
});

test('event factory and JSON-lines codec', () => {
  const event = makeEvent({
    topic: 'task.status',
    resource: 'orchestrator',
    version: 2,
    payload: { task_id: 'task_01', to: 'READY' },
    timestamp: ISO,
    trace_id: 'trc_1',
    event_id: 'evt_1',
    cursor: 5,
  });
  assert.deepEqual(Object.keys(event).sort(), sorted(EVENT_FIELDS));
  assert.deepEqual(event, {
    event_id: 'evt_1',
    topic: 'task.status',
    resource: 'orchestrator',
    version: 2,
    payload: { task_id: 'task_01', to: 'READY' },
    timestamp: ISO,
    trace_id: 'trc_1',
    cursor: 5,
  });

  const defaults = makeEvent({ topic: 'runtime.tick' });
  assert.match(defaults.event_id, /^evt_/);
  assert.equal(defaults.resource, 'runtime');
  assert.equal(defaults.version, 0);
  assert.equal(defaults.cursor, 0);
  assert.equal(defaults.trace_id, null);
  assert.deepEqual(defaults.payload, {});
  assert.ok(!Number.isNaN(Date.parse(defaults.timestamp)));

  const invalidEvents = [
    undefined,
    null,
    {},
    { topic: '' },
    { topic: 'x', resource: '' },
    { topic: 'x', version: -1 },
    { topic: 'x', version: 1.5 },
    { topic: 'x', payload: [] },
    { topic: 'x', timestamp: 'nope' },
    { topic: 'x', cursor: -1 },
    { topic: 'x', trace_id: 5 },
    { topic: 'x', event_id: '' },
  ];
  for (const bad of invalidEvents) {
    assert.throws(() => makeEvent(bad), isProtocolError, `should reject ${JSON.stringify(bad)}`);
  }

  const line = serializeEventLine(event);
  assert.ok(line.endsWith('\n'));
  assert.equal(line.trim().split('\n').length, 1);
  assert.deepEqual(parseEventLine(line), event);

  assert.throws(() => parseEventLine('not json'), isProtocolError);
  assert.throws(() => parseEventLine(''), isProtocolError);
  assert.throws(() => parseEventLine(JSON.stringify({ topic: 'only-topic' })), isProtocolError);
  assert.throws(() => parseEventLine(`${JSON.stringify(event)}\n${JSON.stringify(event)}`), isProtocolError);
  assert.throws(() => parseEventLine(JSON.stringify({ ...event, timestamp: 'bad' })), isProtocolError);
  assert.throws(() => serializeEventLine({ ...event, topic: '' }), isProtocolError);
  assert.throws(() => parseEventLine(42), isProtocolError);
});

test('field arrays match real core event/audit/snapshot objects and proto tokens', () => {
  const eventBus = new EventBus({ clock: () => new Date(ISO) });
  const event = eventBus.publish('task.status', { resource: 'orchestrator', version: 3, payload: { task_id: 'task_01' }, trace_id: 'trc_1' });
  assert.deepEqual(Object.keys(event).sort(), sorted(EVENT_FIELDS));

  const audit = new AuditLog({ clock: () => new Date(ISO) });
  const entry = audit.append({
    who: 'observer-1',
    role: 'observer',
    ai_id: 'observer-1',
    session_id: 'sess_1',
    task_id: 'task_01',
    resource: 'camera',
    action: 'command:camera.getState',
    permission: 'camera.read',
    result: 'ok',
    rollback_point: null,
    disk_bytes: 0,
    trace_id: 'trc_1',
    details: { command_id: 'cmd_1' },
  });
  assert.deepEqual(Object.keys(entry).sort(), sorted(AUDIT_FIELDS));

  const snapshots = new SnapshotStore({ clock: () => new Date(ISO) });
  const snapshot = snapshots.create({
    task_id: 'task_01',
    patch_id: 'pat_abc123',
    scope: ['camera'],
    resource_versions: { camera: 1 },
    payload: { resources: { camera: { state: {}, version: 1 } } },
  });
  assert.deepEqual(Object.keys(snapshot).sort(), sorted(SNAPSHOT_FIELDS));

  // Exported field arrays are all present in their proto files.
  assert.doesNotThrow(() => assertProtoFieldNames(read('protocols/events.proto'), [...EVENT_FIELDS, ...AUDIT_FIELDS]));
  assert.doesNotThrow(() => assertProtoFieldNames(read('protocols/orchestrator.proto'), [...ENVELOPE_FIELDS, ...TASK_DECLARATION_FIELDS]));
  assert.doesNotThrow(() => assertProtoFieldNames(read('protocols/hotpatch.proto'), [...PATCH_DESCRIPTOR_FIELDS, ...SNAPSHOT_FIELDS]));
});

// ------------------------------------------------------------------ schemas
test('mod.schema.json validates manifests and rejects invalid packages', () => {
  assertSchemaValid('mod.schema.json', sampleMod);
  assertSchemaValid('mod.schema.json', { ...sampleMod, author: { name: 'Lamio', email: 'lamio@example.com' }, resources: ['resources/config.json'] });

  const invalid = [
    { ...sampleMod, permissions: ['phone.fly'] },
    { ...sampleMod, permissions: ['camera.read', 'camera.read'] },
    { ...sampleMod, version: '1.0' },
    { ...sampleMod, version: 'v1.0.0' },
    { ...sampleMod, name: 'Demo_Mod' },
    { ...sampleMod, name: 'd' },
    { ...sampleMod, id: 'ab' },
    { ...sampleMod, id: 'Bad_ID' },
    { ...sampleMod, api_version: '2.0' },
    { ...sampleMod, entry: 'scripts/../escape.vck' },
    { ...sampleMod, entry: 'bin/main.vck' },
    { ...sampleMod, entry: 'scripts/main.lua' },
    { ...sampleMod, files: [] },
    { ...sampleMod, files: [{ path: 'scripts/main.vck', kind: 'native' }] },
    { ...sampleMod, files: [{ path: '../evil.vck', kind: 'script' }] },
    { ...sampleMod, files: [{ path: '/abs/main.vck', kind: 'script' }] },
    { ...sampleMod, files: [{ path: 'scripts/main.vck', kind: 'script', sha256: 'xyz' }] },
    { ...sampleMod, kits: [] },
    { ...sampleMod, kits: ['radio'] },
    { ...sampleMod, author: '' },
    { ...sampleMod, author: {} },
    { ...sampleMod, native_binary: true },
  ];
  for (const bad of invalid) {
    assertSchemaInvalid('mod.schema.json', bad, `mod invalid ${JSON.stringify(bad).slice(0, 100)}`);
  }
  const missingRequired = structuredClone(sampleMod);
  delete missingRequired.description;
  assertSchemaInvalid('mod.schema.json', missingRequired, 'mod missing description');
  // files uniqueness is enforced by loader; schema validates path/kind/sha individually
  const adminPerms = { ...sampleMod, permissions: ['analysis.probe', 'runtime.snapshot', 'hotpatch.apply'] };
  assertSchemaValid('mod.schema.json', adminPerms, 'known permissions accepted');
});

test('permissions.schema.json requires catalog permissions in an object', () => {
  assertSchemaValid('permissions.schema.json', samplePermissions);
  assertSchemaValid('permissions.schema.json', { permissions: ['analysis.probe'] });
  assertSchemaValid('permissions.schema.json', { kits: ['camera'], permissions: ['camera.read', 'camera.write', 'hotpatch.apply', 'runtime.snapshot'] });

  const invalid = [
    { permissions: ['phone.fly'] },
    { permissions: ['phone.read', 'phone.read'] },
    { permissions: ['*'] },
    { permissions: ['phone.*'] },
    { kits: ['camera'] },
    {},
    { permissions: ['phone.read'], extra: true },
    { kits: ['radio'], permissions: ['phone.read'] },
    { permissions: 'phone.read' },
  ];
  for (const bad of invalid) {
    assertSchemaInvalid('permissions.schema.json', bad, `permissions invalid ${JSON.stringify(bad)}`);
  }
});

test('task.schema.json validates declarations and aligns with Orchestrator.submit_task', () => {
  assertSchemaValid('task.schema.json', sampleTask);

  const taskSchema = schemaFor('task.schema.json');
  for (const field of TASK_DECLARATION_FIELDS) {
    assert.ok(field in taskSchema.properties, `task schema should describe TaskDeclaration field ${field}`);
  }
  const missingRequired = structuredClone(sampleTask);
  delete missingRequired.dependencies;
  assertSchemaValid('task.schema.json', missingRequired, 'optional fields may be omitted');

  // The exact schema-valid declaration is accepted by the real orchestrator.
  const orchestrator = new Orchestrator();
  const view = orchestrator.submit_task(sampleTask);
  assert.equal(view.task_id, sampleTask.task_id);
  assert.equal(view.status, 'READY');
  assert.equal(view.ai_id, sampleTask.ai_id);
  assert.equal(view.role, sampleTask.role);
  assert.equal(view.patch_type, sampleTask.patch_type);
  assert.equal(view.allow_state_change, false);
  assert.deepEqual(view.read_resources, sampleTask.read_resources);
  assert.deepEqual(view.write_resources, sampleTask.write_resources);
  assert.deepEqual(view.permissions, sampleTask.permissions);
  assert.deepEqual(view.expected_artifacts, sampleTask.expected_artifacts);
  assert.deepEqual(view.disk_budget, sampleTask.disk_budget);

  const requiredKeys = ['task_id', 'ai_id', 'role', 'read_resources', 'write_resources', 'permissions', 'patch_type', 'expected_artifacts', 'allow_state_change'];
  for (const key of requiredKeys) {
    const missing = structuredClone(sampleTask);
    delete missing[key];
    assertSchemaInvalid('task.schema.json', missing, `task missing ${key}`);
  }

  const invalid = [
    { ...sampleTask, role: 'hacker' },
    { ...sampleTask, priority: 0 },
    { ...sampleTask, priority: 11 },
    { ...sampleTask, priority: 5.5 },
    { ...sampleTask, patch_type: 'native_hook' },
    { ...sampleTask, permissions: ['Phone Read'] },
    { ...sampleTask, read_resources: ['Camera'] },
    { ...sampleTask, write_resources: ['camera:'] },
    { ...sampleTask, deadline: 'yesterday' },
    { ...sampleTask, expected_artifacts: ['native_binary'] },
    { ...sampleTask, allow_state_change: 'false' },
    { ...sampleTask, dependencies: ['bad id!'] },
    { ...sampleTask, disk_budget: { max_artifact_bytes: -1 } },
    { ...sampleTask, task_id: 'bad id!' },
    { ...sampleTask, extra: true },
  ];
  for (const bad of invalid) {
    assertSchemaInvalid('task.schema.json', bad, `task invalid ${JSON.stringify(bad).slice(0, 100)}`);
  }

  const writerTask = {
    ...sampleTask,
    task_id: 'task_02',
    role: 'builder',
    ai_id: 'builder-1',
    write_resources: ['camera'],
    patch_type: 'config_hot',
    expected_artifacts: ['hotpatch_evidence'],
    allow_state_change: true,
    deadline: '2026-12-31T00:00:00.000Z',
    dependencies: ['task_01'],
    snapshot_scope: ['camera'],
  };
  assertSchemaValid('task.schema.json', writerTask, 'builder task valid');
  const writerView = orchestrator.submit_task(writerTask);
  assert.equal(writerView.status, 'BLOCKED');
  assert.equal(writerView.allow_state_change, true);
});

test('patch.schema.json validates descriptors and rejects malformed fields', () => {
  assertSchemaValid('patch.schema.json', samplePatch);

  const schema = schemaFor('patch.schema.json');
  for (const state of schema.$defs.patchState.enum) {
    assertSchemaValid('patch.schema.json', { ...samplePatch, state }, `patch state ${state}`);
  }
  const full = {
    ...samplePatch,
    state: 'SUCCEEDED',
    snapshot_id: 'snap_1234',
    approved_by: 'orchestrator',
    approved_at: ISO,
    applied_at: ISO,
    rolled_back_at: null,
    rollback_reason: null,
    failure: null,
    verification: { at: ISO, passed: true, failures: [], metrics: {}, checks: {} },
    history: [{ state: 'DISCOVERED', at: ISO, trace_id: 'trc_1' }, { state: 'SUCCEEDED', at: ISO }],
    idempotency_key: 'camera:config_hot:CAMERA-HOTPATCH-001',
    disk_budget: { max_snapshot_bytes: 131072 },
    resource_versions_after: { camera: 2 },
    idempotent_replays: 0,
    active: false,
    replay_blocked: true,
    trace_id: 'trc_1',
    description: 'lower camera pitch cap',
  };
  assertSchemaValid('patch.schema.json', full, 'full manager-shaped descriptor valid');

  for (const key of schema.required) {
    const missing = structuredClone(samplePatch);
    delete missing[key];
    assertSchemaInvalid('patch.schema.json', missing, `patch missing ${key}`);
  }

  const invalid = [
    { ...samplePatch, target: { kit: 'radio' } },
    { ...samplePatch, target: { kit: 'camera', nativeFile: 'C:/x' } },
    { ...samplePatch, state: 'DONE' },
    { ...samplePatch, state: 'proposed' },
    { ...samplePatch, hash: 'zz' },
    { ...samplePatch, hash: 'A'.repeat(64) },
    { ...samplePatch, matrix_item_id: 'CAMERA-HOTPATCH-1' },
    { ...samplePatch, matrix_item_id: 'RADIO-HOTPATCH-001' },
    { ...samplePatch, evidence_artifact_ids: [] },
    { ...samplePatch, evidence_artifact_ids: ['not-an-artifact'] },
    { ...samplePatch, patch_type: 'native_hook' },
    { ...samplePatch, verification_plan: [] },
    { ...samplePatch, created_at: 'bad-date' },
    { ...samplePatch, resource_versions: { camera: '1' } },
    { ...samplePatch, idempotent_replays: -1 },
    { ...samplePatch, native_file: 'x.dll' },
  ];
  for (const bad of invalid) {
    assertSchemaInvalid('patch.schema.json', bad, `patch invalid ${JSON.stringify(bad).slice(0, 100)}`);
  }
});

test('artifact.schema.json validates artifact metadata and rejects malformed fields', () => {
  assertSchemaValid('artifact.schema.json', sampleArtifact);
  assertSchemaValid('artifact.schema.json', { ...sampleArtifact, task_id: null, trace_id: 'trc_1' }, 'nullable task/trace');
  assertSchemaValid('artifact.schema.json', { ...sampleArtifact, compression: 'none', stored_size: 128, size: 128 }, 'uncompressed');

  const schema = schemaFor('artifact.schema.json');
  for (const key of schema.required) {
    const missing = structuredClone(sampleArtifact);
    delete missing[key];
    assertSchemaInvalid('artifact.schema.json', missing, `artifact missing ${key}`);
  }

  const invalid = [
    { ...sampleArtifact, artifact_id: 'art-123' },
    { ...sampleArtifact, artifact_id: 'x1' },
    { ...sampleArtifact, task_id: 42 },
    { ...sampleArtifact, type: 'native_binary' },
    { ...sampleArtifact, schema_version: 'v1' },
    { ...sampleArtifact, resource_versions: { camera: -1 } },
    { ...sampleArtifact, created_at: 'bad-date' },
    { ...sampleArtifact, hash: 'ABCD' },
    { ...sampleArtifact, hash: 'G'.repeat(64) },
    { ...sampleArtifact, storage_uri: 'file:///C:/windows/system32/x.json' },
    { ...sampleArtifact, storage_uri: '/abs/path/x.json' },
    { ...sampleArtifact, storage_uri: 'artifact://' },
    { ...sampleArtifact, storage_uri: 'artifact://artifacts/../secret.json' },
    { ...sampleArtifact, size: -1 },
    { ...sampleArtifact, stored_size: 1.5 },
    { ...sampleArtifact, compression: 'br' },
    { ...sampleArtifact, retention: '' },
    { ...sampleArtifact, trace_id: 5 },
    { ...sampleArtifact, storedName: 'call_graph-art_a1b2c3d4.json' },
  ];
  for (const bad of invalid) {
    assertSchemaInvalid('artifact.schema.json', bad, `artifact invalid ${JSON.stringify(bad).slice(0, 100)}`);
  }
});

// -------------------------------------------------------------------- agents
test('agent role definitions and READMEs are complete and consistent', () => {
  const roles = ['planner', 'observer', 'analyzer', 'builder', 'verifier', 'reviewer'];
  const requiredKeys = ['role', 'display_name', 'mission', 'permissions', 'can_write_game_state', 'default_patch_types', 'inputs', 'outputs', 'protocol_methods', 'forbidden_actions', 'state_machine', 'example_prompt'];
  const expectedPermissions = {
    planner: ['orchestrator.submit', 'orchestrator.control', 'artifact.read'],
    observer: ['analysis.probe', 'artifact.write', 'artifact.read', 'phone.read', 'camera.read', 'vehicle.read', 'texture.read', 'character.read', 'npc.read'],
    analyzer: ['artifact.read', 'artifact.write', 'analysis.probe'],
    builder: ['hotpatch.apply', 'artifact.read', 'artifact.write'],
    verifier: ['hotpatch.verify', 'hotpatch.rollback', 'artifact.read', 'artifact.write'],
    reviewer: ['artifact.read', 'hotpatch.rollback'],
  };
  const roleDefs = {};
  for (const role of roles) {
    const def = readJson(`agents/${role}/role.json`);
    roleDefs[role] = def;
    assert.equal(def.role, role);
    for (const key of requiredKeys) {
      assert.ok(key in def, `${role}/role.json missing ${key}`);
    }
    assert.equal(typeof def.display_name, 'string');
    assert.ok(def.mission.length > 20);
    assert.deepEqual(def.permissions, expectedPermissions[role], `${role} permissions`);
    assert.equal(def.can_write_game_state, role === 'builder', `${role} can_write_game_state`);
    assert.ok(Array.isArray(def.default_patch_types));
    assert.ok(Array.isArray(def.inputs) && def.inputs.length > 0);
    assert.ok(Array.isArray(def.outputs) && def.outputs.length > 0);
    assert.ok(Array.isArray(def.protocol_methods) && def.protocol_methods.length > 0);
    assert.ok(Array.isArray(def.forbidden_actions) && def.forbidden_actions.length > 0);
    assert.ok(def.state_machine && Array.isArray(def.state_machine.states));
    assert.ok(def.example_prompt.length > 10);

    const readme = read(`agents/${role}/README.md`);
    assert.match(readme, /SA-1/, `${role} README maps SA-1`);
    assert.match(readme, /SA-2/, `${role} README maps SA-2`);
    assert.match(readme, /SA-3/, `${role} README maps SA-3`);
    assert.match(readme, /SA-4/, `${role} README maps SA-4`);
    assert.match(readme, /rollback/i, `${role} README documents rollback behavior`);
    assert.match(readme, /Handoff contract/i, `${role} README documents handoff`);
  }

  assert.ok(roleDefs.planner.protocol_methods.includes('Orchestrator.SubmitTask'));
  assert.ok(roleDefs.observer.protocol_methods.includes('RuntimeAgent.ExecuteRead'));
  assert.ok(roleDefs.observer.forbidden_actions.includes('execute_write'));
  assert.ok(roleDefs.builder.protocol_methods.includes('Orchestrator.RequestWriteWindow'));
  assert.ok(roleDefs.builder.protocol_methods.includes('RuntimeAgent.ApplyHotpatch'));
  assert.ok(roleDefs.verifier.protocol_methods.includes('RuntimeAgent.VerifyHotpatch'));
  assert.ok(roleDefs.verifier.protocol_methods.includes('RuntimeAgent.RevertHotpatch'));
  assert.ok(roleDefs.reviewer.forbidden_actions.includes('execute_write'));
  assert.ok(roleDefs.reviewer.forbidden_actions.includes('apply_hotpatch'));
  assert.ok(roleDefs.reviewer.forbidden_actions.includes('request_write_window'));
  for (const role of roles) {
    assert.equal(roleDefs[role].protocol_methods.includes('RuntimeAgent.ApplyHotpatch'), role === 'builder', `${role} ApplyHotpatch gating`);
  }
});
