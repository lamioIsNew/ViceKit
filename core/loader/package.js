import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { sha256, canonicalJson } from '../util.js';
import { validateSchema, formatErrors } from '../schema/validator.js';
import { createZip, readZip, extractZip, validateEntryName, ZIP_LIMITS } from './zip.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD_SCHEMA_PATH = path.resolve(HERE, '..', '..', 'sdk', 'schema', 'mod.schema.json');
const PERM_SCHEMA_PATH = path.resolve(HERE, '..', '..', 'sdk', 'schema', 'permissions.schema.json');

export const KIT_NAMES = Object.freeze(['phone', 'camera', 'vehicle', 'texture', 'character', 'npc', 'map', 'game']);

export const KIT_PERMISSIONS = Object.freeze([
  'phone.read', 'phone.write', 'camera.read', 'camera.write', 'vehicle.read', 'vehicle.write',
  'texture.read', 'texture.write', 'character.read', 'character.write', 'npc.read', 'npc.write',
  'map.read', 'map.write', 'game.read', 'game.write',
]);
export const MOD_EXTRA_PERMISSIONS = Object.freeze(['analysis.probe', 'hotpatch.apply', 'hotpatch.verify', 'hotpatch.rollback', 'runtime.snapshot', 'artifact.read', 'artifact.write']);
export const KNOWN_MOD_PERMISSIONS = Object.freeze([...KIT_PERMISSIONS, ...MOD_EXTRA_PERMISSIONS]);

export const NATIVE_EXTENSIONS = Object.freeze([
  '.exe', '.dll', '.so', '.dylib', '.sys', '.asi', '.bat', '.cmd', '.ps1', '.psm1', '.com', '.scr', '.msi',
  '.node', '.jar', '.py', '.pyc', '.js', '.mjs', '.cjs', '.vbs', '.vbe', '.lnk', '.wasm', '.o', '.obj', '.lib', '.a',
  '.elf', '.appimage', '.class', '.apk', '.dmg', '.pkg', '.deb', '.rpm', '.drv', '.ocx', '.cpl', '.hta', '.wsf', '.wsh',
]);

export const RESOURCE_EXTENSIONS = Object.freeze([
  '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ttf', '.otf', '.woff', '.woff2', '.json', '.txt', '.md', '.csv', '.yaml', '.yml',
  '.wav', '.ogg', '.mp3', '.flac', '.lang', '.atlas', '.frag', '.glsl', '.lua', '.toml', '.ini',
]);

function nativeMagic(buf) {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return 'MZ/PE';
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'ELF';
  if (buf.length >= 4) {
    const b = buf.subarray(0, 4);
    if (b.equals(Buffer.from([0xfe, 0xed, 0xfa, 0xce])) || b.equals(Buffer.from([0xce, 0xfa, 0xed, 0xfe])) || b.equals(Buffer.from([0xfe, 0xed, 0xfa, 0xcf])) || b.equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) || b.equals(Buffer.from([0xca, 0xfe, 0xba, 0xbe]))) {
      return 'Mach-O/Universal';
    }
  }
  return null;
}

function lowerExt(p) {
  return path.posix.extname(p).toLowerCase();
}

export function assertNoNativeEntry(name, data) {
  const ext = lowerExt(name);
  if (NATIVE_EXTENSIONS.includes(ext)) {
    throw new ViceKitError(ERROR_CODES.PKG_NATIVE, `native/executable file type is forbidden in packages: ${name}`, { name, extension: ext });
  }
  const magic = nativeMagic(data);
  if (magic) throw new ViceKitError(ERROR_CODES.PKG_NATIVE, `native binary signature (${magic}) is forbidden in packages: ${name}`, { name, magic });
}

