import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ERROR_CODES } from './errors.js';

export const nowIso = () => new Date().toISOString();

export function shortId(prefix, bytes = 6) {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function uuid() {
  return randomUUID();
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function stableSortKeys(value) {
  if (Array.isArray(value)) return value.map(stableSortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSortKeys(value[key]);
    return out;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(stableSortKeys(value));
}

export function hashObject(value) {
  return sha256(canonicalJson(value));
}

export function deepClone(value) {
  if (value === undefined) return undefined;
  return structuredClone(value);
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function getPath(obj, path, fallback = undefined) {
  if (!path) return obj;
  const parts = Array.isArray(path) ? path : String(path).split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return fallback;
    cur = cur[part];
  }
  return cur === undefined ? fallback : cur;
}

export function setPath(obj, path, value) {
  const parts = Array.isArray(path) ? path : String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] === null || typeof cur[p] !== 'object') cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

/**
 * Permission matching: exact grant, `<namespace>.*` wildcard, or global `*`.
 * Permissions are strings such as `phone.read`, `phone.write`, `hotpatch.apply`.
 */
export function permissionMatches(grant, required) {
  if (!grant || !required) return false;
  if (grant === '*' || grant === required) return true;
  if (grant.endsWith('.*')) {
    const prefix = grant.slice(0, -1); // keep the dot
    return required.startsWith(prefix);
  }
  if (grant.endsWith('*') && !grant.endsWith('.*')) {
    return required.startsWith(grant.slice(0, -1));
  }
  return false;
}

export function hasPermission(grants, required) {
  if (required === null || required === undefined) return true;
  if (Array.isArray(required)) return required.every((r) => hasPermission(grants, r));
  const list = grants instanceof Set ? [...grants] : Array.isArray(grants) ? grants : [];
  return list.some((g) => permissionMatches(g, required));
}

export function missingPermissions(grants, requiredList) {
  const reqs = Array.isArray(requiredList) ? requiredList : [requiredList];
  return reqs.filter((r) => r && !hasPermission(grants, r));
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ensureArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

export function assertSafeId(value, label = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(value)) {
    const err = new Error(`invalid ${label}: expected 1..128 chars of [A-Za-z0-9._:@/-]`);
    err.code = ERROR_CODES.ARG;
    throw err;
  }
  return value;
}

export function tally(items, keyFn) {
  const out = {};
  for (const item of items) {
    const key = keyFn(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
