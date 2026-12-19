import { LauncherAdapter, InstallDirGuard, discoverCompatLauncher } from './base.js';

export const LARP_CITY_LAUNCHER_NAME = 'Larp-City';
export const LARP_CITY_ENV_KEYS = Object.freeze(['VICEKIT_LARP_CITY_DIR', 'LARP_CITY_DIR']);
export const LARP_CITY_COMPAT_TYPE = 'Larp-City/larp HLE (Wine-like Xbox Series compatibility layer)';

const LAUNCHER_PROCESS_RE = /^larp(city)?(-launcher)?\.exe$/i;
const GAME_PROCESS_RE = /^game_scarlett_master\.exe$/i;
const COMBINED_PROCESS_RE = /^(?:larp(?:city)?(?:-launcher)?|game_scarlett_master)\.exe$/i;
const ROOT_LOG_PATTERNS = [/^RTXMFG-larp.*\.log$/i];

/**
 * Read-only discovery adapter for the Larp-City compatibility launcher.
 * Never copies game files or writes to install/game/data/config locations.
 */
export class LarpCompatAdapter extends LauncherAdapter {
  constructor(options = {}) {
    super(options);
  }

  get launcher() {
    return LARP_CITY_LAUNCHER_NAME;
  }

  async discover() {
    const report = await discoverCompatLauncher({
      launcherName: LARP_CITY_LAUNCHER_NAME,
      envKeys: LARP_CITY_ENV_KEYS,
      launcherProcessRegex: LAUNCHER_PROCESS_RE,
      gameProcessRegex: GAME_PROCESS_RE,
      combinedProcessRegex: COMBINED_PROCESS_RE,
      compatType: LARP_CITY_COMPAT_TYPE,
      launcherNameRegex: 'larp[- ]?city|larpcity|larp',
      rootLogPatterns: ROOT_LOG_PATTERNS,
      rootDir: this.rootDir,
      gameDir: this.gameDir,
      env: this.env,
      processProvider: this.processProvider,
      kit: this.kit,
      diskBudget: this.diskBudget,
    });
    return report;
  }
}

export function createLarpCompatGuard(report) {
  return new InstallDirGuard({ forbiddenRoots: report?.guard?.forbiddenRoots ?? [] });
}