function validatePathListed(p, label = 'path') {
  try {
    return validateEntryName(p, { ...ZIP_LIMITS, maxNameLength: 180 });
  } catch (err) {
    if (err instanceof ViceKitError && err.code === ERROR_CODES.PKG_TRAVERSAL) {
      throw new ViceKitError(ERROR_CODES.PKG_TRAVERSAL, `manifest ${label} contains an unsafe path: ${p}`, { path: p });
    }
    throw err;
  }
}

function validateManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, 'manifest.json must be a JSON object');
  const errors = [];
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(String(manifest.name ?? ''))) errors.push('name must match ^[a-z][a-z0-9_-]{1,31}$');
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(String(manifest.id ?? ''))) errors.push('id must be a lowercase package id (3..64 chars)');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(manifest.version ?? ''))) errors.push('version must be semver');
  if (manifest.api_version !== '1.0') errors.push("api_version must be '1.0'");
  if (typeof manifest.description !== 'string' || manifest.description.length < 1 || manifest.description.length > 2000) errors.push('description must be 1..2000 chars');
  const authorOk = (typeof manifest.author === 'string' && manifest.author.length >= 1 && manifest.author.length <= 128) || (manifest.author && typeof manifest.author === 'object' && typeof manifest.author.name === 'string' && manifest.author.name.length >= 1);
  if (!authorOk) errors.push('author must be a string or object with a name');
  if (!Array.isArray(manifest.kits) || manifest.kits.length === 0 || !manifest.kits.every((k) => KIT_NAMES.includes(k))) errors.push('kits must be a non-empty subset of phone|camera|vehicle|texture|character|npc|map|game');
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.every((p) => typeof p === 'string')) errors.push('permissions must be an array of strings');
  if (typeof manifest.entry !== 'string') errors.push('entry is required');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) errors.push('files must be a non-empty array');
  if (errors.length) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `invalid manifest: ${errors.join('; ')}`, { errors });
  const uniquePerms = [...new Set(manifest.permissions)];
  for (const perm of uniquePerms) {
    if (!KNOWN_MOD_PERMISSIONS.includes(perm)) throw new ViceKitError(ERROR_CODES.PKG_PERMISSION, `unknown or forbidden manifest permission: ${perm}`, { permission: perm });
    if (perm.includes('.')) {
      const prefix = perm.split('.')[0];
      if (KIT_NAMES.includes(prefix) && !manifest.kits.includes(prefix)) {
        throw new ViceKitError(ERROR_CODES.PKG_PERMISSION, `permission ${perm} requires kit '${prefix}' to be declared in kits`, { permission: perm });
      }
    }
  }
  // Optional schema cross-check (if schema file is available).
  if (fs.existsSync(MOD_SCHEMA_PATH)) {
    const schema = JSON.parse(fs.readFileSync(MOD_SCHEMA_PATH, 'utf8'));
    // Normalize before schema validation: unique permissions, files hashes may be absent before packaging.
    const candidate = { ...manifest, permissions: uniquePerms };
    const res = validateSchema(schema, candidate);
    if (!res.valid) {
      // Our explicit checks above are authoritative for semantics; schema adds structural checks.
      throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `manifest failed schema validation: ${formatErrors(res.errors).slice(0, 600)}`, { errors: res.errors });
    }
  }
  return { ...manifest, permissions: uniquePerms };
}

