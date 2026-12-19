/**
 * Launcher adapter primitives.
 *
 * Everything in this module is READ-ONLY with respect to launcher install
 * directories, game directories, saves and configs. The only writes allowed
 * are guarded: InstallDirGuard refuses any write/copy touching forbidden
 * roots, and discovery never creates or mutates files on disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { meta as phoneMeta } from '../../kits/phone/index.js';

export const ATTACH_CAPABILITIES = Object.freeze([
  'read_state',
  'execute_read',
  'execute_write',
  'apply_hotpatch',
  'revert_hotpatch',
]);

const KIT_PROBE_POINTS = Object.freeze({
  phone: Object.freeze([...(phoneMeta.probePoints ?? [])]),
});

export function defaultProbePoints(kit = 'phone') {
  if (Array.isArray(kit)) return [...kit];
  if (kit && typeof kit === 'object') {
    if (Array.isArray(kit.probePoints)) return [...kit.probePoints];
    if (Array.isArray(kit.meta?.probePoints)) return [...kit.meta.probePoints];
    if (typeof kit.name === 'string') return [...(KIT_PROBE_POINTS[kit.name] ?? [])];
  }
  const key = typeof kit === 'string' ? kit : 'phone';
  return [...(KIT_PROBE_POINTS[key] ?? [])];
}

/**
 * Capabilities are only advertised when a bridge endpoint is authorized AND a
 * live process has been detected. Otherwise the adapter reports none.
 * Called with no arguments, returns the full capability catalog.
 */
export function buildCapabilities(options) {
  if (options === undefined) return [...ATTACH_CAPABILITIES];
  const { attachable = false, bridgeConfigured = false } = options ?? {};
  if (attachable && bridgeConfigured) return [...ATTACH_CAPABILITIES];
  return [];
}

const IS_WINDOWS = process.platform === 'win32';

function stripTrailingSeparators(p) {
  const parsed = path.parse(p);
  if (p.length > parsed.root.length) return p.replace(/[\\/]+$/, '');
  return p;
}

function normalizeLocalPath(p) {
  let text = String(p);
  // Normalize Win32 extended-length prefixes so they cannot bypass root checks.
  if (/^\\\\\?\\UNC\\/i.test(text)) text = `\\\\${text.slice(8)}`;
  else if (/^\\\\\?\\/i.test(text)) text = text.slice(4);
  let resolved = stripTrailingSeparators(path.resolve(text));
  // Resolve symlink/junction ancestors (best effort) so a link inside an allowed
  // directory cannot redirect a write into a protected install/game root.
  try {
    let cursor = resolved;
    const tail = [];
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
    let real = cursor;
    try {
      real = fs.realpathSync.native ? fs.realpathSync.native(cursor) : fs.realpathSync(cursor);
    } catch {
      real = cursor;
    }
    resolved = stripTrailingSeparators(tail.length > 0 ? path.join(real, ...tail) : real);
  } catch {
    // fall back to the lexical path
  }
  return resolved;
}

function foldPath(p) {
  return IS_WINDOWS ? p.toLowerCase() : p;
}

function isWithinFold(childFold, parentFold) {
  if (childFold === parentFold) return true;
  const sep = path.sep;
  const prefix = parentFold.endsWith(sep) ? parentFold : `${parentFold}${sep}`;
  return childFold.startsWith(prefix);
}

export function isPathWithin(child, parent) {
  if (!child || !parent) return false;
  try {
    return isWithinFold(foldPath(normalizeLocalPath(child)), foldPath(normalizeLocalPath(parent)));
  } catch {
    return false;
  }
}

const GAME_COPY_SEGMENT_PATTERNS = Object.freeze([
  /^game_scarlett_master\.exe$/i,
  /^gta[ _-]?6(?:\b|$)/i,
  /^gta_6_cyblk(?:\b|$)/i,
  /^grand[ _-]?theft[ _-]?auto(?:\b|$)/i,
  /^gta[ _-]?vi(?:\b|$)/i,
]);

