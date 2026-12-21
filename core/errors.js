/**
 * ViceKit error model. Every failure crossing a public boundary is a
 * ViceKitError carrying a stable machine-readable `code`, a human message and
 * JSON-serialisable details.
 */

export const ERROR_CODES = Object.freeze({
  // generic
  ARG: 'VK_E_ARG',
  NOT_FOUND: 'VK_E_NOT_FOUND',
  CONFLICT: 'VK_E_CONFLICT',
  UNSUPPORTED: 'VK_E_UNSUPPORTED',
  LIMIT: 'VK_E_LIMIT',
  TIMEOUT: 'VK_E_TIMEOUT',
  PERMISSION: 'VK_E_PERMISSION',
  WRITE_WINDOW: 'VK_E_WRITE_WINDOW',
  READ_VERSION: 'VK_E_READ_VERSION',
  PROTOCOL: 'VK_E_PROTOCOL',

  // disk / guard
  DISK_BUDGET: 'VK_E_DISK_BUDGET',
  FULL_DUMP_DENIED: 'VK_E_FULL_DUMP_DENIED',
  INSTALL_GUARD: 'VK_E_INSTALL_GUARD',
  COPY_DENIED: 'VK_E_COPY_DENIED',

  // package / loader
  PKG_FORMAT: 'VK_E_PKG_FORMAT',
  PKG_TRAVERSAL: 'VK_E_PKG_TRAVERSAL',
  PKG_SYMLINK: 'VK_E_PKG_SYMLINK',
  PKG_NATIVE: 'VK_E_PKG_NATIVE',
  PKG_MANIFEST: 'VK_E_PKG_MANIFEST',
  PKG_SIZE: 'VK_E_PKG_SIZE',
  PKG_UNLISTED: 'VK_E_PKG_UNLISTED',
  PKG_HASH: 'VK_E_PKG_HASH',
  PKG_DUPLICATE: 'VK_E_PKG_DUPLICATE',
  PKG_PERMISSION: 'VK_E_PKG_PERMISSION',

  // VM / sandbox
  VM_STATE: 'VK_E_VM_STATE',
  VM_COMPILE: 'VK_E_VM_COMPILE',
  VM_SCRIPT: 'VK_E_VM_SCRIPT',
  VM_MEMORY: 'VK_E_VM_MEMORY',
  VM_BUDGET: 'VK_E_VM_BUDGET',
  VM_PROTOCOL: 'VK_E_VM_PROTOCOL',
  VM_TIMEOUT: 'VK_E_VM_TIMEOUT',
  VM_EXPORT: 'VK_E_VM_EXPORT',
  VM_NATIVE_MISSING: 'VK_E_VM_NATIVE_MISSING',
  VM_BUDGET_RAM: 'VK_E_VM_BUDGET_RAM',
  VM_BUDGET_OVERHEAD: 'VK_E_VM_BUDGET_OVERHEAD',
  SANDBOX_CAPABILITY: 'VK_E_SANDBOX_CAPABILITY',

  // orchestration
  TASK_STATE: 'VK_E_TASK_STATE',
  TASK_BLOCKED: 'VK_E_TASK_BLOCKED',
  DEPENDENCY: 'VK_E_DEPENDENCY',
  DEPENDENCY_UNMET: 'VK_E_DEPENDENCY_UNMET',
  DEPENDENCY_CONSUME: 'VK_E_DEPENDENCY_CONSUME',
  LEASE_EXPIRED: 'VK_E_LEASE_EXPIRED',
  LEASE_INVALID: 'VK_E_LEASE_INVALID',
  HEARTBEAT: 'VK_E_HEARTBEAT',
  LOCK_TIMEOUT: 'VK_E_LOCK_TIMEOUT',
  DEADLOCK: 'VK_E_DEADLOCK',
  DEADLOCK_VICTIM: 'VK_E_DEADLOCK_VICTIM',
  WRITE_WINDOW_INVALID: 'VK_E_WRITE_WINDOW_INVALID',
  APPROVAL_REQUIRED: 'VK_E_APPROVAL_REQUIRED',
  CHECKPOINT: 'VK_E_CHECKPOINT',
  ROLLBACK: 'VK_E_ROLLBACK',

  // analysis
  PROBE: 'VK_E_PROBE',
  PROBE_NOT_FOUND: 'VK_E_PROBE_NOT_FOUND',
  TRACE: 'VK_E_TRACE',
  ARTIFACT: 'VK_E_ARTIFACT',
  ARTIFACT_NOT_FOUND: 'VK_E_ARTIFACT_NOT_FOUND',
  ARTIFACT_HASH: 'VK_E_ARTIFACT_HASH',
  METRIC: 'VK_E_METRIC',

  // hotpatch
  PATCH_STATE: 'VK_E_PATCH_STATE',
  PATCH_NOT_FOUND: 'VK_E_PATCH_NOT_FOUND',
  PATCH_EVIDENCE: 'VK_E_PATCH_EVIDENCE',
  PATCH_PRECONDITION: 'VK_E_PATCH_PRECONDITION',
  PATCH_TARGET: 'VK_E_PATCH_TARGET',
  PATCH_HASH: 'VK_E_PATCH_HASH',
  PATCH_VERIFY: 'VK_E_PATCH_VERIFY',
  PATCH_FAILED: 'VK_E_PATCH_FAILED',
  SNAPSHOT_DENIED: 'VK_E_SNAPSHOT_DENIED',

  // kits
  PHONE_STATE: 'VK_E_PHONE_STATE',
  PHONE_ARG: 'VK_E_PHONE_ARG',
  PHONE_NOT_FOUND: 'VK_E_PHONE_NOT_FOUND',
  PHONE_AUTH: 'VK_E_PHONE_AUTH',
  PHONE_CRASHED: 'VK_E_PHONE_CRASHED',
  PHONE_UNSUPPORTED: 'VK_E_PHONE_UNSUPPORTED',
  PHONE_BUSY: 'VK_E_PHONE_BUSY',
  CAMERA_ARG: 'VK_E_CAMERA_ARG',
  CAMERA_NOT_FOUND: 'VK_E_CAMERA_NOT_FOUND',
  CAMERA_STATE: 'VK_E_CAMERA_STATE',
  CAMERA_UNSUPPORTED: 'VK_E_CAMERA_UNSUPPORTED',
  VEHICLE_ARG: 'VK_E_VEHICLE_ARG',
  VEHICLE_NOT_FOUND: 'VK_E_VEHICLE_NOT_FOUND',
  VEHICLE_STATE: 'VK_E_VEHICLE_STATE',
  VEHICLE_LIMIT: 'VK_E_VEHICLE_LIMIT',
  TEXTURE_ARG: 'VK_E_TEXTURE_ARG',
  TEXTURE_NOT_FOUND: 'VK_E_TEXTURE_NOT_FOUND',
  TEXTURE_FORMAT: 'VK_E_TEXTURE_FORMAT',
  TEXTURE_LIMIT: 'VK_E_TEXTURE_LIMIT',
  TEXTURE_STATE: 'VK_E_TEXTURE_STATE',
  TEXTURE_HANDLE: 'VK_E_TEXTURE_HANDLE',
  CHARACTER_ARG: 'VK_E_CHARACTER_ARG',
  CHARACTER_NOT_FOUND: 'VK_E_CHARACTER_NOT_FOUND',
  CHARACTER_STATE: 'VK_E_CHARACTER_STATE',
  CHARACTER_UNSUPPORTED: 'VK_E_CHARACTER_UNSUPPORTED',
  NPC_ARG: 'VK_E_NPC_ARG',
  NPC_NOT_FOUND: 'VK_E_NPC_NOT_FOUND',
  NPC_STATE: 'VK_E_NPC_STATE',
  NPC_LIMIT: 'VK_E_NPC_LIMIT',
  NPC_PATH: 'VK_E_NPC_PATH',
  NPC_HANDOVER: 'VK_E_NPC_HANDOVER',
  NPC_EXPIRED: 'VK_E_NPC_EXPIRED',
  NPC_NOT_NEAR: 'VK_E_NPC_NOT_NEAR',
  MAP_ARG: 'VK_E_MAP_ARG',
  MAP_NOT_FOUND: 'VK_E_MAP_NOT_FOUND',
  MAP_STATE: 'VK_E_MAP_STATE',
  MAP_LIMIT: 'VK_E_MAP_LIMIT',
  GAME_ARG: 'VK_E_GAME_ARG',
  GAME_NOT_FOUND: 'VK_E_GAME_NOT_FOUND',
  GAME_STATE: 'VK_E_GAME_STATE',
  GAME_INSUFFICIENT_FUNDS: 'VK_E_GAME_INSUFFICIENT_FUNDS',
  GAME_PROMPT_BUSY: 'VK_E_GAME_PROMPT_BUSY',
  GAME_LOCKED: 'VK_E_GAME_LOCKED',
  GAME_LIMIT: 'VK_E_GAME_LIMIT',

  // adapters / bridge
  BRIDGE_UNAVAILABLE: 'VK_E_BRIDGE_UNAVAILABLE',
  LAUNCHER_UNAVAILABLE: 'VK_E_LAUNCHER_UNAVAILABLE',
  ATTACH_FAILED: 'VK_E_ATTACH_FAILED',
  NOT_ATTACHED: 'VK_E_NOT_ATTACHED',
  MATRIX: 'VK_E_MATRIX',
});