function validateFileEntry(f, seenPaths) {
  if (!f || typeof f !== 'object') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, 'manifest file entry must be an object');
  const p = validatePathListed(f.path, 'files[].path');
  if (p === 'manifest.json') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, 'manifest.json must not be listed in files');
  if (seenPaths.has(p)) throw new ViceKitError(ERROR_CODES.PKG_DUPLICATE, `duplicate manifest file path: ${p}`);
  seenPaths.add(p);
  const kind = f.kind;
  if (!['script', 'resource', 'bytecode', 'manifest'].includes(kind)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `unsupported manifest file kind '${kind}' for ${p}`);
  const ext = lowerExt(p);
  if (NATIVE_EXTENSIONS.includes(ext)) throw new ViceKitError(ERROR_CODES.PKG_NATIVE, `manifest lists forbidden native file: ${p}`);
  if (kind === 'script' && ext !== '.vck') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `script file must use .vck extension: ${p}`);
  if (kind === 'bytecode' && ext !== '.luac') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `bytecode file must use .luac extension: ${p}`);
  if (kind === 'manifest' && ext !== '.json') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `companion manifest must use .json extension: ${p}`);
  if (kind === 'resource' && !RESOURCE_EXTENSIONS.includes(ext)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `resource file extension '${ext}' is not allowed: ${p}`);
  if (f.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(f.sha256))) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `invalid sha256 for ${p}`);
  return { path: p, kind, sha256: f.sha256 ?? null };
}

/**
 * Parse and validate a .vckpkg buffer completely in memory.
 * Returns { manifest, entries: Map(name -> Buffer), files, meta, package_hash, size }.
 */
export function readPackage(buffer) {
  const zip = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const rawEntries = readZip(zip);
  const byName = new Map();
  for (const e of rawEntries) byName.set(e.name, e.data);
  if (!byName.has('manifest.json')) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, 'package is missing root manifest.json');
  let manifestRaw;
  try {
    const text = byName.get('manifest.json').toString('utf8');
    if (text.includes('\u0000')) throw new Error('NUL in manifest');
    manifestRaw = JSON.parse(text);
  } catch (err) {
    throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `manifest.json is not valid UTF-8 JSON: ${err.message}`);
  }
  const manifest = validateManifestShape(manifestRaw);
  const seen = new Set();
  const files = manifest.files.map((f) => validateFileEntry(f, seen));
  const fileMap = new Map(files.map((f) => [f.path, f]));

  // Every non-manifest archive entry must be declared; every declared file must exist.
  for (const [name, data] of byName.entries()) {
    if (name === 'manifest.json') {
      assertNoNativeEntry(name, data);
      continue;
    }
    if (!fileMap.has(name)) throw new ViceKitError(ERROR_CODES.PKG_UNLISTED, `package contains an unlisted file: ${name}`, { name });
    const f = fileMap.get(name);
    assertNoNativeEntry(name, data);
    if (f.kind === 'script') {
      if (data.includes(0)) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `script contains NUL bytes: ${name}`, { name });
      if (!isUtf8(data)) throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `script must be UTF-8: ${name}`, { name });
    }
    if (f.sha256 !== null) {
      const actual = sha256(data);
      if (actual !== f.sha256) throw new ViceKitError(ERROR_CODES.PKG_HASH, `sha256 mismatch for ${name}`, { name, expected: f.sha256, actual });
    }
  }
  for (const f of files) {
    if (!byName.has(f.path)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `manifest lists a missing file: ${f.path}`, { name: f.path });
  }
  const entryFile = fileMap.get(manifest.entry);
  if (!entryFile) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `entry file is not listed in files: ${manifest.entry}`, { entry: manifest.entry });
  if (entryFile.kind !== 'script') throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `entry file must be a script (.vck): ${manifest.entry}`);

  return {
    manifest,
    entries: byName,
    files,
    meta: {
      package_hash: sha256(zip),
      size: zip.length,
      uncompressed_size: rawEntries.reduce((s, e) => s + e.uncompressedSize, 0),
      entry_count: rawEntries.length,
      archive_entries: rawEntries.map((e) => ({ name: e.name, bytes: e.uncompressedSize, compressed_bytes: e.compressedSize })),
      manifest_hash: sha256(byName.get('manifest.json')),
    },
  };
}

export function inspectPackage(buffer) {
  const pkg = readPackage(buffer);
  return {
    manifest: pkg.manifest,
    files: pkg.files,
    meta: pkg.meta,
    summary: {
      id: pkg.manifest.id,
      name: pkg.manifest.name,
      version: pkg.manifest.version,
      entry: pkg.manifest.entry,
      kits: pkg.manifest.kits,
      permissions: pkg.manifest.permissions,
      file_count: pkg.files.length,
      package_hash: pkg.meta.package_hash,
    },
  };
}