function looksLikeGameCopy(targetPath) {
  const resolved = normalizeLocalPath(targetPath);
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  const base = path.basename(resolved);
  if (/^game_scarlett_master\.exe$/i.test(base)) return true;
  return segments.some((seg) => GAME_COPY_SEGMENT_PATTERNS.some((re) => re.test(seg)));
}

/**
 * Guard that protects launcher install dirs, game dirs, data/save/cache dirs
 * from accidental ViceKit writes or copies. Case-insensitive on Windows.
 */
export class InstallDirGuard {
  constructor({ forbiddenRoots = [] } = {}) {
    const seen = new Set();
    const roots = [];
    for (const root of Array.isArray(forbiddenRoots) ? forbiddenRoots : [forbiddenRoots]) {
      if (typeof root !== 'string' || root.trim().length === 0) continue;
      let resolved;
      try {
        resolved = normalizeLocalPath(root);
      } catch {
        continue;
      }
      const key = foldPath(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(resolved);
    }
    this.forbiddenRoots = Object.freeze(roots);
  }

  isWithin(child, parent) {
    return isPathWithin(child, parent);
  }

  findForbiddenRoot(targetPath) {
    if (typeof targetPath !== 'string' || targetPath.length === 0) return null;
    let resolved;
    try {
      resolved = normalizeLocalPath(targetPath);
    } catch {
      return null;
    }
    const targetFold = foldPath(resolved);
    for (const root of this.forbiddenRoots) {
      if (isWithinFold(targetFold, foldPath(root))) return root;
    }
    return null;
  }

  isForbidden(targetPath) {
    return this.findForbiddenRoot(targetPath) !== null;
  }

  assertWriteAllowed(targetPath) {
    if (typeof targetPath !== 'string' || targetPath.length === 0) {
      throw new ViceKitError(ERROR_CODES.ARG, 'assertWriteAllowed requires a target path');
    }
    const resolved = normalizeLocalPath(targetPath);
    const root = this.findForbiddenRoot(resolved);
    if (root) {
      throw new ViceKitError(ERROR_CODES.INSTALL_GUARD, `write inside a protected launcher/game directory is forbidden: ${resolved}`, {
        path: resolved,
        root,
      });
    }
    return true;
  }

  assertNoCopy(src, dst) {
    if (typeof src !== 'string' || typeof dst !== 'string' || !src || !dst) {
      throw new ViceKitError(ERROR_CODES.ARG, 'assertNoCopy requires source and destination paths');
    }
    const resolvedSrc = normalizeLocalPath(src);
    const resolvedDst = normalizeLocalPath(dst);
    const srcRoot = this.findForbiddenRoot(resolvedSrc);
    if (srcRoot) {
      throw new ViceKitError(ERROR_CODES.COPY_DENIED, 'copying from a protected launcher/game directory is forbidden', {
        src: resolvedSrc,
        dst: resolvedDst,
        root: srcRoot,
      });
    }
    const dstRoot = this.findForbiddenRoot(resolvedDst);
    if (dstRoot) {
      throw new ViceKitError(ERROR_CODES.COPY_DENIED, 'copying into a protected launcher/game directory is forbidden', {
        src: resolvedSrc,
        dst: resolvedDst,
        root: dstRoot,
      });
    }
    if (looksLikeGameCopy(resolvedSrc)) {
      throw new ViceKitError(ERROR_CODES.COPY_DENIED, 'copying game files is forbidden; ViceKit never copies the game', {
        src: resolvedSrc,
        dst: resolvedDst,
        reason: 'game_copy_source',
      });
    }
    if (looksLikeGameCopy(resolvedDst)) {
      throw new ViceKitError(ERROR_CODES.COPY_DENIED, 'destination looks like a game copy; ViceKit never copies the game', {
        src: resolvedSrc,
        dst: resolvedDst,
        reason: 'game_copy_destination',
      });
    }
    return true;
  }
}

function normalizeProcessEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawPid = entry.pid ?? entry.ProcessId ?? entry.processId ?? entry.PID;
  const pidNum = Number(rawPid);
  const pid = Number.isFinite(pidNum) ? pidNum : null;
  const executablePath = entry.executablePath ?? entry.executable_path ?? entry.ExecutablePath ?? entry.path ?? null;
  const rawName = entry.name ?? entry.Name ?? entry.processName ?? '';
  const name = typeof rawName === 'string' && rawName.length > 0
    ? rawName
    : executablePath
      ? path.basename(String(executablePath))
      : '';
  const commandLine = entry.commandLine ?? entry.command_line ?? entry.CommandLine ?? entry.cmd ?? null;
  return {
    pid,
    name,
    executablePath: typeof executablePath === 'string' && executablePath.length > 0 ? executablePath : null,
    commandLine: typeof commandLine === 'string' && commandLine.length > 0 ? commandLine : null,
  };
}

