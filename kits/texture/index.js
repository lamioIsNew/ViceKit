import { ViceKitError, ERROR_CODES } from '../../core/errors.js';
import { sha256 } from '../../core/util.js';

export const meta = {
  name: 'texture',
  version: '0.1.0',
  description: 'Simulated texture resource manager: metadata, formats, byte accounting, budgets, handles, streaming progress and hotpatch surfaces. No real GPU upload or file IO is ever performed.',
  permissions: { read: 'texture.read', write: 'texture.write' },
  errorCodes: [
    ERROR_CODES.TEXTURE_ARG,
    ERROR_CODES.TEXTURE_FORMAT,
    ERROR_CODES.TEXTURE_LIMIT,
    ERROR_CODES.TEXTURE_STATE,
    ERROR_CODES.TEXTURE_NOT_FOUND,
    ERROR_CODES.TEXTURE_HANDLE,
  ],
  probePoints: ['texture.load', 'texture.replace', 'texture.stream', 'texture.unload', 'texture.handle', 'texture.gc', 'texture.budget'],
  hotpatchCandidates: [
    { id: 'texture.maxTextureBytes', patch_type: 'config_hot', target: { kit: 'texture', key: 'maxTextureBytes' }, description: 'Adjust the per-texture byte ceiling (bytes).' },
    { id: 'texture.streamChunk', patch_type: 'function_hook', target: { kit: 'texture', method: 'texture.streamTexture', hook: 'texture.streamChunk' }, description: 'Scale streaming progress through a function hook.' },
    { id: 'texture.streamChunkMemory', patch_type: 'memory_bytes', target: { kit: 'texture', region: 'texture.stream.config', offset: 0 }, description: 'Patch the backing stream chunk word in runtime memory.' },
    { id: 'texture.uploadDispatch', patch_type: 'vtable', target: { kit: 'texture', slot: 'texture.upload.dispatch' }, description: 'Swap the upload dispatch vtable pointer.' },
    { id: 'texture.statsTag', patch_type: 'api_intercept', target: { kit: 'texture', method: 'texture.getStats' }, description: 'Intercept stats results to tag/inspect them.' },
  ],
};

const VALID_FORMATS = Object.freeze(['rgba8', 'rgb8', 'r8', 'bc1', 'bc5', 'bc7']);
const BC_FORMATS = new Set(['bc1', 'bc5', 'bc7']);
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}
function getOwnTexture(state, textureId) {
  return hasOwn(state.textures, textureId) ? state.textures[textureId] : undefined;
}
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_DIMENSION = 8192;
const MIN_DIMENSION = 1;
const MAX_MIP_LEVELS = 16;
const MIN_MIP_LEVELS = 1;
const MAX_BUDGET_BYTES = 268435456;
const MAX_TEXTURE_RECORDS = 64;
const MAX_TEXTURE_BYTES = 32 * 1024 * 1024;
const DEFAULT_BUDGET_BYTES = 32 * 1024 * 1024;
const DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024;
const REGION_ID = 'texture.stream.config';
const VTABLE_SLOT = 'texture.upload.dispatch';
const DEFAULT_VTABLE_POINTER = 0x7ff600501000;
const ALTERNATE_VTABLE_POINTER = 0x7ff600501100;
// 16 bytes LE: streamChunkBytes=1048576 (0x00100000), maxStreams=2, maxTextureBytes=33554432 (0x02000000), reserved=0
const REGION_HEX = '00001000020000000000000200000000';

const CONFIG_DEFAULTS = Object.freeze({
  budgetBytes: DEFAULT_BUDGET_BYTES,
  maxTextureBytes: MAX_TEXTURE_BYTES,
  maxTextures: MAX_TEXTURE_RECORDS,
  defaultMipLevels: 1,
  streamChunkBytes: DEFAULT_STREAM_CHUNK_BYTES,
});

function fail(code, message, details = {}) {
  throw new ViceKitError(code, message, details);
}