export function validatePackageBuffer(buffer) {
  const pkg = readPackage(buffer);
  return { valid: true, summary: inspectPackage(buffer).summary, errors: [], meta: pkg.meta, manifest: pkg.manifest, pkg };
}

/** Safely extract a validated package to a temp destination; guard blocks install/game dirs. */
export function extractPackage(buffer, destDir, { guard = null } = {}) {
  const pkg = readPackage(buffer);
  const raw = readZip(buffer);
  const result = extractZip(raw, destDir, { guard });
  return { ...result, manifest: pkg.manifest };
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new ViceKitError(ERROR_CODES.PKG_SYMLINK, `symlinks are not allowed in mod sources: ${path.relative(base, full)}`);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

export function inferKind(relPath) {
  const ext = lowerExt(relPath);
  if (ext === '.vck') return 'script';
  if (ext === '.luac') return 'bytecode';
  return 'resource';
}

/**
 * Pack a mod directory into a .vckpkg. manifest.json must exist in dir; files
 * are discovered automatically, hashes computed and manifest.files updated.
 * The resulting buffer is validated with readPackage before returning.
 */
export function packDirectory(dir, { outputPath = null, mtime = new Date('2026-01-01T00:00:00Z') } = {}) {
  const root = path.resolve(dir);
  const manifestPath = path.join(root, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `manifest.json not found in ${root}`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `cannot parse manifest.json: ${err.message}`);
  }
  const outAbs = outputPath ? path.resolve(outputPath) : null;
  const allRel = walkFiles(root)
    .filter((rel) => rel !== 'manifest.json')
    .filter((rel) => !rel.endsWith('.vckpkg'))
    .filter((rel) => !outAbs || path.resolve(root, rel) !== outAbs)
    .sort();
  for (const rel of allRel) {
    if (NATIVE_EXTENSIONS.includes(lowerExt(rel))) throw new ViceKitError(ERROR_CODES.PKG_NATIVE, `native/executable file is forbidden in mod source: ${rel}`);
  }
  const declared = new Map((Array.isArray(manifest.files) ? manifest.files : []).map((f) => [f.path, f]));
  if (Array.isArray(manifest.files) && manifest.files.length > 0) {
    for (const f of manifest.files) if (!allRel.includes(f.path)) throw new ViceKitError(ERROR_CODES.PKG_MANIFEST, `manifest lists a missing file: ${f.path}`);
    for (const rel of allRel) if (!declared.has(rel)) throw new ViceKitError(ERROR_CODES.PKG_UNLISTED, `mod directory contains an unlisted file: ${rel} (add it to manifest.files or remove it)`);
  }
  const files = allRel.map((rel) => {
    const data = fs.readFileSync(path.join(root, ...rel.split('/')));
    const kind = declared.get(rel)?.kind ?? inferKind(rel);
    assertNoNativeEntry(rel, data);
    return { path: rel, kind, sha256: sha256(data) };
  });
  manifest = { ...manifest, files };
  manifest = validateManifestShape(manifest);
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const entries = [{ name: 'manifest.json', data: manifestBuf, method: 8 }, ...files.map((f) => ({ name: f.path, data: fs.readFileSync(path.join(root, ...f.path.split('/'))), method: 8 }))];
  const buffer = createZip(entries, { mtime });
  const parsed = readPackage(buffer); // full round-trip validation
  if (outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(outputPath, buffer);
  }
  return { buffer, manifest: parsed.manifest, package_hash: parsed.meta.package_hash, size: buffer.length, files: parsed.files, meta: parsed.meta, outputPath: outAbs };
}

export { MOD_SCHEMA_PATH, PERM_SCHEMA_PATH };