function matchesName(name, matcherRegex) {
  if (matcherRegex.global || matcherRegex.sticky) matcherRegex.lastIndex = 0;
  return matcherRegex.test(name);
}

function queryWindowsProcesses(matcherRegex) {
  return new Promise((resolve) => {
    const escaped = matcherRegex.source.replace(/'/g, "''");
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -match '${escaped}' } | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          const text = typeof stdout === 'string' ? stdout.trim() : '';
          if (!text) {
            resolve([]);
            return;
          }
          try {
            const parsed = JSON.parse(text);
            const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
            resolve(list.map(normalizeProcessEntry).filter(Boolean));
          } catch {
            resolve([]);
          }
        },
      );
    } catch {
      resolve([]);
    }
  });
}

/**
 * Read-only process discovery.
 * On Windows uses PowerShell Win32_Process query via execFile (8s timeout,
 * hidden window). Failures resolve to []. `provider` can be injected in tests:
 * async () => [{pid, name, executablePath, commandLine}].
 */
export async function discoverProcesses(matcherRegex, { provider = null } = {}) {
  const regex = matcherRegex instanceof RegExp ? matcherRegex : new RegExp(String(matcherRegex), 'i');
  let entries;
  if (typeof provider === 'function') {
    try {
      entries = await provider();
    } catch {
      entries = [];
    }
  } else if (IS_WINDOWS) {
    entries = await queryWindowsProcesses(regex);
  } else {
    entries = [];
  }
  const normalized = (Array.isArray(entries) ? entries : []).map(normalizeProcessEntry).filter(Boolean);
  return normalized.filter((entry) => entry.name && matchesName(entry.name, regex));
}

