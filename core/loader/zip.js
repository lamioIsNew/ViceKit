import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ViceKitError, ERROR_CODES } from '../errors.js';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;
const FLAG_ENCRYPTED = 0x0001;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, day };
}

export const ZIP_LIMITS = Object.freeze({
  maxEntries: 256,
  maxEntryBytes: 4 * 1024 * 1024,
  maxUncompressedBytes: 16 * 1024 * 1024,
  maxPackageBytes: 8 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxNameLength: 240,
});

/**
 * Validate a ZIP entry name. Rejects absolute paths, drive letters, backslashes,
 * empty/dot/dot-dot segments and over-long names. Returns the normalized
 * forward-slash relative path.
 */
export function validateEntryName(name, limits = ZIP_LIMITS) {
  if (typeof name !== 'string' || name.length === 0) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'ZIP entry name is empty');
  if (name.length > limits.maxNameLength) throw new ViceKitError(ERROR_CODES.PKG_SIZE, `ZIP entry name too long (${name.length})`, { name: name.slice(0, 40) });
  if (name.includes('\0')) throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry name contains NUL', { name });
  if (name.includes('\\')) throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry name contains backslash', { name });
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.startsWith('//')) {
    throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'absolute ZIP entry paths are forbidden', { name });
  }
  if (/[\x00-\x1f\x7f:*?"<>|]/.test(name)) throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry name contains forbidden characters', { name });
  const segments = name.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry path traversal or empty segment is forbidden', { name });
  }
  for (const seg of segments) {
    if (/[. ]$/.test(seg)) throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry segment must not end with dot or space', { name });
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(seg)) {
      throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, 'ZIP entry uses a reserved Windows device name', { name });
    }
  }
  if (name.endsWith('/')) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'directory entries are not allowed in ViceKit packages', { name });
  return segments.join('/');
}

/**
 * Create a ZIP buffer from entries [{ name, data, method?: 0|8, mode?: number, mtime?: Date }].
 * Default method is deflate (8). File names are UTF-8; unix regular-file mode 0644 is recorded.
 */
