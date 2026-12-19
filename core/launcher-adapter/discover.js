import { ViceKitError, ERROR_CODES } from '../errors.js';
import { nowIso } from '../util.js';
import { InstallDirGuard } from './base.js';
import { VodakaAdapter } from './vodaka.js';
import { LarpCompatAdapter } from './larp-city.js';

function clockIso(clock) {
  if (typeof clock !== 'function') return nowIso();
  try {
    const value = clock();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  } catch {
    // fall through
  }
  return nowIso();
}

function larpRootFrom(rootDirs) {
  if (!rootDirs || typeof rootDirs !== 'object') return null;
  return rootDirs.larpCity ?? rootDirs.larp_city ?? rootDirs['larp-city'] ?? rootDirs.larp ?? null;
}

/**
 * Discover both supported launchers in parallel using read-only queries.
 * @param {{processProvider?: Function, env?: Record<string,string>, rootDirs?: {vodaka?: string, larpCity?: string}, kit?: string, clock?: Function, diskBudget?: number|null}} [options]
 */
export async function discoverLaunchers({
  processProvider = null,
  env = process.env,
  rootDirs = {},
  kit = 'phone',
  clock = null,
  diskBudget = null,
} = {}) {
  const safeRootDirs = rootDirs && typeof rootDirs === 'object' ? rootDirs : {};
  const vodakaAdapter = new VodakaAdapter({
    rootDir: safeRootDirs.vodaka ?? null,
    processProvider,
    env,
    clock: clock ?? (() => new Date()),
    kit,
    diskBudget,
  });
  const larpCityAdapter = new LarpCompatAdapter({
    rootDir: larpRootFrom(safeRootDirs),
    processProvider,
    env,
    clock: clock ?? (() => new Date()),
    kit,
    diskBudget,
  });
  const [vodaka, larpCity] = await Promise.all([vodakaAdapter.discover(), larpCityAdapter.discover()]);
  return {
    vodaka,
    larpCity,
    discoveredAt: clockIso(clock),
  };
}

/**
 * Discover one launcher by name ('vodaka' | 'larp-city').
 */
export async function discoverLauncher(name, opts = {}) {
  const normalized = String(name ?? '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  const rootDirs = opts.rootDirs && typeof opts.rootDirs === 'object' ? opts.rootDirs : {};
  const common = {
    processProvider: opts.processProvider ?? opts.provider ?? null,
    env: opts.env ?? process.env,
    clock: opts.clock ?? (() => new Date()),
    kit: opts.kit ?? 'phone',
    diskBudget: opts.diskBudget ?? null,
    rootDir: opts.rootDir ?? null,
    gameDir: opts.gameDir ?? null,
  };
  if (normalized === 'vodaka' || normalized === 'vodka') {
    const adapter = new VodakaAdapter({ ...common, rootDir: common.rootDir ?? rootDirs.vodaka ?? null });
    return adapter.discover();
  }
  if (normalized === 'larp-city' || normalized === 'larpcity' || normalized === 'larp') {
    const adapter = new LarpCompatAdapter({ ...common, rootDir: common.rootDir ?? larpRootFrom(rootDirs) });
    return adapter.discover();
  }
  throw new ViceKitError(ERROR_CODES.UNSUPPORTED, `unknown launcher: ${String(name)}`, { launcher: name });
}

function collectForbiddenRoots(value, out, seen) {
  if (!value) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectForbiddenRoots(item, out, seen);
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (value.guard && Array.isArray(value.guard.forbiddenRoots)) {
    for (const root of value.guard.forbiddenRoots) if (typeof root === 'string') out.push(root);
  }
  if (Array.isArray(value.forbiddenRoots)) {
    for (const root of value.forbiddenRoots) if (typeof root === 'string') out.push(root);
  }
  if (value.vodaka) collectForbiddenRoots(value.vodaka, out, seen);
  if (value.larpCity) collectForbiddenRoots(value.larpCity, out, seen);
  if (Array.isArray(value.reports)) collectForbiddenRoots(value.reports, out, seen);
}

/**
 * Build a single InstallDirGuard from discovery result(s). Accepts a single
 * report, an array of reports or {vodaka, larpCity}.
 */
export function createGuardFor(discoveredOrReports) {
  const roots = [];
  collectForbiddenRoots(discoveredOrReports, roots, new Set());
  return new InstallDirGuard({ forbiddenRoots: roots });
}