/** Read a JSON file without throwing; returns null on missing/corrupt files. */
export function readJsonIfExists(file) {
  try {
    if (!file) return null;
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (!text.trim()) return null;
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Bounded tail read (never loads more than maxBytes from disk). */
export function tailText(file, maxBytes = 256 * 1024) {
  let fd;
  try {
    if (!file) return '';
    const st = fs.statSync(file);
    if (!st.isFile()) return '';
    const limit = Math.max(0, Number.isFinite(maxBytes) ? Math.trunc(maxBytes) : 0);
    if (limit === 0 || st.size === 0) return '';
    const start = Math.max(0, st.size - limit);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    const read = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function readHeadText(file, maxBytes = 64 * 1024) {
  try {
    if (!file) return '';
    const st = fs.statSync(file);
    if (!st.isFile()) return '';
    const len = Math.min(st.size, Math.max(0, maxBytes));
    if (len === 0) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveMaybe(base, p) {
  if (typeof p !== 'string' || p.trim().length === 0) return null;
  const trimmed = p.trim();
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(base, trimmed);
}

function exeFromCommandLine(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return null;
  const trimmed = commandLine.trim();
  const quoted = trimmed.match(/^"([^"]+)"|^'([^']+)'/);
  if (quoted) return quoted[1] ?? quoted[2] ?? null;
  const first = trimmed.split(/\s+/)[0];
  return first && /\.exe$/i.test(first) ? first : null;
}

function processPaths(proc) {
  const out = [];
  if (proc.executablePath) out.push(path.resolve(proc.executablePath));
  const fromCmd = exeFromCommandLine(proc.commandLine);
  if (fromCmd) {
    const resolved = path.resolve(fromCmd);
    if (!out.some((p) => foldPath(p) === foldPath(resolved))) out.push(resolved);
  }
  return out;
}

function pickNewestLog(rootDir, rootLogPatterns) {
  const candidates = [];
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (rootLogPatterns.some((re) => re.test(entry.name))) {
        candidates.push(path.join(rootDir, entry.name));
      }
    }
  } catch {
    // root not listable
  }
  const logsDir = path.join(rootDir, 'logs');
  try {
    if (isDirectory(logsDir)) {
      for (const entry of fs.readdirSync(logsDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.log$/i.test(entry.name)) candidates.push(path.join(logsDir, entry.name));
      }
    }
  } catch {
    // logs dir not listable
  }
  let best = null;
  for (const file of candidates) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtimeMs || (st.mtimeMs === best.mtimeMs && file.localeCompare(best.file) > 0)) {
        best = { file, mtimeMs: st.mtimeMs };
      }
    } catch {
      // ignore disappearing file
    }
  }
  return best?.file ?? null;
}

function extractVersionFromHeadings(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const heading = line.match(/^\s{0,3}#{1,3}\s+(.+)$/);
    if (!heading) continue;
    const version = heading[1].match(/\b[vV]?(\d+\.\d+(?:\.\d+)*)\b/);
    if (version) return version[1];
  }
  return null;
}

function detectLauncherVersion({ rootDir, logText, launcherNameRegex, exePaths }) {
  const changelog = readHeadText(path.join(rootDir, 'CHANGELOG.md'), 64 * 1024);
  if (changelog) {
    const v = extractVersionFromHeadings(changelog);
    if (v) return v;
  }
  const readme = readHeadText(path.join(rootDir, 'README.md'), 64 * 1024);
  if (readme) {
    const fromHeading = extractVersionFromHeadings(readme);
    if (fromHeading) return fromHeading;
    const named = new RegExp(`\\b(?:${launcherNameRegex})\\b[^\\r\\n\\d]{0,24}v?(\\d+\\.\\d+\\.\\d+)\\b`, 'i').exec(readme);
    if (named) return named[1];
    const explicit = /\bversion\b[^\r\n\d]{0,16}v?(\d+\.\d+\.\d+)\b/i.exec(readme);
    if (explicit) return explicit[1];
  }
  if (logText) {
    const named = new RegExp(`\\b(?:${launcherNameRegex})\\b[^\\r\\n\\d]{0,24}v?(\\d+\\.\\d+(?:\\.\\d+)?)\\b`, 'i').exec(logText);
    if (named) return named[1];
    const explicit = /\b(?:launcher\s+)?version\s*[:=]\s*v?(\d+\.\d+(?:\.\d+)?)\b/i.exec(logText);
    if (explicit) return explicit[1];
  }
  for (const exePath of exePaths) {
    try {
      const base = path.basename(exePath);
      const m = /v?(\d+\.\d+\.\d+)/.exec(base);
      if (m) return m[1];
    } catch {
      // ignore bad path
    }
  }
  return 'unknown';
}