export class ViceKitError extends Error {
  /**
   * @param {string} code stable VK_E_* code
   * @param {string} message human-readable message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ViceKitError';
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isViceKitError(err) {
  return err instanceof ViceKitError || (err && typeof err === 'object' && typeof err.code === 'string' && err.code.startsWith('VK_E_'));
}

export function toErrorPayload(err) {
  if (isViceKitError(err)) {
    return { code: err.code, message: err.message, details: err.details ?? {} };
  }
  return {
    code: ERROR_CODES.CONFLICT,
    message: err instanceof Error ? err.message : String(err),
    details: {},
  };
}

export function fromErrorPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return new ViceKitError(p.code || ERROR_CODES.CONFLICT, p.message || 'unknown error', p.details || {});
}

export function assert(condition, code, message, details = {}) {
  if (!condition) throw new ViceKitError(code, message, details);
}

export function mapHostErrorToCode(hostCode) {
  switch (hostCode) {
    case 'VK_E_MEMORY':
      return ERROR_CODES.VM_MEMORY;
    case 'VK_E_BUDGET':
      return ERROR_CODES.VM_BUDGET;
    case 'VK_E_COMPILE':
      return ERROR_CODES.VM_COMPILE;
    case 'VK_E_NO_EXPORT':
      return ERROR_CODES.VM_EXPORT;
    case 'VK_E_ARGS':
      return ERROR_CODES.ARG;
    case 'VK_E_HOST_CLOSED':
      return ERROR_CODES.VM_PROTOCOL;
    default:
      return ERROR_CODES.VM_SCRIPT;
  }
}