export function createZip(entries, { mtime = new Date('2026-01-01T00:00:00Z') } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const seen = new Set();
  for (const entry of entries) {
    const name = validateEntryName(entry.name);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ViceKitError(ERROR_CODES.PKG_DUPLICATE, `duplicate ZIP entry: ${name}`);
    seen.add(key);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8');
    const method = entry.method ?? 8;
    if (method !== 0 && method !== 8) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `unsupported ZIP method ${method}`);
    const compressed = method === 8 ? deflateRawSync(data, { level: 9 }) : data;
    const crc = crc32(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const { time, day } = dosDateTime(entry.mtime ?? mtime);
    const mode = entry.mode ?? 0o100644;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // unix host, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

/**
 * Parse a ZIP buffer defensively. No extraction to disk happens here.
 * Returns [{ name, data, method, crc, compressedSize, uncompressedSize, externalAttrs, unixMode }].
 */
export function readZip(buffer, options = {}) {
  // Accept either `{ limits: {...} }` or the limit keys directly (tools call both forms).
  const lim = { ...ZIP_LIMITS, ...(options.limits ?? options) };
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'buffer is too small to be a ZIP archive');
  if (buf.length > lim.maxPackageBytes) throw new ViceKitError(ERROR_CODES.PKG_SIZE, `package exceeds ${lim.maxPackageBytes} bytes`, { size: buf.length });
  const eocd = findEocd(buf);
  if (eocd < 0) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'ZIP end-of-central-directory record not found');
  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countDisk = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0 || countDisk !== count) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'multi-disk ZIP archives are not supported');
  if (count > lim.maxEntries) throw new ViceKitError(ERROR_CODES.PKG_SIZE, `package has too many entries (${count} > ${lim.maxEntries})`);
  if (cdOffset + cdSize > eocd) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'central directory bounds are invalid');

  const entries = [];
  const seen = new Set();
  let totalUncompressed = 0;
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > cdOffset + cdSize) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'truncated central directory');
    if (buf.readUInt32LE(pos) !== SIG_CENTRAL) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'invalid central directory signature');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    if (nameStart + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, 'central directory entry exceeds bounds');
    const rawName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const name = validateEntryName(rawName, lim);
    pos = nameStart + nameLen + extraLen + commentLen;

    // Case-insensitive duplicate check: Windows extraction would otherwise alias names.
    const nameKey = name.toLowerCase();
    if (seen.has(nameKey)) throw new ViceKitError(ERROR_CODES.PKG_DUPLICATE, `duplicate ZIP entry: ${name}`);
    seen.add(nameKey);
    if (flags & FLAG_ENCRYPTED) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `encrypted ZIP entry is not supported: ${name}`);
    if (method !== 0 && method !== 8) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `unsupported ZIP compression method ${method} for ${name}`);
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) throw new ViceKitError(ERROR_CODES.PKG_SYMLINK, `symlink entry is forbidden: ${name}`, { name });
    if (fileType === 0o040000) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `directory entry is forbidden: ${name}`, { name });
    if (fileType !== 0 && (fileType & 0o170000) !== 0o100000) {
      throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `special file entry is forbidden: ${name}`, { name, unixMode: unixMode.toString(8) });
    }
    if (uncompSize > lim.maxEntryBytes) throw new ViceKitError(ERROR_CODES.PKG_SIZE, `entry ${name} exceeds per-entry size limit`, { name, uncompSize, limit: lim.maxEntryBytes });
    if (compSize > lim.maxPackageBytes) throw new ViceKitError(ERROR_CODES.PKG_SIZE, `entry ${name} compressed size is invalid`, { name, compSize });
    if (uncompSize > 1024 * 1024 && compSize > 0 && uncompSize / compSize > lim.maxCompressionRatio) {
      throw new ViceKitError(ERROR_CODES.PKG_SIZE, `entry ${name} exceeds compression-ratio limit (possible zip bomb)`, { name, uncompSize, compSize });
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > lim.maxUncompressedBytes) throw new ViceKitError(ERROR_CODES.PKG_SIZE, 'package uncompressed size exceeds limit', { totalUncompressed, limit: lim.maxUncompressedBytes });

    if (localOffset + 30 > buf.length) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `local header out of bounds for ${name}`);
    if (buf.readUInt32LE(localOffset) !== SIG_LOCAL) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `invalid local header signature for ${name}`);
    const localFlags = buf.readUInt16LE(localOffset + 6);
    const localMethod = buf.readUInt16LE(localOffset + 8);
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompSize = buf.readUInt32LE(localOffset + 18);
    const localUncompSize = buf.readUInt32LE(localOffset + 22);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    if (localName !== rawName) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `local/central filename mismatch for ${name}`);
    if (localMethod !== method) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `local/central compression method mismatch for ${name}`);
    // Without the data-descriptor flag (bit 3) local CRC/sizes must agree with the central directory.
    if ((localFlags & 0x0008) === 0) {
      if (localCrc !== crc || localCompSize !== compSize || localUncompSize !== uncompSize) {
        throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `local/central size or CRC mismatch for ${name}`);
      }
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `entry data out of bounds for ${name}`);
    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      if (compSize !== uncompSize) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `stored entry size mismatch for ${name}`);
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: lim.maxEntryBytes + 1 });
      } catch (err) {
        if (err?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than/i.test(String(err?.message))) {
          throw new ViceKitError(ERROR_CODES.PKG_SIZE, `entry ${name} expands beyond per-entry limit`, { name });
        }
        throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `invalid deflate stream for ${name}: ${err.message}`, { name });
      }
    }
    if (data.length !== uncompSize) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `uncompressed size mismatch for ${name}`, { name, expected: uncompSize, actual: data.length });
    const actualCrc = crc32(data);
    if (actualCrc !== crc) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `CRC32 mismatch for ${name}`, { name, expected: crc, actual: actualCrc });
    entries.push({ name, data, method, crc, compressedSize: compSize, uncompressedSize: uncompSize, externalAttrs, unixMode });
  }
  return entries;
}

/** Extract already-validated entries to destDir with containment check + optional InstallDirGuard. */
export function extractZip(entries, destDir, { guard = null } = {}) {
  const root = path.resolve(destDir);
  fs.mkdirSync(root, { recursive: true });
  for (const entry of entries) {
    const target = path.resolve(root, ...entry.name.split('/'));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, `extraction target escapes destination: ${entry.name}`);
    }
    if (guard) guard.assertWriteAllowed(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, entry.data, { mode: 0o644, flag: 'wx' });
    fs.renameSync(tmp, target);
  }
  return { destDir: root, files: entries.map((e) => e.name) };
}

export function listZipEntries(buffer) {
  const entries = readZip(buffer);
  return entries.map((e) => ({ name: e.name, bytes: e.uncompressedSize, compressed_bytes: e.compressedSize, method: e.method }));
}