function parseCompatLog(logText) {
  const series = /\bSeries\s+([XS])\s+v?([0-9]+(?:\.[0-9]+)+)\b/i.exec(logText);
  const buildId = /(?:VODKA|LARP(?:[-_ ]?CITY)?)[-_ ]?BUILD[-_ ]?ID\s*[:=]\s*([^\r\n]+)/i.exec(logText);
  const gameVersion = /\bgame[_\s-]?version\s*[:=]\s*v?([0-9]+(?:\.[0-9]+)+)\b/i.exec(logText);
  const parts = [];
  if (series) parts.push(`Series ${series[1].toUpperCase()} ${series[2]}`);
  if (buildId) parts.push(`BUILD-ID: ${buildId[1].trim()}`);
  const build = parts.length > 0 ? parts.join(' | ') : null;
  const detected = series ? series[2] : gameVersion ? gameVersion[1] : null;
  return { build, detectedGameVersion: detected };
}

function notInstalledReport({ launcherName, envKeys, compatType, kit, diskBudget, notes }) {
  const reason = `${launcherName} installation was not found; set ${envKeys.join(' or ')} or run the launcher`;
  return {
    launcher: launcherName,
    available: false,
    state: 'NOT_INSTALLED',
    rootDir: null,
    gameDir: null,
    launcherPid: null,
    gamePid: null,
    compatLayer: {
      type: compatType,
      build: null,
      version: 'unknown',
      source: 'process+launcher-config+logs',
    },
    attachable: false,
    attachReason: reason,
    attachCapabilities: [],
    probePoints: defaultProbePoints(kit),
    versionCheck: {
      supported: false,
      expected: '1.0.2.1',
      detected: null,
      note: `${launcherName} is not installed; expected game version 1.0.2.1`,
    },
    guard: { forbiddenRoots: [], writable: false },
    diskBudget: diskBudget ?? null,
    notes: [...notes, reason],
  };
}

/**
 * Shared read-only discovery for Wine-like Xbox Series compatibility launchers.
 * @param {object} cfg
 */
