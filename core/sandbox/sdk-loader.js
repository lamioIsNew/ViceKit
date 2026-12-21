import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ViceKitError, ERROR_CODES } from '../errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SDK_DIR = path.resolve(HERE, '..', '..', 'sdk', 'luau');

export const SDK_FILES = Object.freeze([
  'vicekit.luau',
  'phonekit.luau',
  'camerakit.luau',
  'vehiclekit.luau',
  'texturekit.luau',
  'characterkit.luau',
  'npckit.luau',
  'mapkit.luau',
  'gamekit.luau',
]);

const cache = new Map();

/** Concatenate the Luau SDK prelude that is prepended to every .vck source. */
export function loadSdkPrelude({ sdkDir = DEFAULT_SDK_DIR, files = SDK_FILES } = {}) {
  const key = `${sdkDir}|${files.join(',')}`;
  if (cache.has(key)) return cache.get(key);
  const parts = [];
  for (const file of files) {
    const full = path.join(sdkDir, file);
    if (!fs.existsSync(full)) throw new ViceKitError(ERROR_CODES.VM_COMPILE, `SDK file missing: ${file}`, { file: full });
    parts.push(`-- @@sdk ${file}\n${fs.readFileSync(full, 'utf8')}\n`);
  }
  const prelude = parts.join('\n');
  cache.set(key, prelude);
  return prelude;
}

export function buildModSource(modSource, { sdkDir = DEFAULT_SDK_DIR, files = SDK_FILES } = {}) {
  return `${loadSdkPrelude({ sdkDir, files })}\n-- @@mod\n${modSource}\n`;
}

/** Relative line offset of mod source for error reporting diagnostics. */
export function sdkLineOffset({ sdkDir = DEFAULT_SDK_DIR, files = SDK_FILES } = {}) {
  return loadSdkPrelude({ sdkDir, files }).split('\n').length;
}

export function clearSdkCache() {
  cache.clear();
}
