import { LauncherAdapter, InstallDirGuard, discoverCompatLauncher } from './base.js';

export const VODAKA_LAUNCHER_NAME = 'Vodaka';
export const VODAKA_ENV_KEYS = Object.freeze(['VICEKIT_VODAKA_DIR', 'VODKA_HOME']);
export const VODAKA_COMPAT_TYPE = 'Vodaka/larp HLE (Wine-like Xbox Series compatibility layer)';

const LAUNCHER_PROCESS_RE = /^vodka(-launcher)?\.exe$/i;
const GAME_PROCESS_RE = /^game_scarlett_master\.exe$/i;
const COMBINED_PROCESS_RE = /^(?:vodka(?:-launcher)?|game_scarlett_master)\.exe$/i;
const ROOT_LOG_PATTERNS = [/^RTXMFG-vodaka-.*\.log$/i];

/**
 * Read-only discovery adapter for the Vodaka compatibility launcher.
 * Never writes to install/game/data/config locations and never launches or
 * injects into processes.
 */
export class VodakaAdapter extends LauncherAdapter {
  constructor(options = {}) {
    super(options);
  }

  get launcher() {
    return VODAKA_LAUNCHER_NAME;
  }

  async discover() {
    const report = await discoverCompatLauncher({
      launcherName: VODAKA_LAUNCHER_NAME,
      envKeys: VODAKA_ENV_KEYS,
      launcherProcessRegex: LAUNCHER_PROCESS_RE,
      gameProcessRegex: GAME_PROCESS_RE,
      combinedProcessRegex: COMBINED_PROCESS_RE,
      compatType: VODAKA_COMPAT_TYPE,
      launcherNameRegex: 'vodaka|vodka',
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

export function createVodakaGuard(report) {
  return new InstallDirGuard({ forbiddenRoots: report?.guard?.forbiddenRoots ?? [] });
}
