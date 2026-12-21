import { ViceKitError, ERROR_CODES } from '../errors.js';
import { shortId } from '../util.js';

/**
 * Dependency-free JSON-lines codec and light validators for the ViceKit wire
 * contracts in protocols/*.proto and sdk/schema/*.schema.json.
 *
 * All field names are snake_case and match the Node reference implementation
 * (CommandBus, Orchestrator, HotpatchManager, ArtifactStore, EventBus,
 * AuditLog, SnapshotStore). Invalid input throws ViceKitError with
 * ERROR_CODES.PROTOCOL.
 */

export const KIT_NAMES = Object.freeze(['phone', 'camera', 'vehicle', 'texture', 'character', 'npc', 'map', 'game']);

export const ARTIFACT_TYPE_VALUES = Object.freeze([
  'call_graph',
  'hot_paths',
  'state_machine',
  'event_sequence',
  'performance_metrics',
  'diff_report',
  'patch_description',
  'repro_steps',
  'trace',
  'baseline',
  'checkpoint',
  'hotpatch_evidence',
  'coverage_report',
  'other',
]);

export const PATCH_STATE_VALUES = Object.freeze([
  'DISCOVERED',
  'ANALYZED',
  'PROPOSED',
  'APPROVED',
  'SNAPSHOTTED',
  'APPLIED',
  'VERIFYING',
  'SUCCEEDED',
  'ROLLED_BACK',
  'FAILED',
]);

export const PATCH_TYPE_VALUES = Object.freeze([
  'read_only_analysis',
  'function_hook',
  'memory_bytes',
  'vtable',
  'api_intercept',
  'script_inject',
  'config_hot',
]);

export const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const ARTIFACT_ID_PATTERN = /^art_[a-z0-9]+$/;
export const MATRIX_ITEM_PATTERN = /^(PHONE|CAMERA|VEHICLE|TEXTURE|CHARACTER|NPC|MAP|GAME)-[A-Z]+-[0-9]{3}$/;

// Field lists mirroring the concrete objects created by the reference code.
export const ENVELOPE_FIELDS = Object.freeze([
  'session_id',
  'task_id',
  'ai_id',
  'role',
  'command_id',
  'idempotency_key',
  'method',
  'kit',
  'args',
  'resource_set',
  'read_version',
  'write_intent',
  'patch_type',
  'timeout_ms',
  'priority',
  'permissions',
  'trace_id',
  'disk_budget',
  'write_window',
]);

export const TASK_DECLARATION_FIELDS = Object.freeze([
  'task_id',
  'ai_id',
  'role',
  'priority',
  'deadline',
  'read_resources',
  'write_resources',
  'dependencies',
  'permissions',
  'patch_type',
  'expected_artifacts',
  'success_criteria',
  'failure_criteria',
  'rollback_strategy',
  'snapshot_scope',
  'allow_state_change',
  'disk_budget',
  'trace_id',
]);

export const PATCH_DESCRIPTOR_FIELDS = Object.freeze([
  'patch_id',
  'task_id',
  'target',
  'patch_type',
  'original',
  'patched',
  'original_bytes',
  'patched_bytes',
  'original_pointer',
  'patched_pointer',
  'preconditions',
  'verification_plan',
  'rollback_plan',
  'resource_versions',
  'created_at',
  'hash',
  'matrix_item_id',
  'evidence_artifact_ids',
  'idempotency_key',
  'disk_budget',
  'state',
  'snapshot_id',
  'approved_by',
  'approved_at',
  'applied_at',
  'rolled_back_at',
  'rollback_reason',
  'failure',
  'history',
  'updated_at',
  'trace_id',
  'description',
  'proposed_by',
  'proposed_at',
  'approval_note',
  'applied_hash',
  'verified_at',
  'verification',
  'idempotent_replays',
  'resource_versions_after',
  'imported_from_session',
  'active',
  'replay_blocked',
]);