function isPow2(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function computeBaseBytes(width, height, format) {
  switch (format) {
    case 'rgba8':
      return width * height * 4;
    case 'rgb8':
      return width * height * 3;
    case 'r8':
      return width * height;
    case 'bc1':
      return Math.ceil(width / 4) * Math.ceil(height / 4) * 8;
    case 'bc5':
    case 'bc7':
      return Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
    default:
      return null;
  }
}

/**
 * Validate dimensions/format for a texture. Bytes are the base mip level size;
 * the mip chain does not change the reported byte count (documented contract).
 */
function validateSpec({ width, height, format }) {
  if (typeof format !== 'string' || !VALID_FORMATS.includes(format)) {
    return { valid: false, bytes: null, code: ERROR_CODES.TEXTURE_FORMAT, reason: `unsupported texture format: ${String(format)}` };
  }
  if (!Number.isInteger(width) || width < MIN_DIMENSION || width > MAX_DIMENSION) {
    return { valid: false, bytes: null, code: ERROR_CODES.TEXTURE_ARG, reason: 'width must be an integer in 1..8192' };
  }
  if (!Number.isInteger(height) || height < MIN_DIMENSION || height > MAX_DIMENSION) {
    return { valid: false, bytes: null, code: ERROR_CODES.TEXTURE_ARG, reason: 'height must be an integer in 1..8192' };
  }
  if (BC_FORMATS.has(format) && (!isPow2(width) || !isPow2(height))) {
    return { valid: false, bytes: null, code: ERROR_CODES.TEXTURE_ARG, reason: `${format} requires power-of-two width and height` };
  }
  return { valid: true, bytes: computeBaseBytes(width, height, format), code: null, reason: null };
}

function decodeTextureData(dataBase64, maxBytes) {
  if (typeof dataBase64 !== 'string' || dataBase64.length === 0 || dataBase64.length % 4 !== 0 || !BASE64_PATTERN.test(dataBase64)) {
    fail(ERROR_CODES.TEXTURE_ARG, 'dataBase64 must be a non-empty valid base64 string');
  }
  const decoded = Buffer.from(dataBase64, 'base64');
  if (decoded.length === 0) fail(ERROR_CODES.TEXTURE_ARG, 'dataBase64 decoded to zero bytes');
  if (decoded.length > maxBytes) {
    fail(ERROR_CODES.TEXTURE_ARG, `decoded texture data (${decoded.length} bytes) exceeds base level size ${maxBytes} bytes`, {
      decodedBytes: decoded.length,
      maxBytes,
    });
  }
  return decoded;
}

function resolveMipLevels(args, ctx, fallback = undefined) {
  if (args.mipLevels === undefined) {
    if (fallback !== undefined) return fallback;
    const configured = ctx.cfg('defaultMipLevels');
    return Number.isInteger(configured) && configured >= MIN_MIP_LEVELS && configured <= MAX_MIP_LEVELS ? configured : 1;
  }
  if (!Number.isInteger(args.mipLevels) || args.mipLevels < MIN_MIP_LEVELS || args.mipLevels > MAX_MIP_LEVELS) {
    fail(ERROR_CODES.TEXTURE_ARG, 'mipLevels must be an integer in 1..16', { mipLevels: args.mipLevels });
  }
  return args.mipLevels;
}

function requireTextureId(args) {
  const textureId = args?.textureId;
  if (typeof textureId !== 'string' || !ID_PATTERN.test(textureId) || RESERVED_IDS.has(textureId)) {
    fail(ERROR_CODES.TEXTURE_ARG, 'textureId must match /^[A-Za-z0-9_.-]{1,64}$/ and must not be a reserved property name', { textureId });
  }
  return textureId;
}

function effectiveMaxTextureBytes(ctx) {
  const cfgMax = ctx.cfg('maxTextureBytes');
  let memMax = cfgMax;
  try {
    memMax = ctx.kernel.readMemory(REGION_ID, 8, 4).readUInt32LE(0);
  } catch {
    // Region missing: fall back to config value only.
  }
  const a = typeof cfgMax === 'number' && Number.isFinite(cfgMax) ? cfgMax : CONFIG_DEFAULTS.maxTextureBytes;
  const b = typeof memMax === 'number' && Number.isFinite(memMax) ? memMax : CONFIG_DEFAULTS.maxTextureBytes;
  return Math.min(a, b);
}

function maxTexturesLimit(ctx) {
  const configured = ctx.cfg('maxTextures');
  return Number.isInteger(configured) && configured > 0 ? configured : MAX_TEXTURE_RECORDS;
}

function handleTableOf(state) {
  return Object.entries(state.handles).map(([handle, textureId]) => {
    const tex = getOwnTexture(state, textureId);
    return { handle, textureId, refs: tex ? tex.refs : 0, status: tex ? tex.status : 'unknown' };
  });
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'texture.getState': {
      kind: 'read',
      description: 'Return the complete simulated texture state, upload dispatch mode and runtime config.',
      handler: (ctx) => {
        const s = ctx.state;
        const pointer = ctx.kernel.getVtable(VTABLE_SLOT).pointer;
        const uploadDispatch = pointer === ALTERNATE_VTABLE_POINTER ? 'alternate' : 'default';
        return {
          textures: Object.fromEntries(Object.entries(s.textures).map(([id, t]) => [id, { ...t }])),
          handles: { ...s.handles },
          nextHandle: s.nextHandle,
          totalBytes: s.totalBytes,
          budgetBytes: s.budgetBytes,
          stats: { ...s.stats },
          uploadDispatch,
          resource_version: ctx.version,
          profile: ctx.kernel.profile,
          config: {
            budgetBytes: ctx.cfg('budgetBytes'),
            maxTextureBytes: ctx.cfg('maxTextureBytes'),
            maxTextures: ctx.cfg('maxTextures'),
            defaultMipLevels: ctx.cfg('defaultMipLevels'),
            streamChunkBytes: ctx.cfg('streamChunkBytes'),
          },
        };
      },
    },
    'texture.getTexture': {
      kind: 'read',
      description: 'Return one texture record by textureId.',
      args: ['textureId'],
      handler: (ctx, args = {}) => {
        const textureId = requireTextureId(args);
        const tex = getOwnTexture(ctx.state, textureId);
        if (!tex) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        return { ...tex };
      },
    },
    'texture.getStats': {
      kind: 'read',
      description: 'Return texture counts, aggregate stats, byte totals, handle counts and effective maxTextureBytes.',
      args: ['includeHandles?'],
      handler: (ctx, args = {}) => {
        const s = ctx.state;
        const textures = Object.values(s.textures);
        const counts = {
          total: textures.length,
          loaded: textures.filter((t) => t.status === 'loaded').length,
          streaming: textures.filter((t) => t.status === 'streaming').length,
          unloaded: textures.filter((t) => t.status === 'unloaded').length,
        };
        const out = {
          counts,
          stats: { ...s.stats },
          totalBytes: s.totalBytes,
          budgetBytes: s.budgetBytes,
          handleCount: Object.keys(s.handles).length,
          liveHandles: textures.filter((t) => t.handle !== null && t.handle !== undefined).length,
          maxTextureBytes: ctx.cfg('maxTextureBytes'),
        };
        if (args.includeHandles) out.handles = handleTableOf(s);
        return out;
      },
    },
    'texture.getHandleTable': {
      kind: 'read',
      description: 'Return the live texture handle table entries ({handle, textureId, refs, status}).',
      handler: (ctx) => handleTableOf(ctx.state),
    },
    'texture.validateTexture': {
      kind: 'read',
      description: 'Validate width/height/format and compute base-level bytes without mutating state.',
      args: ['width', 'height', 'format'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'validateTexture requires an object argument');
        if (args.width === undefined || args.height === undefined || args.format === undefined) {
          fail(ERROR_CODES.TEXTURE_ARG, 'validateTexture requires width, height and format');
        }
        const res = validateSpec(args);
        return { valid: res.valid, bytes: res.valid ? res.bytes : null, reason: res.reason };
      },
    },
    'texture.getRuntimeMemory': {
      kind: 'read',
      description: 'Read the texture.stream.config memory region words and hex.',
      handler: (ctx) => {
        const info = ctx.kernel.getMemoryInfo(REGION_ID);
        const buf = ctx.kernel.readMemory(REGION_ID);
        return {
          streamChunkBytes: buf.readUInt32LE(0),
          maxStreams: buf.readUInt32LE(4),
          maxTextureBytes: buf.readUInt32LE(8),
          hex: info.hex,
        };
      },
    },

    // ------------------------------------------------------------------ writes
    'texture.loadTexture': {
      kind: 'write',
      description: 'Create a simulated texture record, allocate a handle and account its base-level bytes.',
      args: ['textureId', 'name?', 'width', 'height', 'format', 'mipLevels?', 'dataBase64?'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'loadTexture requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (existing && existing.status !== 'unloaded') {
          fail(ERROR_CODES.TEXTURE_STATE, `texture '${textureId}' already exists with status ${existing.status}`, { textureId, status: existing.status });
        }
        const name = args.name === undefined ? textureId : args.name;
        if (typeof name !== 'string' || name.length < 1 || name.length > 128) fail(ERROR_CODES.TEXTURE_ARG, 'name must be a string of 1..128 chars');
        const spec = validateSpec(args);
        if (!spec.valid) {
          fail(spec.code, spec.reason, { textureId, width: args.width, height: args.height, format: args.format });
        }
        const { width, height, format } = args;
        const bytes = spec.bytes;
        const mipLevels = resolveMipLevels(args, ctx);
        let dataBytes = bytes;
        let checksum = null;
        if (args.dataBase64 !== undefined) {
          const decoded = decodeTextureData(args.dataBase64, bytes);
          dataBytes = decoded.length;
          checksum = sha256(decoded);
        }
        const maxBytes = effectiveMaxTextureBytes(ctx);
        if (bytes > maxBytes) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `texture size ${bytes} exceeds maxTextureBytes ${maxBytes}`, { textureId, bytes, maxTextureBytes: maxBytes });
        }
        if (!existing && Object.keys(ctx.state.textures).length >= maxTexturesLimit(ctx)) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `texture record limit reached (${maxTexturesLimit(ctx)})`, { textureId, maxTextures: maxTexturesLimit(ctx) });
        }
        if (ctx.state.totalBytes + bytes > ctx.state.budgetBytes) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `texture budget exceeded: ${ctx.state.totalBytes} + ${bytes} > ${ctx.state.budgetBytes}`, {
            textureId,
            totalBytes: ctx.state.totalBytes,
            bytes,
            budgetBytes: ctx.state.budgetBytes,
          });
        }
        let out;
        ctx.mutate((s) => {
          const handle = `texh_${s.nextHandle}`;
          s.nextHandle += 1;
          const record = {
            id: textureId,
            name,
            width,
            height,
            format,
            mipLevels,
            bytes,
            dataBytes,
            checksum,
            handle,
            refs: 0,
            status: 'loaded',
            streamProgress: 1,
            createdAt: new Date().toISOString(),
          };
          s.textures[textureId] = record;
          s.handles[handle] = textureId;
          s.totalBytes += bytes;
          s.stats.loaded += 1;
          if (s.totalBytes > s.stats.peakBytes) s.stats.peakBytes = s.totalBytes;
          out = { ...record, textureId, totalBytes: s.totalBytes };
        });
        ctx.emit('load', { textureId, handle: out.handle, bytes, width, height, format, totalBytes: out.totalBytes });
        return out;
      },
    },
    'texture.replaceTexture': {
      kind: 'write',
      description: 'Replace an existing loaded/streaming texture, keeping its id, handle and refs while updating bytes/checksum.',
      args: ['textureId', 'width?', 'height?', 'format?', 'mipLevels?', 'dataBase64?'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'replaceTexture requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (!existing) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        if (existing.status === 'unloaded') {
          fail(ERROR_CODES.TEXTURE_STATE, `cannot replace unloaded texture '${textureId}'`, { textureId, status: existing.status });
        }
        const width = args.width === undefined ? existing.width : args.width;
        const height = args.height === undefined ? existing.height : args.height;
        const format = args.format === undefined ? existing.format : args.format;
        const spec = validateSpec({ width, height, format });
        if (!spec.valid) {
          fail(spec.code, spec.reason, { textureId, width, height, format });
        }
        const bytes = spec.bytes;
        const mipLevels = resolveMipLevels(args, ctx, existing.mipLevels);
        let dataBytes = bytes;
        let checksum = null;
        if (args.dataBase64 !== undefined) {
          const decoded = decodeTextureData(args.dataBase64, bytes);
          dataBytes = decoded.length;
          checksum = sha256(decoded);
        }
        const maxBytes = effectiveMaxTextureBytes(ctx);
        if (bytes > maxBytes) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `texture size ${bytes} exceeds maxTextureBytes ${maxBytes}`, { textureId, bytes, maxTextureBytes: maxBytes });
        }
        const newTotal = ctx.state.totalBytes - existing.bytes + bytes;
        if (newTotal > ctx.state.budgetBytes) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `texture budget exceeded on replace: ${newTotal} > ${ctx.state.budgetBytes}`, {
            textureId,
            newTotalBytes: newTotal,
            budgetBytes: ctx.state.budgetBytes,
          });
        }
        let out;
        ctx.mutate((s) => {
          const tex = getOwnTexture(s, textureId);
          const oldBytes = tex.bytes;
          tex.width = width;
          tex.height = height;
          tex.format = format;
          tex.mipLevels = mipLevels;
          tex.bytes = bytes;
          tex.dataBytes = dataBytes;
          tex.checksum = checksum;
          tex.status = 'loaded';
          tex.streamProgress = 1;
          s.totalBytes = s.totalBytes - oldBytes + bytes;
          s.stats.replaced += 1;
          if (s.totalBytes > s.stats.peakBytes) s.stats.peakBytes = s.totalBytes;
          out = { ...tex, textureId, totalBytes: s.totalBytes };
        });
        ctx.emit('replace', {
          textureId,
          handle: out.handle,
          oldBytes: existing.bytes,
          bytes,
          width,
          height,
          format,
          totalBytes: out.totalBytes,
        });
        return out;
      },
    },
    'texture.streamTexture': {
      kind: 'write',
      description: 'Set streaming progress (0..1) for an existing texture; progress 1 promotes it back to loaded.',
      args: ['textureId', 'progress'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'streamTexture requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (!existing) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        if (existing.status === 'unloaded') {
          fail(ERROR_CODES.TEXTURE_STATE, `cannot stream unloaded texture '${textureId}'`, { textureId, status: existing.status });
        }
        const progress = args.progress;
        if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1) {
          fail(ERROR_CODES.TEXTURE_ARG, 'progress must be a number in 0..1', { textureId, progress });
        }
        let out;
        ctx.mutate((s) => {
          const tex = getOwnTexture(s, textureId);
          const wasStreaming = tex.status === 'streaming';
          const status = progress >= 1 ? 'loaded' : 'streaming';
          tex.status = status;
          tex.streamProgress = progress;
          if (tex.handle === null || tex.handle === undefined) {
            const handle = `texh_${s.nextHandle}`;
            s.nextHandle += 1;
            s.handles[handle] = textureId;
            tex.handle = handle;
          }
          if (status === 'streaming' && !wasStreaming) s.stats.streaming += 1;
          out = { textureId, status, streamProgress: tex.streamProgress, handle: tex.handle };
        });
        ctx.emit('stream', { textureId, status: out.status, streamProgress: out.streamProgress, handle: out.handle });
        return out;
      },
    },
    'texture.unloadTexture': {
      kind: 'write',
      description: 'Mark a texture unloaded, free its handle and subtract its bytes from the budget unless referenced (or force=true).',
      args: ['textureId', 'force?'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'unloadTexture requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (!existing) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        if (existing.status === 'unloaded') {
          fail(ERROR_CODES.TEXTURE_STATE, `texture '${textureId}' is already unloaded`, { textureId, status: existing.status });
        }
        if (existing.refs > 0 && args.force !== true) {
          fail(ERROR_CODES.TEXTURE_STATE, `texture '${textureId}' still has ${existing.refs} reference(s); pass force=true to unload`, {
            textureId,
            refs: existing.refs,
          });
        }
        let out;
        ctx.mutate((s) => {
          const tex = getOwnTexture(s, textureId);
          const freedBytes = tex.bytes;
          if (tex.handle !== null && tex.handle !== undefined) {
            delete s.handles[tex.handle];
            tex.handle = null;
          }
          s.totalBytes = Math.max(0, s.totalBytes - freedBytes);
          tex.status = 'unloaded';
          tex.streamProgress = 0;
          tex.refs = 0;
          s.stats.unloaded += 1;
          out = { textureId, freedBytes, totalBytes: s.totalBytes };
        });
        ctx.emit('unload', { ...out, forced: args.force === true });
        return out;
      },
    },
    'texture.addRef': {
      kind: 'write',
      description: 'Increment the reference count of a loaded/streaming texture.',
      args: ['textureId'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'addRef requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (!existing) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        if (existing.status === 'unloaded' || !['loaded', 'streaming'].includes(existing.status)) {
          fail(ERROR_CODES.TEXTURE_STATE, `cannot add reference to texture '${textureId}' in status ${existing.status}`, { textureId, status: existing.status });
        }
        let out;
        ctx.mutate((s) => {
          const tex = getOwnTexture(s, textureId);
          tex.refs += 1;
          out = { textureId, refs: tex.refs, handle: tex.handle };
        });
        ctx.emit('handle', { action: 'addRef', ...out });
        return out;
      },
    },
    'texture.releaseRef': {
      kind: 'write',
      description: 'Decrement the reference count of an existing texture; fails when refs is already zero.',
      args: ['textureId'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'releaseRef requires an object argument');
        const textureId = requireTextureId(args);
        const existing = getOwnTexture(ctx.state, textureId);
        if (!existing) fail(ERROR_CODES.TEXTURE_NOT_FOUND, `texture not found: ${textureId}`, { textureId });
        if (existing.refs <= 0) {
          fail(ERROR_CODES.TEXTURE_STATE, `texture '${textureId}' has no references to release`, { textureId, refs: existing.refs });
        }
        let out;
        ctx.mutate((s) => {
          const tex = getOwnTexture(s, textureId);
          tex.refs -= 1;
          out = { textureId, refs: tex.refs, handle: tex.handle };
        });
        ctx.emit('handle', { action: 'releaseRef', ...out });
        return out;
      },
    },
    'texture.setBudget': {
      kind: 'write',
      description: 'Set the texture byte budget (integer 1..268435456) as long as it is not below current totalBytes.',
      args: ['budgetBytes'],
      handler: (ctx, args = {}) => {
        if (!args || typeof args !== 'object') fail(ERROR_CODES.TEXTURE_ARG, 'setBudget requires an object argument');
        const budgetBytes = args.budgetBytes;
        if (!Number.isInteger(budgetBytes) || budgetBytes < 1 || budgetBytes > MAX_BUDGET_BYTES) {
          fail(ERROR_CODES.TEXTURE_ARG, 'budgetBytes must be an integer in 1..268435456', { budgetBytes });
        }
        const totalBytes = ctx.state.totalBytes;
        if (budgetBytes < totalBytes) {
          fail(ERROR_CODES.TEXTURE_LIMIT, `budgetBytes ${budgetBytes} is below current totalBytes ${totalBytes}`, { budgetBytes, totalBytes });
        }
        let out;
        ctx.mutate((s) => {
          s.budgetBytes = budgetBytes;
          out = { budgetBytes: s.budgetBytes, totalBytes: s.totalBytes };
        });
        ctx.emit('budget', out);
        return out;
      },
    },
    'texture.collectGarbage': {
      kind: 'write',
      description: 'Remove unloaded texture records (status unloaded and handle null) from state.',
      handler: (ctx) => {
        let out;
        ctx.mutate((s) => {
          const removedIds = [];
          for (const [id, tex] of Object.entries(s.textures)) {
            if (tex.status === 'unloaded' && tex.handle === null) {
              delete s.textures[id];
              removedIds.push(id);
            }
          }
          out = { removed: removedIds.length, freedRecords: removedIds.length, removedIds };
        });
        ctx.emit('gc', { removed: out.removed, freedRecords: out.freedRecords });
        return out;
      },
    },
  };

  const hooks = {
    'texture.streamChunk': {
      type: 'function_hook',
      target: 'texture.streamTexture',
      description: 'Scale streaming progress by a factor (default 0.5) before delegating to the base handler.',
      handler(ctx, args, params, meta) {
        const base = ctx.kernel.getHandler('texture.streamTexture').fn;
        const scale = typeof params.scale === 'number' ? params.scale : 0.5;
        const scaled = Math.min(1, (Number(args.progress) || 0) * scale);
        return {
          ...base(ctx, { ...args, progress: scaled }),
          hook: 'texture.streamChunk',
          originalProgress: args.progress,
        };
      },
    },
  };

  const readBudget = (() => {
    try {
      const configured = kernel?.getConfig?.('texture', 'budgetBytes');
      if (Number.isInteger(configured) && configured >= 1) return configured;
    } catch {
      // fall through to default
    }
    return CONFIG_DEFAULTS.budgetBytes;
  })();

  return {
    meta,
    initialState: () => ({
      textures: {},
      handles: {},
      nextHandle: 1,
      totalBytes: 0,
      budgetBytes: readBudget,
      stats: { loaded: 0, replaced: 0, unloaded: 0, streaming: 0, peakBytes: 0, evicted: 0 },
    }),
    config: { ...CONFIG_DEFAULTS },
    memoryRegions: [
      {
        id: REGION_ID,
        name: 'Texture streaming config (streamChunkBytes, maxStreams, maxTextureBytes, reserved)',
        baseAddress: 0x7ff600500000,
        hex: REGION_HEX,
      },
    ],
    vtables: {
      [VTABLE_SLOT]: DEFAULT_VTABLE_POINTER,
    },
    methods,
    hooks,
  };
}
