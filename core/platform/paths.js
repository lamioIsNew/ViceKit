import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** Default, bounded, repository-ignored data directory for CLI runtime artifacts. */
export function defaultDataDir(env = process.env) {
  return env.VICEKIT_DATA_DIR ? path.resolve(env.VICEKIT_DATA_DIR) : path.join(REPO_ROOT, '.vicekit-data');
}

/** OS temp directory for tests/tools; always outside the repository. */
export function tempRootDir(env = process.env) {
  return env.VICEKIT_TEMP_DIR ? path.resolve(env.VICEKIT_TEMP_DIR) : path.join(os.tmpdir(), 'opencode', 'vicekit-tests');
}

export function platformInfo() {
  return {
    platform: process.platform,
    arch: process.arch,
    os_type: os.type(),
    os_release: os.release(),
    node: process.version,
    cpus: os.cpus().length,
    total_memory_bytes: os.totalmem(),
    free_memory_bytes: os.freemem(),
    temp_dir_kind: 'os-temp (outside repository)',
  };
}

/** Environment variable names used for local-only configuration (never hardcoded endpoints). */
export const ENV_KEYS = Object.freeze({
  vodaka_dir: 'VICEKIT_VODAKA_DIR',
  larp_city_dir: 'VICEKIT_LARP_CITY_DIR',
  bridge_endpoint: 'VICEKIT_BRIDGE_ENDPOINT',
  bridge_token: 'VICEKIT_BRIDGE_TOKEN',
  data_dir: 'VICEKIT_DATA_DIR',
  temp_dir: 'VICEKIT_TEMP_DIR',
});