export const ARTIFACT_FIELDS = Object.freeze([
  'artifact_id',
  'task_id',
  'type',
  'schema_version',
  'resource_versions',
  'created_at',
  'hash',
  'storage_uri',
  'size',
  'stored_size',
  'compression',
  'retention',
  'trace_id',
]);

export const EVENT_FIELDS = Object.freeze([
  'event_id',
  'topic',
  'resource',
  'version',
  'payload',
  'timestamp',
  'trace_id',
  'cursor',
]);

export const AUDIT_FIELDS = Object.freeze([
  'audit_id',
  'who',
  'role',
  'ai_id',
  'session_id',
  'task_id',
  'when',
  'resource',
  'action',
  'permission',
  'result',
  'rollback_point',
  'disk_bytes',
  'trace_id',
  'details',
]);

export const SNAPSHOT_FIELDS = Object.freeze([
  'snapshot_id',
  'task_id',
  'patch_id',
  'scope',
  'resource_versions',
  'created_at',
  'reason',
  'restore_semantics',
  'persisted',
  'size',
  'stored_size',
  'sha256',
  'storage_uri',
]);

// Required wire tokens per .proto file, consumed by unit tests.
export const PROTO_REQUIRED_TOKENS = Object.freeze({
  'protocols/events.proto': {
    package: 'vicekit.events',
    messages: ['Event', 'TaskEvent', 'ResourceUpdated', 'HotpatchEvent', 'ProbeSample', 'ArtifactEvent', 'AuditEntry', 'EventSubscribeRequest'],
    fields: [...EVENT_FIELDS, ...AUDIT_FIELDS],
  },
  'protocols/hotpatch.proto': {
    package: 'vicekit.hotpatch',
    enums: {
      PatchState: PATCH_STATE_VALUES,
      PatchType: ['READ_ONLY_ANALYSIS', 'FUNCTION_HOOK', 'MEMORY_BYTES', 'VTABLE', 'API_INTERCEPT', 'SCRIPT_INJECT', 'CONFIG_HOT'],
    },
    messages: [
      'PatchTarget',
      'PatchHistoryEntry',
      'PatchDescriptor',
      'Snapshot',
      'DiscoverPatchRequest',
      'AnalyzePatchRequest',
      'ProposePatchRequest',
      'ApplyPatchRequest',
      'VerifyPatchRequest',
      'RollbackPatchRequest',
      'ExportLedgerRequest',
      'ExportLedgerResponse',
    ],
    fields: [...PATCH_DESCRIPTOR_FIELDS, ...SNAPSHOT_FIELDS],
  },
  'protocols/orchestrator.proto': {
    package: 'vicekit.orchestrator',
    service: 'Orchestrator',
    rpcs: [
      'SubmitTask',
      'CancelTask',
      'GetStatus',
      'SubscribeEvents',
      'AcquireLease',
      'ReleaseLease',
      'HeartbeatLease',
      'RequestWriteWindow',
      'ReleaseWriteWindow',
      'CommitCheckpoint',
      'Rollback',
      'ApprovePatch',
      'RejectPatch',
      'ConsumeArtifact',
      'StartTask',
      'CompleteTask',
      'FailTask',
    ],
    enums: { TaskStatus: ['BLOCKED', 'READY', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'] },
    messages: [
      'CommandEnvelope',
      'TaskDeclaration',
      'TaskView',
      'Lease',
      'WriteWindow',
      'Checkpoint',
      'StatusRequest',
      'StatusResponse',
      'LeaseRequest',
      'LeaseResponse',
      'WriteWindowRequest',
      'RollbackRequest',
      'PatchDecisionRequest',
      'Artifact',
    ],
    fields: [...ENVELOPE_FIELDS, ...TASK_DECLARATION_FIELDS],
  },
  'protocols/runtime-agent.proto': {
    package: 'vicekit.runtime',
    service: 'RuntimeAgent',
    rpcs: [
      'AttachSession',
      'DetachSession',
      'RegisterProbe',
      'UnregisterProbe',
      'ReadState',
      'ExecuteRead',
      'ExecuteWrite',
      'ApplyHotpatch',
      'VerifyHotpatch',
      'RevertHotpatch',
      'SnapshotMemory',
      'RestoreMemory',
    ],
    messages: [
      'SessionAttachRequest',
      'SessionAttachResponse',
      'ProbeRegistration',
      'ReadStateRequest',
      'ReadStateResponse',
      'ExecuteReadRequest',
      'ExecuteReadResponse',
      'ExecuteWriteRequest',
      'ExecuteWriteResponse',
      'ApplyHotpatchRequest',
      'ApplyHotpatchResponse',
      'VerifyHotpatchRequest',
      'VerifyHotpatchResponse',
      'RevertHotpatchRequest',
      'RevertHotpatchResponse',
      'SnapshotMemoryRequest',
      'SnapshotMemoryResponse',
      'RestoreMemoryRequest',
      'RestoreMemoryResponse',
      'HostCallRequest',
      'HostCallResult',
    ],
    fields: ['full_memory', 'full_dump', 'seq', 'method', 'args_json', 'ok', 'value_json', 'error'],
    imports: ['protocols/orchestrator.proto', 'protocols/hotpatch.proto'],
  },
});

function fail(message, details = {}) {
  throw new ViceKitError(ERROR_CODES.PROTOCOL, message, details);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function clone(value) {
  return structuredClone(value);
}

function isStringArray(value) {
  if (!Array.isArray(value)) return false;
  return value.every((item) => typeof item === 'string' && item.length > 0);
}

// ------------------------------------------------------------ command envelope
export function normalizeCommandEnvelope(envelope) {
  if (!isPlainObject(envelope)) fail('command envelope must be an object');
  const method = envelope.method;
  if (typeof method !== 'string' || method.trim().length === 0) {
    fail('command envelope requires a non-empty method string');
  }

  let kit = envelope.kit;
  if (kit !== undefined && kit !== null && typeof kit !== 'string') {
    fail('command envelope kit must be a string when provided');
  }
  if (typeof kit !== 'string' || kit.length === 0) {
    kit = method.includes('.') ? method.slice(0, method.indexOf('.')) : null;
  }

  if (envelope.permissions !== undefined && envelope.permissions !== null && !Array.isArray(envelope.permissions)) {
    fail('command envelope permissions must be an array');
  }
  const permissions = Array.isArray(envelope.permissions) ? [...envelope.permissions] : [];
  if (!permissions.every((p) => typeof p === 'string' && p.length > 0)) {
    fail('command envelope permissions must be non-empty strings');
  }

  if (envelope.resource_set !== undefined && envelope.resource_set !== null && !Array.isArray(envelope.resource_set)) {
    fail('command envelope resource_set must be an array');
  }
  let resourceSet;
  if (Array.isArray(envelope.resource_set) && envelope.resource_set.length > 0) {
    if (!isStringArray(envelope.resource_set)) fail('command envelope resource_set must contain non-empty strings');
    resourceSet = [...envelope.resource_set];
  } else {
    resourceSet = [];
  }
  if (kit !== null) {
    if (resourceSet.length === 0) resourceSet = [kit];
    else if (!resourceSet.includes(kit)) resourceSet = [kit, ...resourceSet];
  }

  if (envelope.timeout_ms !== undefined && envelope.timeout_ms !== null) {
    if (typeof envelope.timeout_ms !== 'number' || !Number.isFinite(envelope.timeout_ms) || envelope.timeout_ms <= 0) {
      fail('command envelope timeout_ms must be a positive number');
    }
  }
  const timeoutMs = envelope.timeout_ms ?? 2000;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    fail('command envelope timeout_ms must be a positive number');
  }

  if (envelope.write_intent !== undefined && envelope.write_intent !== null && typeof envelope.write_intent !== 'boolean') {
    fail('command envelope write_intent must be a boolean');
  }

  if (envelope.args !== undefined && envelope.args !== null && !isPlainObject(envelope.args)) {
    fail('command envelope args must be an object');
  }

  if (envelope.read_version !== undefined && envelope.read_version !== null) {
    const rv = envelope.read_version;
    const scalarOk = typeof rv === 'number' && Number.isFinite(rv);
    const mapOk = isPlainObject(rv) && Object.values(rv).every((v) => typeof v === 'number' && Number.isFinite(v));
    if (!scalarOk && !mapOk) fail('command envelope read_version must be null, a number, or a version map');
  }

  if (envelope.patch_type !== undefined && envelope.patch_type !== null && typeof envelope.patch_type !== 'string') {
    fail('command envelope patch_type must be a string or null');
  }

  if (envelope.disk_budget !== undefined && envelope.disk_budget !== null && !isPlainObject(envelope.disk_budget)) {
    fail('command envelope disk_budget must be an object or null');
  }

  if (envelope.write_window !== undefined && envelope.write_window !== null && typeof envelope.write_window !== 'string') {
    fail('command envelope write_window must be a string or null');
  }

  for (const key of ['session_id', 'task_id']) {
    if (envelope[key] !== undefined && envelope[key] !== null && typeof envelope[key] !== 'string') {
      fail(`command envelope ${key} must be a string or null`);
    }
  }
  if (envelope.ai_id !== undefined && envelope.ai_id !== null && typeof envelope.ai_id !== 'string') {
    fail('command envelope ai_id must be a string');
  }
  if (envelope.role !== undefined && envelope.role !== null && typeof envelope.role !== 'string') {
    fail('command envelope role must be a string');
  }
  if (envelope.command_id !== undefined && envelope.command_id !== null && !isNonEmptyString(envelope.command_id)) {
    fail('command envelope command_id must be a non-empty string');
  }
  if (envelope.idempotency_key !== undefined && envelope.idempotency_key !== null && !isNonEmptyString(envelope.idempotency_key)) {
    fail('command envelope idempotency_key must be a non-empty string');
  }
  if (envelope.trace_id !== undefined && envelope.trace_id !== null && typeof envelope.trace_id !== 'string') {
    fail('command envelope trace_id must be a string');
  }
  if (envelope.priority !== undefined && envelope.priority !== null) {
    if (typeof envelope.priority !== 'number' || !Number.isFinite(envelope.priority)) {
      fail('command envelope priority must be a finite number');
    }
  }

  const commandId = envelope.command_id ?? shortId('cmd');
  const env = {
    session_id: envelope.session_id ?? null,
    task_id: envelope.task_id ?? null,
    ai_id: envelope.ai_id ?? envelope.who ?? 'anonymous',
    role: envelope.role ?? 'script',
    command_id: commandId,
    idempotency_key: envelope.idempotency_key ?? commandId,
    method,
    kit,
    args: envelope.args ? clone(envelope.args) : {},
    resource_set: resourceSet,
    read_version: envelope.read_version !== undefined ? clone(envelope.read_version) : null,
    write_intent: envelope.write_intent ?? false,
    patch_type: envelope.patch_type ?? null,
    timeout_ms: timeoutMs,
    priority: envelope.priority ?? 5,
    permissions,
    trace_id: envelope.trace_id ?? shortId('trc'),
    disk_budget: envelope.disk_budget ? clone(envelope.disk_budget) : null,
    write_window: envelope.write_window ?? null,
  };
  return env;
}

// -------------------------------------------------------------------- events
export function makeEvent(input = {}) {
  if (!isPlainObject(input)) fail('event input must be an object');
  const { topic, resource = 'runtime', version = 0, payload = {}, timestamp = null, trace_id = null, event_id = null, cursor = 0 } = input;
  if (!isNonEmptyString(topic)) fail('event topic must be a non-empty string');
  if (!isNonEmptyString(resource)) fail('event resource must be a non-empty string');
  if (!isNonNegativeInteger(version)) fail('event version must be a non-negative integer');
  if (!isPlainObject(payload)) fail('event payload must be a JSON object');
  const ts = timestamp ?? new Date().toISOString();
  if (!isIsoTimestamp(ts)) fail('event timestamp must be an RFC 3339 date-time string');
  if (trace_id !== null && trace_id !== undefined && typeof trace_id !== 'string') {
    fail('event trace_id must be a string or null');
  }
  if (event_id !== null && event_id !== undefined && !isNonEmptyString(event_id)) {
    fail('event event_id must be a non-empty string');
  }
  if (!isNonNegativeInteger(cursor)) fail('event cursor must be a non-negative integer');
  return {
    event_id: event_id ?? shortId('evt'),
    topic,
    resource,
    version,
    payload: clone(payload),
    timestamp: ts,
    trace_id: trace_id ?? null,
    cursor,
  };
}

function validateEventStrict(event) {
  if (!isPlainObject(event)) fail('event must be an object');
  if (!isNonEmptyString(event.event_id)) fail('event requires event_id');
  if (!isNonEmptyString(event.topic)) fail('event requires topic');
  if (!isNonEmptyString(event.resource)) fail('event requires resource');
  if (!isNonNegativeInteger(event.version)) fail('event version must be a non-negative integer');
  if (!isPlainObject(event.payload)) fail('event payload must be a JSON object');
  if (!isIsoTimestamp(event.timestamp)) fail('event timestamp must be an RFC 3339 date-time string');
  if (event.trace_id !== null && typeof event.trace_id !== 'string') fail('event trace_id must be a string or null');
  if (!isNonNegativeInteger(event.cursor)) fail('event cursor must be a non-negative integer');
  return {
    event_id: event.event_id,
    topic: event.topic,
    resource: event.resource,
    version: event.version,
    payload: clone(event.payload),
    timestamp: event.timestamp,
    trace_id: event.trace_id,
    cursor: event.cursor,
  };
}

export function serializeEventLine(event) {
  const validated = validateEventStrict(event);
  return `${JSON.stringify(validated)}\n`;
}

export function parseEventLine(line) {
  if (typeof line !== 'string') fail('event line must be a string');
  const trimmed = line.trim();
  if (trimmed.length === 0) fail('event line is empty');
  if (/[\r\n]/.test(trimmed)) fail('event line must contain exactly one JSON document');
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    fail(`event line is not valid JSON: ${err.message}`);
  }
  return validateEventStrict(parsed);
}

// ---------------------------------------------------------- patch descriptor
function validatePatchDescriptor(descriptor) {
  if (!isPlainObject(descriptor)) fail('patch descriptor must be an object');
  for (const key of ['patch_id', 'task_id']) {
    if (!isNonEmptyString(descriptor[key])) fail(`patch descriptor requires ${key}`);
  }
  if (!isPlainObject(descriptor.target)) fail('patch descriptor requires target object');
  if (!KIT_NAMES.includes(descriptor.target.kit)) {
    fail('patch descriptor target.kit must be a known kit', { kit: descriptor.target.kit });
  }
  if (!PATCH_TYPE_VALUES.includes(descriptor.patch_type)) {
    fail('patch descriptor patch_type is invalid', { patch_type: descriptor.patch_type });
  }
  if (!isPlainObject(descriptor.original)) fail('patch descriptor requires original object');
  if (!isPlainObject(descriptor.patched)) fail('patch descriptor requires patched object');
  if (!Array.isArray(descriptor.preconditions) || !descriptor.preconditions.every((p) => isPlainObject(p))) {
    fail('patch descriptor preconditions must be an array of objects');
  }
  if (!Array.isArray(descriptor.verification_plan) || descriptor.verification_plan.length === 0) {
    fail('patch descriptor requires a non-empty verification_plan array');
  }
  if (!descriptor.verification_plan.every((p) => isPlainObject(p))) {
    fail('patch descriptor verification_plan entries must be objects');
  }
  if (!isPlainObject(descriptor.rollback_plan)) fail('patch descriptor requires rollback_plan object');
  if (!isPlainObject(descriptor.resource_versions)) fail('patch descriptor requires resource_versions object');
  if (!Object.values(descriptor.resource_versions).every((v) => isNonNegativeInteger(v))) {
    fail('patch descriptor resource_versions values must be non-negative integers');
  }
  if (!isIsoTimestamp(descriptor.created_at)) fail('patch descriptor created_at must be an RFC 3339 date-time string');
  if (typeof descriptor.hash !== 'string' || !SHA256_PATTERN.test(descriptor.hash)) {
    fail('patch descriptor hash must be a lowercase sha256 hex digest');
  }
  if (typeof descriptor.matrix_item_id !== 'string' || !MATRIX_ITEM_PATTERN.test(descriptor.matrix_item_id)) {
    fail('patch descriptor matrix_item_id must match <KIT>-<DIM>-<NNN>', { matrix_item_id: descriptor.matrix_item_id });
  }
  if (!Array.isArray(descriptor.evidence_artifact_ids) || descriptor.evidence_artifact_ids.length === 0) {
    fail('patch descriptor requires at least one evidence_artifact_id');
  }
  if (!descriptor.evidence_artifact_ids.every((id) => isNonEmptyString(id))) {
    fail('patch descriptor evidence_artifact_ids must be non-empty strings');
  }
  const state = descriptor.state ?? 'DISCOVERED';
  if (!PATCH_STATE_VALUES.includes(state)) {
    fail('patch descriptor state is invalid', { state });
  }
  for (const nullableString of ['idempotency_key', 'snapshot_id', 'approved_by', 'approved_at', 'applied_at', 'rolled_back_at', 'rollback_reason', 'updated_at', 'trace_id', 'description', 'proposed_by', 'proposed_at', 'approval_note', 'applied_hash', 'verified_at', 'imported_from_session']) {
    if (descriptor[nullableString] !== undefined && descriptor[nullableString] !== null && typeof descriptor[nullableString] !== 'string') {
      fail(`patch descriptor ${nullableString} must be a string or null`);
    }
  }
  for (const nullableObject of ['disk_budget', 'failure', 'verification']) {
    if (descriptor[nullableObject] !== undefined && descriptor[nullableObject] !== null && !isPlainObject(descriptor[nullableObject])) {
      fail(`patch descriptor ${nullableObject} must be an object or null`);
    }
  }
  for (const stringField of ['original_bytes', 'patched_bytes']) {
    if (descriptor[stringField] !== undefined && descriptor[stringField] !== null && typeof descriptor[stringField] !== 'string') {
      fail(`patch descriptor ${stringField} must be a hex string or null`);
    }
  }
  for (const pointerField of ['original_pointer', 'patched_pointer']) {
    if (descriptor[pointerField] !== undefined && descriptor[pointerField] !== null && typeof descriptor[pointerField] !== 'number') {
      fail(`patch descriptor ${pointerField} must be a number or null`);
    }
  }
  if (descriptor.history !== undefined && !Array.isArray(descriptor.history)) {
    fail('patch descriptor history must be an array');
  }
  if (descriptor.idempotent_replays !== undefined && !isNonNegativeInteger(descriptor.idempotent_replays)) {
    fail('patch descriptor idempotent_replays must be a non-negative integer');
  }
  if (descriptor.resource_versions_after !== undefined) {
    if (!isPlainObject(descriptor.resource_versions_after) || !Object.values(descriptor.resource_versions_after).every((v) => isNonNegativeInteger(v))) {
      fail('patch descriptor resource_versions_after must map kit names to non-negative integers');
    }
  }
  for (const boolField of ['active', 'replay_blocked']) {
    if (descriptor[boolField] !== undefined && typeof descriptor[boolField] !== 'boolean') {
      fail(`patch descriptor ${boolField} must be a boolean`);
    }
  }
  return clone({ ...descriptor, state });
}

export function encodePatchDescriptor(descriptor) {
  return JSON.stringify(validatePatchDescriptor(descriptor));
}

export function decodePatchDescriptor(json) {
  if (typeof json !== 'string') fail('patch descriptor JSON must be a string');
  if (json.trim().length === 0) fail('patch descriptor JSON is empty');
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    fail(`patch descriptor is not valid JSON: ${err.message}`);
  }
  return validatePatchDescriptor(parsed);
}