export async function discoverCompatLauncher(cfg) {
  const {
    launcherName,
    envKeys,
    launcherProcessRegex,
    gameProcessRegex,
    combinedProcessRegex,
    compatType,
    launcherNameRegex,
    rootLogPatterns,
    configFileName = 'launcher-config.json',
    rootDir: optRootDir = null,
    gameDir: optGameDir = null,
    env = process.env,
    processProvider = null,
    kit = 'phone',
    diskBudget = null,
  } = cfg;

  const safeEnv = env && typeof env === 'object' ? env : {};
  const notes = [];

  // Single read-only process query; partition locally.
  const allProcs = await discoverProcesses(combinedProcessRegex, { provider: processProvider });
  const launcherProcs = allProcs.filter((p) => {
    launcherProcessRegex.lastIndex = 0;
    return launcherProcessRegex.test(p.name);
  });
  const rawGameProcs = allProcs.filter((p) => {
    gameProcessRegex.lastIndex = 0;
    return gameProcessRegex.test(p.name);
  });

  // Root resolution: explicit option > env > dirname of launcher executable.
  let configuredRoot = null;
  for (const key of ['rootDir', ...envKeys.map((k) => `env:${k}`)]) {
    if (key === 'rootDir') {
      if (typeof optRootDir === 'string' && optRootDir.trim()) configuredRoot = optRootDir.trim();
    } else {
      const envKey = key.slice(4);
      const val = safeEnv[envKey];
      if (!configuredRoot && typeof val === 'string' && val.trim()) configuredRoot = val.trim();
    }
  }
  let procRoot = null;
  const procExePaths = [];
  for (const proc of launcherProcs) {
    if (proc.executablePath) procExePaths.push(path.resolve(proc.executablePath));
    if (!procRoot) {
      const exe = proc.executablePath ? path.resolve(proc.executablePath) : exeFromCommandLine(proc.commandLine);
      if (exe) {
        const dir = path.dirname(path.resolve(exe));
        if (isDirectory(dir)) procRoot = dir;
      }
    }
  }

  let rootDir = null;
  if (configuredRoot) {
    const resolved = path.resolve(configuredRoot);
    if (isDirectory(resolved)) {
      rootDir = resolved;
    } else {
      notes.push(`configured install directory does not exist: ${resolved}`);
      if (procRoot) rootDir = procRoot;
    }
  } else if (procRoot) {
    rootDir = procRoot;
  }

  if (!rootDir) {
    notes.push(`no ${launcherName} root directory found (${envKeys.join(', ')} or running process)`);
    return notInstalledReport({ launcherName, envKeys, compatType, kit, diskBudget, notes });
  }

  // Read launcher-config.json (never modified).
  const configPath = path.join(rootDir, configFileName);
  const config = readJsonIfExists(configPath);
  if (!config) notes.push(`${configFileName} not found or unreadable in install root`);
  const pathsCfg = config && typeof config.paths === 'object' && config.paths !== null ? config.paths : config ?? {};

  const configGameDir = resolveMaybe(rootDir, pathsCfg.gameDir);
  const envGameDir = resolveMaybe(rootDir, safeEnv.VICEKIT_GAME_DIR);
  const optGameDirResolved = resolveMaybe(rootDir, optGameDir);
  const dataDir = resolveMaybe(rootDir, pathsCfg.dataDir);
  const cacheDir = resolveMaybe(rootDir, pathsCfg.cacheDir);

  const findGameExeDir = (dir) => {
    if (!dir) return null;
    for (const candidate of [dir, path.join(dir, 'game'), path.join(dir, 'Game')]) {
      if (isFile(path.join(candidate, 'game_scarlett_master.exe'))) return candidate;
    }
    return null;
  };

  let gameDir = null;
  for (const candidate of [optGameDirResolved, configGameDir, envGameDir]) {
    if (candidate && isDirectory(candidate)) {
      gameDir = candidate;
      break;
    }
  }
  if (!gameDir) {
    for (const candidate of [configGameDir, envGameDir, optGameDirResolved, rootDir]) {
      const found = findGameExeDir(candidate);
      if (found) {
        gameDir = found;
        break;
      }
    }
  }
  if (configGameDir && !isDirectory(configGameDir)) {
    notes.push(`configured gameDir does not exist on disk: ${configGameDir}`);
  }
  if (pathsCfg.gameDir && configGameDir && !isPathWithin(configGameDir, rootDir)) {
    notes.push('launcher-config paths.gameDir points outside the install root; both directories are protected read-only');
  }

  // Game process matching: executable path or command line under root/gameDir.
  const filterGameProcs = (candidateGameDir) =>
    rawGameProcs.filter((proc) => {
      const paths = processPaths(proc);
      if (paths.length === 0) return false;
      return paths.some(
        (p) =>
          isPathWithin(p, rootDir) ||
          (candidateGameDir && isPathWithin(p, candidateGameDir)),
      );
    });
  let gameProcs = filterGameProcs(gameDir);
  if (gameProcs.length === 0 && !gameDir) {
    // No configured gameDir: already covered by rootDir check above.
    gameProcs = [];
  }
  if (!gameDir && gameProcs.length > 0) {
    const exe = processPaths(gameProcs[0])[0];
    if (exe) gameDir = path.dirname(exe);
  }
  if (!gameDir) {
    notes.push('game_scarlett_master.exe not found in configured gameDir, VICEKIT_GAME_DIR or install root');
  }

  const launcherPid = launcherProcs.length > 0 ? launcherProcs[0].pid ?? null : null;
  const gamePid = gameProcs.length > 0 ? gameProcs[0].pid ?? null : null;

  let state;
  if (gamePid !== null) state = 'GAME_RUNNING';
  else if (launcherProcs.length > 0) state = 'LAUNCHER_RUNNING';
  else state = 'INSTALLED_NOT_RUNNING';

  // Protected roots: prefer discovered root, then game/data/cache dirs.
  const forbiddenRoots = [];
  const seenRoots = new Set();
  for (const candidate of [rootDir, gameDir, dataDir, cacheDir]) {
    if (!candidate) continue;
    let resolved;
    try {
      resolved = normalizeLocalPath(candidate);
    } catch {
      continue;
    }
    const key = foldPath(resolved);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    forbiddenRoots.push(resolved);
  }

  // Logs: newest RTXMFG-*.log in root or logs/*.log, bounded tail read.
  const logFile = pickNewestLog(rootDir, rootLogPatterns);
  let logText = '';
  if (logFile) {
    logText = tailText(logFile, 256 * 1024);
  } else {
    notes.push('no launcher log found; build and game version may be unknown');
  }
  const parsedLog = parseCompatLog(logText);
  const version = detectLauncherVersion({
    rootDir,
    logText,
    launcherNameRegex,
    exePaths: procExePaths,
  });

  const expectedVersion = '1.0.2.1';
  const detectedVersion = parsedLog.detectedGameVersion;
  const versionSupported = detectedVersion === expectedVersion;
  const versionNote = detectedVersion === null
    ? `game version not detected in launcher logs; expected ${expectedVersion}`
    : versionSupported
      ? `detected game version ${detectedVersion} matches expected ${expectedVersion}`
      : `detected game version ${detectedVersion}; expected ${expectedVersion}`;

  // Attachability: endpoint AND running game process. Never claim otherwise.
  const bridgeEndpoint = typeof safeEnv.VICEKIT_BRIDGE_ENDPOINT === 'string' && safeEnv.VICEKIT_BRIDGE_ENDPOINT.trim()
    ? safeEnv.VICEKIT_BRIDGE_ENDPOINT.trim()
    : null;
  const bridgeConfigured = Boolean(bridgeEndpoint);
  let attachable = false;
  let attachReason;
  if (!bridgeConfigured) {
    attachReason = 'no authorized bridge endpoint; ViceKit does not inject native mods or modify install directories';
  } else if (gamePid === null) {
    attachReason = `${launcherName} game process is not running`;
  } else {
    attachable = true;
    attachReason = 'authorized bridge endpoint configured and game process detected; attach via LiveBridge without injection';
  }
  const attachCapabilities = buildCapabilities({ attachable, bridgeConfigured });

  return {
    launcher: launcherName,
    available: true,
    state,
    rootDir,
    gameDir: gameDir ?? null,
    launcherPid,
    gamePid,
    compatLayer: {
      type: compatType,
      build: parsedLog.build,
      version,
      source: 'process+launcher-config+logs',
    },
    attachable,
    attachReason,
    attachCapabilities,
    probePoints: defaultProbePoints(kit),
    versionCheck: {
      supported: versionSupported,
      expected: expectedVersion,
      detected: detectedVersion,
      note: versionNote,
    },
    guard: { forbiddenRoots, writable: false },
    diskBudget: diskBudget ?? null,
    notes,
  };
}

/**
 * Base launcher adapter. Subclasses implement discover() using read-only
 * process queries and bounded file reads.
 */
export class LauncherAdapter {
  constructor({
    rootDir = null,
    gameDir = null,
    processProvider = null,
    env = process.env,
    clock = () => new Date(),
    kit = 'phone',
    diskBudget = null,
  } = {}) {
    this.rootDir = rootDir || null;
    this.gameDir = gameDir || null;
    this.processProvider = processProvider || null;
    this.env = env ?? {};
    this.clock = typeof clock === 'function' ? clock : () => new Date();
    this.kit = kit ?? 'phone';
    this.diskBudget = diskBudget ?? null;
  }

  get launcher() {
    return 'Launcher';
  }

  async discover() {
    throw new ViceKitError(ERROR_CODES.UNSUPPORTED, `${this.constructor.name}.discover() is not implemented`);
  }

  createGuard(report) {
    return new InstallDirGuard({ forbiddenRoots: report?.guard?.forbiddenRoots ?? [] });
  }
}