// ------------------------------------------------------------ artifact metadata
export function validateArtifactMetadata(artifact) {
  if (!isPlainObject(artifact)) fail('artifact metadata must be an object');
  if (typeof artifact.artifact_id !== 'string' || !ARTIFACT_ID_PATTERN.test(artifact.artifact_id)) {
    fail('artifact_id must match ^art_[a-z0-9]+$', { artifact_id: artifact.artifact_id });
  }
  if (!('task_id' in artifact) || (artifact.task_id !== null && typeof artifact.task_id !== 'string')) {
    fail('artifact task_id must be a string or null');
  }
  if (!ARTIFACT_TYPE_VALUES.includes(artifact.type)) {
    fail('artifact type is invalid', { type: artifact.type });
  }
  if (typeof artifact.schema_version !== 'string' || !/^[0-9]+(\.[0-9]+){0,2}$/.test(artifact.schema_version)) {
    fail('artifact schema_version must match ^[0-9]+(\\.[0-9]+){0,2}$');
  }
  if (!isPlainObject(artifact.resource_versions) || !Object.values(artifact.resource_versions).every((v) => isNonNegativeInteger(v))) {
    fail('artifact resource_versions must map kit names to non-negative integers');
  }
  if (!isIsoTimestamp(artifact.created_at)) fail('artifact created_at must be an RFC 3339 date-time string');
  if (typeof artifact.hash !== 'string' || !SHA256_PATTERN.test(artifact.hash)) {
    fail('artifact hash must be a lowercase sha256 hex digest');
  }
  if (
    typeof artifact.storage_uri !== 'string' ||
    !/^artifact:\/\/(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(artifact.storage_uri)
  ) {
    fail('artifact storage_uri must start with artifact:// and never contain a host path or ..', { storage_uri: artifact.storage_uri });
  }
  if (!isNonNegativeInteger(artifact.size)) fail('artifact size must be a non-negative integer');
  if (!isNonNegativeInteger(artifact.stored_size)) fail('artifact stored_size must be a non-negative integer');
  if (!['gzip', 'none'].includes(artifact.compression)) {
    fail('artifact compression must be gzip or none', { compression: artifact.compression });
  }
  if (!isNonEmptyString(artifact.retention)) fail('artifact retention must be a non-empty string');
  if (!('trace_id' in artifact) || (artifact.trace_id !== null && typeof artifact.trace_id !== 'string')) {
    fail('artifact trace_id must be a string or null');
  }
  return clone(artifact);
}

export function encodeArtifactMetadata(artifact) {
  return JSON.stringify(validateArtifactMetadata(artifact));
}

// ----------------------------------------------------------------- proto check
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Assert that every listed token appears as a whole-word identifier in a
 * .proto text. Throws ViceKitError(PROTOCOL) listing the missing tokens.
 */
export function assertProtoFieldNames(protoText, fields) {
  if (typeof protoText !== 'string') fail('proto text must be a string');
  if (!Array.isArray(fields)) fail('fields must be an array');
  const missing = fields.filter((field) => {
    if (typeof field !== 'string' || field.length === 0) return true;
    return !new RegExp(`\\b${escapeRegExp(field)}\\b`).test(protoText);
  });
  if (missing.length > 0) {
    fail(`proto is missing required tokens: ${missing.join(', ')}`, { missing });
  }
  return true;
}
