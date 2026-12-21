import { ViceKitError, ERROR_CODES } from '../../core/errors.js';

export const meta = {
  name: 'phone',
  version: '0.1.0',
  description: 'In-game phone UI, state machine, render metrics, simulated input and settings. No real device APIs are ever touched.',
  permissions: { read: 'phone.read', write: 'phone.write' },
  errorCodes: ['VK_E_PHONE_STATE', 'VK_E_PHONE_ARG', 'VK_E_PHONE_NOT_FOUND', 'VK_E_PHONE_AUTH', 'VK_E_PHONE_CRASHED', 'VK_E_PHONE_UNSUPPORTED', 'VK_E_PHONE_BUSY'],
  probePoints: ['phone.frame', 'phone.ui', 'phone.input', 'phone.power', 'phone.simulate', 'phone.resource'],
  hotpatchCandidates: [
    { id: 'phone.renderBudget', patch_type: 'config_hot', target: { kit: 'phone', key: 'renderBudgetMs' }, description: 'Adjust render budget per frame (ms).' },
    { id: 'phone.renderThrottle', patch_type: 'function_hook', target: { kit: 'phone', method: 'phone.renderFrame', hook: 'phone.renderBudget' }, description: 'Replace render-frame callback with a throttled variant (registered hook key: phone.renderBudget; emits label phone.renderThrottle).' },
    { id: 'phone.renderMemoryBudget', patch_type: 'memory_bytes', target: { kit: 'phone', region: 'phone.render.config', offset: 0 }, description: 'Patch the backing render budget word in runtime memory.' },
    { id: 'phone.renderDispatch', patch_type: 'vtable', target: { kit: 'phone', slot: 'phone.render.dispatch' }, description: 'Swap the render dispatch vtable pointer.' },
    { id: 'phone.renderMetricsTag', patch_type: 'api_intercept', target: { kit: 'phone', method: 'phone.getRenderMetrics' }, description: 'Intercept render metrics to tag/inspect the result.' },
  ],
};

const APPS = {
  phone: { name: 'Phone', status: 'ready', requiresNetwork: false },
  messages: { name: 'Messages', status: 'ready', requiresNetwork: true },
  camera: { name: 'Camera', status: 'ready', requiresNetwork: false },
  map: { name: 'Map', status: 'ready', requiresNetwork: true },
  browser: { name: 'Browser', status: 'ready', requiresNetwork: true },
  music: { name: 'Music', status: 'ready', requiresNetwork: true },
  settings: { name: 'Settings', status: 'ready', requiresNetwork: false },
  photos: { name: 'Photos', status: 'empty', requiresNetwork: false },
  weather: { name: 'Weather', status: 'error', requiresNetwork: true },
};

const LOCALES = ['en-US', 'zh-CN', 'ar-SA', 'he-IL', 'ja-JP', 'de-DE', 'es-ES', 'fr-FR'];
const INPUT_TYPES = ['touch', 'mouse', 'gamepad', 'keyboard', 'shortcut', 'gesture', 'multitouch', 'hover', 'focus', 'virtual_keyboard', 'ime', 'paste', 'drag'];
const SIM_EVENTS = ['app_async_start', 'app_async_complete', 'app_async_error', 'network_offline', 'network_online', 'set_latency', 'timeout', 'retry', 'rapid_switch', 'animation_interrupt', 'transition_start', 'transition_end', 'orientation', 'split_screen', 'pip_enter', 'pip_exit', 'app_crash', 'recover', 'background', 'foreground', 'notification_post', 'notification_clear', 'suspend', 'resume'];

function fail(code, message, details = {}) {
  throw new ViceKitError(code, message, details);
}
function isStr(v, min = 1, max = 4096) {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}
function hasOwn(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}
function requireUnlocked(ctx) {
  const s = ctx.state;
  if (s.power !== 'on') fail(ERROR_CODES.PHONE_STATE, 'phone is powered off or booting', { power: s.power });
  if (s.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'phone is still booting');
  if (s.locked) fail(ERROR_CODES.PHONE_STATE, 'phone is locked', { locked: true });
}

function baseRenderFrame(ctx, args = {}) {
  const workMs = args.frameMs ?? 12;
  if (typeof workMs !== 'number' || !Number.isFinite(workMs) || workMs < 0 || workMs > 1000) fail(ERROR_CODES.PHONE_ARG, 'frameMs must be a number in 0..1000');
  const region = ctx.kernel.readMemory('phone.render.config');
  const memoryBudget = region.readUInt32LE(0);
  const hasConfigOverride = ctx.kernel.configOverrides.has('phone.renderBudgetMs');
  const budget = hasConfigOverride ? ctx.cfg('renderBudgetMs') : memoryBudget;
  const dispatchPointer = ctx.kernel.getVtable('phone.render.dispatch').pointer;
  const alternateDispatch = dispatchPointer === 0x7ff600201100;
  const limit = alternateDispatch ? Math.min(budget, 8) : budget;
  const frameMs = Math.min(workMs, limit);
  const result = {
    frame_ms: Number(frameMs.toFixed(3)),
    work_ms: workMs,
    budget_ms: limit,
    dispatch: alternateDispatch ? 'alternate' : 'default',
    throttled: alternateDispatch || frameMs < workMs,
    dropped: workMs > 16.7 && frameMs >= workMs,
    update_hz: ctx.cfg('updateHz'),
  };
  if (ctx.emit) ctx.emit('frame', { frame_ms: result.frame_ms, work_ms: workMs, budget_ms: limit });
  return result;
}

export function createKit(kernel) {
  const methods = {
    // ------------------------------------------------------------------- reads
    'phone.getState': {
      kind: 'read',
      description: 'Return the complete simulated phone state, resource version and capability flags.',
      handler: (ctx) => ({ ...ctx.state, resource_version: ctx.version, capabilities: { realDeviceApis: false, simulatedOnly: true }, profile: ctx.kernel.profile }),
    },
    'phone.listApps': {
      kind: 'read',
      description: 'List installed simulated apps and their foreground/background state.',
      handler: (ctx) => ({
        foregroundAppId: ctx.state.ui.appId,
        apps: Object.entries(ctx.state.apps).map(([id, a]) => ({ id, name: a.name, status: a.status, background: a.background, requiresNetwork: a.requiresNetwork })),
      }),
    },
    'phone.getNotifications': {
      kind: 'read',
      description: 'Return notifications currently in the notification center.',
      handler: (ctx) => ({ count: ctx.state.notifications.length, notifications: ctx.state.notifications }),
    },
    'phone.getThreads': {
      kind: 'read',
      description: 'Return simulated message threads.',
      handler: (ctx) => ({ threads: Object.entries(ctx.state.messageThreads).map(([id, t]) => ({ id, name: t.name, messageCount: t.messages.length, unread: t.unread })) }),
    },
    'phone.getRenderMetrics': {
      kind: 'read',
      description: 'Return render profile, counters and latest frame metrics.',
      handler: (ctx) => ({ render: ctx.state.render, metrics: ctx.state.metrics, frameCount: ctx.state.render.frameCount, renderBudgetMs: ctx.cfg('renderBudgetMs') }),
    },
    'phone.getResourceReport': {
      kind: 'read',
      description: 'Return simulated resource handle counts (textures, fonts, audio, handles).',
      handler: (ctx) => ({ ...ctx.state.resources }),
    },
    'phone.getInputState': {
      kind: 'read',
      description: 'Return current input mode, pointer, focus and IME state.',
      handler: (ctx) => ({ ...ctx.state.input }),
    },
    'phone.getAudioState': {
      kind: 'read',
      description: 'Return simulated audio playback state.',
      handler: (ctx) => ({ ...ctx.state.audio }),
    },
    'phone.getClipboard': {
      kind: 'read',
      description: 'Return the simulated in-phone clipboard (never the host clipboard).',
      handler: (ctx) => ({ text: ctx.state.input.clipboard, length: ctx.state.input.clipboard.length }),
    },
    'phone.getAccessibility': {
      kind: 'read',
      description: 'Return accessibility options (font scale, contrast, reduced motion, screen reader).',
      handler: (ctx) => ({ ...ctx.state.accessibility }),
    },
    'phone.getLocalization': {
      kind: 'read',
      description: 'Return locale, text direction and time format.',
      handler: (ctx) => ({ locale: ctx.state.settings.language, rtl: ctx.state.render.rtl, timeFormat: ctx.state.settings.timeFormat }),
    },
    'phone.renderFrame': {
      kind: 'read',
      description: 'Compute one simulated frame using the runtime render budget, memory word and dispatch vtable.',
      args: ['frameMs?'],
      handler: (ctx, args) => baseRenderFrame(ctx, args),
    },

    // ---------------------------------------------------------------- power/UI
    'phone.powerOn': {
      kind: 'write',
      description: 'Power on the phone and enter the boot state.',
      handler: (ctx) => {
        if (ctx.state.power !== 'off') fail(ERROR_CODES.PHONE_STATE, 'phone is already powered on', { power: ctx.state.power });
        const next = ctx.mutate((s) => {
          s.power = 'booting';
          s.boot.booting = true;
          s.boot.startedAt = new Date().toISOString();
          s.locked = true;
          s.ui.state = 'boot';
          s.ui.overlay = null;
          s.ui.appId = null;
          s.ui.appState = 'none';
        });
        ctx.emit('power', { power: next.power, uiState: next.ui.state });
        return { power: next.power, uiState: next.ui.state };
      },
    },
    'phone.finishBoot': {
      kind: 'write',
      description: 'Finish booting and show the lock screen.',
      handler: (ctx) => {
        if (ctx.state.power !== 'booting' || !ctx.state.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'phone is not booting');
        const next = ctx.mutate((s) => {
          s.power = 'on';
          s.boot.booting = false;
          s.boot.bootedAt = new Date().toISOString();
          s.locked = true;
          s.ui.state = 'lock';
        });
        ctx.emit('power', { power: next.power, uiState: next.ui.state });
        return { power: next.power, uiState: next.ui.state, locked: next.locked };
      },
    },
    'phone.powerOff': {
      kind: 'write',
      description: 'Power off the phone from any powered state.',
      handler: (ctx) => {
        if (ctx.state.power === 'off') fail(ERROR_CODES.PHONE_STATE, 'phone is already powered off');
        const next = ctx.mutate((s) => {
          s.power = 'off';
          s.boot.booting = false;
          s.locked = true;
          s.ui.state = 'off';
          s.ui.overlay = null;
          s.ui.appId = null;
          s.ui.previousAppId = null;
          s.ui.appState = 'none';
          s.ui.keyboardOpen = false;
          s.call.state = 'idle';
          s.audio.playing = false;
          s.ui.splitScreen = false;
          s.ui.pip = null;
        });
        ctx.emit('power', { power: next.power, uiState: next.ui.state });
        return { power: next.power, uiState: next.ui.state };
      },
    },
    'phone.lock': {
      kind: 'write',
      description: 'Lock the phone and return to the lock screen.',
      handler: (ctx) => {
        if (ctx.state.power !== 'on') fail(ERROR_CODES.PHONE_STATE, 'only a powered-on phone can be locked');
        const next = ctx.mutate((s) => {
          s.locked = true;
          s.ui.state = 'lock';
          s.ui.overlay = null;
          s.ui.appId = null;
          s.ui.appState = 'none';
          s.ui.keyboardOpen = false;
          if (s.call.state === 'ringing') s.call.state = 'idle';
        });
        ctx.emit('ui', { state: next.ui.state, locked: true });
        return { locked: true, uiState: next.ui.state };
      },
    },
    'phone.unlock': {
      kind: 'write',
      description: 'Unlock the phone. Simulated passcode is 1234; biometric is simulated. No real authentication API is called.',
      args: ['pin?', 'method?'],
      handler: (ctx, args = {}) => {
        if (ctx.state.power !== 'on' || ctx.state.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'phone is not ready to unlock', { power: ctx.state.power });
        if (!ctx.state.locked) return { locked: false, uiState: ctx.state.ui.state, noop: true };
        if (args.pin !== undefined && args.pin !== '1234') fail(ERROR_CODES.PHONE_AUTH, 'simulated passcode rejected');
        if (args.method === 'biometric' && args.success === false) fail(ERROR_CODES.PHONE_AUTH, 'simulated biometric unlock failed');
        const next = ctx.mutate((s) => {
          s.locked = false;
          s.ui.state = 'home';
          s.ui.overlay = null;
          s.ui.appId = null;
          s.ui.appState = 'none';
          s.ui.focus = { type: 'home', id: 'home' };
        });
        ctx.emit('ui', { state: next.ui.state, locked: false });
        return { locked: false, uiState: next.ui.state };
      },
    },
    'phone.registerApp': {
      kind: 'write',
      description: 'Register a third-party simulated app (appId, name, requiresNetwork?) so it appears in listApps and can be opened on the phone home screen.',
      args: ['appId', 'name', 'requiresNetwork?'],
      handler: (ctx, args = {}) => {
        const a = args && typeof args === 'object' ? args : {};
        const appId = a.appId;
        if (typeof appId !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(appId)) fail(ERROR_CODES.PHONE_ARG, 'appId must match /^[a-z][a-z0-9_]{1,31}$/');
        if (!isStr(a.name, 1, 40)) fail(ERROR_CODES.PHONE_ARG, 'name must be a string of 1..40 chars');
        if (a.requiresNetwork !== undefined && typeof a.requiresNetwork !== 'boolean') fail(ERROR_CODES.PHONE_ARG, 'requiresNetwork must be boolean');
        if (hasOwn(ctx.state.apps, appId)) fail(ERROR_CODES.PHONE_STATE, `app already registered: ${appId}`, { appId });
        const requiresNetwork = a.requiresNetwork === true;
        const next = ctx.mutate((s) => {
          s.apps[appId] = { id: appId, name: a.name, status: 'ready', background: false, requiresNetwork, lastOpenedAt: null };
        });
        const app = next.apps[appId];
        ctx.emit('ui', { appRegistered: appId });
        return { appId, name: app.name, status: app.status, requiresNetwork, registered: true };
      },
    },
    'phone.unregisterApp': {
      kind: 'write',
      description: 'Unregister a previously registered third-party simulated app.',
      args: ['appId'],
      handler: (ctx, args = {}) => {
        const a = args && typeof args === 'object' ? args : {};
        if (typeof a.appId !== 'string' || !hasOwn(ctx.state.apps, a.appId)) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown app: ${String(a.appId)}`, { appId: a.appId });
        const wasForeground = ctx.state.ui.appId === a.appId;
        ctx.mutate((s) => {
          delete s.apps[a.appId];
          if (wasForeground) {
            s.ui.appId = null;
            s.ui.previousAppId = a.appId;
            s.ui.state = s.locked ? 'lock' : 'home';
            s.ui.appState = 'none';
            s.ui.error = null;
            s.ui.overlay = null;
            s.ui.keyboardOpen = false;
          }
        });
        ctx.emit('ui', { appUnregistered: a.appId });
        return { appId: a.appId, unregistered: true, foregroundClosed: wasForeground };
      },
    },
    'phone.openApp': {
      kind: 'write',
      description: 'Open a simulated app by id (messages, camera, map, browser, music, settings, photos, weather, phone, or a registered app).',
      args: ['appId'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const s = ctx.state;
        if (s.ui.state === 'app_crash') fail(ERROR_CODES.PHONE_CRASHED, 'an app has crashed; recover before opening another app');
        if (!['home', 'app', 'app_switcher'].includes(s.ui.state)) fail(ERROR_CODES.PHONE_STATE, `cannot open app from state ${s.ui.state}`, { state: s.ui.state });
        const app = typeof args.appId === 'string' && hasOwn(s.apps, args.appId) ? s.apps[args.appId] : null;
        if (!app) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown app: ${String(args.appId)}`, { appId: args.appId });
        if (app.status === 'crashed') fail(ERROR_CODES.PHONE_CRASHED, `app '${args.appId}' is in crashed state`);
        if (app.requiresNetwork && s.network.offline) {
          const next = ctx.mutate((d) => {
            d.ui.previousAppId = d.ui.appId;
            d.ui.appId = args.appId;
            d.ui.state = 'app';
            d.ui.appState = 'error';
            d.ui.error = 'network_offline';
            d.ui.overlay = null;
            d.ui.focus = { type: 'app', id: args.appId };
            d.apps[args.appId].background = false;
          });
          ctx.emit('ui', { state: next.ui.state, appId: args.appId, appState: 'error' });
          return { appId: args.appId, uiState: next.ui.state, appState: 'error', error: 'network_offline' };
        }
        const next = ctx.mutate((d) => {
          if (d.ui.appId && d.ui.appId !== args.appId && d.apps[d.ui.appId]) d.apps[d.ui.appId].background = true;
          d.ui.previousAppId = d.ui.appId;
          d.ui.appId = args.appId;
          d.ui.state = 'app';
          d.ui.appState = app.status === 'ready' ? 'ready' : app.status;
          d.ui.error = app.status === 'error' ? 'app_error' : null;
          d.ui.overlay = null;
          d.ui.errorState = null;
          d.ui.focus = { type: 'app', id: args.appId };
          d.ui.transitionSeq += 1;
          d.apps[args.appId].background = false;
          d.apps[args.appId].lastOpenedAt = new Date().toISOString();
        });
        ctx.emit('ui', { state: next.ui.state, appId: args.appId, appState: next.ui.appState });
        return { appId: args.appId, uiState: next.ui.state, appState: next.ui.appState };
      },
    },
    'phone.closeApp': {
      kind: 'write',
      description: 'Close the foreground app and return home.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (ctx.state.ui.state !== 'app' || !ctx.state.ui.appId) fail(ERROR_CODES.PHONE_STATE, 'no foreground app to close');
        const appId = ctx.state.ui.appId;
        const next = ctx.mutate((s) => {
          s.apps[appId].background = false;
          s.ui.previousAppId = appId;
          s.ui.appId = null;
          s.ui.state = 'home';
          s.ui.appState = 'none';
          s.ui.error = null;
          s.ui.overlay = null;
          s.ui.keyboardOpen = false;
          s.ui.focus = { type: 'home', id: 'home' };
          s.ui.focusHistory = [s.ui.focus, ...(s.ui.focusHistory ?? [])].slice(0, 32);
        });
        ctx.emit('ui', { state: next.ui.state });
        return { closedAppId: appId, uiState: next.ui.state };
      },
    },
    'phone.showAppSwitcher': {
      kind: 'write',
      description: 'Show the app switcher from an app or home.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (!['home', 'app'].includes(ctx.state.ui.state)) fail(ERROR_CODES.PHONE_STATE, `cannot show app switcher from ${ctx.state.ui.state}`);
        const next = ctx.mutate((s) => {
          s.ui.previousState = s.ui.state;
          s.ui.state = 'app_switcher';
          s.ui.overlay = null;
        });
        ctx.emit('ui', { state: next.ui.state });
        return { uiState: next.ui.state, runningApps: Object.entries(next.apps).filter(([, a]) => a.background || a.id === next.ui.appId).map(([id]) => id) };
      },
    },
    'phone.switchApp': {
      kind: 'write',
      description: 'Switch to another app from the app switcher or directly while an app is open.',
      args: ['appId'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const s = ctx.state;
        if (s.ui.state === 'app_crash') fail(ERROR_CODES.PHONE_CRASHED, 'recover from the crash before switching apps');
        if (!['app', 'app_switcher'].includes(s.ui.state)) fail(ERROR_CODES.PHONE_STATE, `cannot switch apps from ${s.ui.state}`);
        const app = typeof args.appId === 'string' && hasOwn(s.apps, args.appId) ? s.apps[args.appId] : null;
        if (!app) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown app: ${String(args.appId)}`);
        if (app.status === 'crashed') fail(ERROR_CODES.PHONE_CRASHED, `app '${args.appId}' is crashed`);
        const next = ctx.mutate((d) => {
          if (d.ui.appId && d.ui.appId !== args.appId && d.apps[d.ui.appId]) d.apps[d.ui.appId].background = true;
          d.ui.previousAppId = d.ui.appId;
          d.ui.appId = args.appId;
          d.ui.state = 'app';
          d.ui.appState = app.status === 'ready' ? 'ready' : app.status;
          d.ui.error = app.status === 'error' ? 'app_error' : null;
          d.ui.overlay = null;
          d.ui.focus = { type: 'app', id: args.appId };
          d.ui.transitionSeq += 1;
          d.apps[args.appId].background = false;
        });
        ctx.emit('ui', { state: next.ui.state, appId: args.appId, appState: next.ui.appState });
        return { appId: args.appId, uiState: next.ui.state, appState: next.ui.appState };
      },
    },
    'phone.goHome': {
      kind: 'write',
      description: 'Return to the home screen, closing overlays and the foreground app.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        const s = ctx.state;
        if (s.ui.state === 'app_crash') fail(ERROR_CODES.PHONE_CRASHED, 'recover from the crash before going home');
        if (s.ui.appId && s.apps[s.ui.appId]) s.apps[s.ui.appId].background = false;
        const next = ctx.mutate((d) => {
          d.ui.previousAppId = d.ui.appId;
          d.ui.appId = null;
          d.ui.state = 'home';
          d.ui.overlay = null;
          d.ui.appState = 'none';
          d.ui.error = null;
          d.ui.keyboardOpen = false;
          d.ui.focus = { type: 'home', id: 'home' };
        });
        ctx.emit('ui', { state: next.ui.state });
        return { uiState: next.ui.state };
      },
    },
    'phone.showNotificationCenter': {
      kind: 'write',
      description: 'Open the notification center overlay (or show the empty state when there are no notifications).',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (!['home', 'app', 'app_switcher'].includes(ctx.state.ui.state)) fail(ERROR_CODES.PHONE_STATE, `cannot open notification center from ${ctx.state.ui.state}`);
        const next = ctx.mutate((s) => {
          s.ui.previousState = s.ui.state;
          s.ui.state = 'notification_center';
          s.ui.overlay = 'notification_center';
          s.ui.appState = s.notifications.length === 0 ? 'empty' : 'ready';
        });
        ctx.emit('ui', { state: next.ui.state, overlay: next.ui.overlay, count: next.notifications.length });
        return { uiState: next.ui.state, overlay: next.ui.overlay, count: next.notifications.length, appState: next.ui.appState };
      },
    },
    'phone.showControlCenter': {
      kind: 'write',
      description: 'Open the simulated control center overlay (never toggles real device radios).',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (!['home', 'app', 'app_switcher'].includes(ctx.state.ui.state)) fail(ERROR_CODES.PHONE_STATE, `cannot open control center from ${ctx.state.ui.state}`);
        const next = ctx.mutate((s) => {
          s.ui.previousState = s.ui.state;
          s.ui.state = 'control_center';
          s.ui.overlay = 'control_center';
        });
        ctx.emit('ui', { state: next.ui.state, overlay: next.ui.overlay });
        return { uiState: next.ui.state, overlay: next.ui.overlay, controls: { ...next.settings } };
      },
    },
    'phone.hideOverlay': {
      kind: 'write',
      description: 'Close the notification/control center and restore the previous app or home.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (!ctx.state.ui.overlay) fail(ERROR_CODES.PHONE_STATE, 'no overlay is open');
        const next = ctx.mutate((s) => {
          s.ui.overlay = null;
          s.ui.state = s.ui.appId ? 'app' : 'home';
          s.ui.appState = s.ui.appId ? (s.apps[s.ui.appId]?.status === 'ready' ? 'ready' : s.apps[s.ui.appId]?.status ?? 'none') : 'none';
        });
        ctx.emit('ui', { state: next.ui.state });
        return { uiState: next.ui.state, appId: next.ui.appId };
      },
    },
    'phone.setControl': {
      kind: 'write',
      description: 'Set a simulated control-center toggle (wifi, bluetooth, brightness, volume, airplaneMode, doNotDisturb).',
      args: ['key', 'value'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const allowed = { wifi: 'boolean', bluetooth: 'boolean', airplaneMode: 'boolean', doNotDisturb: 'boolean', brightness: 'unit', volume: 'unit' };
        const type = hasOwn(allowed, args.key) ? allowed[args.key] : undefined;
        if (!type) fail(ERROR_CODES.PHONE_ARG, `unknown control key: ${String(args.key)}`);
        if (type === 'boolean' && typeof args.value !== 'boolean') fail(ERROR_CODES.PHONE_ARG, `${args.key} must be boolean`);
        if (type === 'unit' && (typeof args.value !== 'number' || !Number.isFinite(args.value) || args.value < 0 || args.value > 1)) fail(ERROR_CODES.PHONE_ARG, `${args.key} must be a number in 0..1`);
        const next = ctx.mutate((s) => {
          s.settings[args.key] = args.value;
          if (args.key === 'airplaneMode' && args.value === true) {
            s.settings.wifi = false;
            s.settings.bluetooth = false;
          }
          if (args.key === 'wifi' && args.value === true && s.settings.airplaneMode) s.settings.airplaneMode = false;
          if (args.key === 'volume') s.audio.volume = args.value;
        });
        ctx.emit('ui', { control: args.key, value: args.value });
        return { key: args.key, value: args.value, settings: { ...next.settings } };
      },
    },

    // -------------------------------------------------------------------- calls
    'phone.receiveCall': {
      kind: 'write',
      description: 'Simulate an incoming call overlay.',
      args: ['from'],
      handler: (ctx, args = {}) => {
        const s = ctx.state;
        if (s.power !== 'on' || s.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'phone must be powered on to receive a call');
        if (s.call.state !== 'idle') fail(ERROR_CODES.PHONE_BUSY, `call is already ${s.call.state}`);
        if (!isStr(args.from, 1, 80)) fail(ERROR_CODES.PHONE_ARG, 'caller id must be a string of 1..80 chars');
        const next = ctx.mutate((d) => {
          d.ui.previousState = d.ui.state;
          d.call.state = 'ringing';
          d.call.from = args.from;
          d.call.startedAt = new Date().toISOString();
          d.ui.state = 'incoming_call';
          d.ui.overlay = null;
        });
        ctx.emit('ui', { state: next.ui.state, call: next.call.state, from: args.from });
        return { uiState: next.ui.state, call: next.call.state, from: args.from };
      },
    },
    'phone.answerCall': {
      kind: 'write',
      description: 'Answer the ringing simulated call.',
      handler: (ctx) => {
        if (ctx.state.call.state !== 'ringing') fail(ERROR_CODES.PHONE_STATE, 'no ringing call to answer');
        const next = ctx.mutate((s) => {
          s.call.state = 'active';
          s.ui.state = s.locked ? 'lock' : 'app';
          s.ui.appId = s.locked ? null : 'phone';
          s.ui.appState = s.locked ? 'none' : 'ready';
          s.ui.minimizedCall = s.locked;
        });
        ctx.emit('ui', { state: next.ui.state, call: next.call.state });
        return { callState: next.call.state, uiState: next.ui.state, minimized: Boolean(next.ui.minimizedCall) };
      },
    },
    'phone.declineCall': {
      kind: 'write',
      description: 'Decline the ringing simulated call.',
      handler: (ctx) => {
        if (ctx.state.call.state !== 'ringing') fail(ERROR_CODES.PHONE_STATE, 'no ringing call to decline');
        const next = ctx.mutate((s) => {
          s.call.state = 'idle';
          s.call.from = null;
          s.ui.state = s.locked ? 'lock' : s.ui.appId ? 'app' : 'home';
          s.ui.appState = s.ui.appId && s.apps[s.ui.appId] ? s.apps[s.ui.appId].status : 'none';
        });
        ctx.emit('ui', { state: next.ui.state, call: next.call.state });
        return { callState: next.call.state, uiState: next.ui.state };
      },
    },
    'phone.endCall': {
      kind: 'write',
      description: 'End the active simulated call.',
      handler: (ctx) => {
        if (ctx.state.call.state !== 'active') fail(ERROR_CODES.PHONE_STATE, 'no active call to end');
        const next = ctx.mutate((s) => {
          s.call.state = 'idle';
          s.call.from = null;
          s.ui.minimizedCall = false;
          s.ui.state = s.locked ? 'lock' : s.ui.appId ? 'app' : 'home';
          s.ui.appState = s.ui.appId && s.apps[s.ui.appId] ? s.apps[s.ui.appId].status : 'none';
        });
        ctx.emit('ui', { state: next.ui.state, call: next.call.state });
        return { callState: next.call.state, uiState: next.ui.state };
      },
    },

    // ----------------------------------------------------------------- messages
    'phone.openMessages': {
      kind: 'write',
      description: 'Open the Messages app on a simulated thread.',
      args: ['threadId'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const thread = typeof args.threadId === 'string' && hasOwn(ctx.state.messageThreads, args.threadId) ? ctx.state.messageThreads[args.threadId] : null;
        if (!thread) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown message thread: ${String(args.threadId)}`);
        if (ctx.state.apps.messages.status !== 'ready') fail(ERROR_CODES.PHONE_STATE, `messages app is ${ctx.state.apps.messages.status}`);
        const next = ctx.mutate((s) => {
          if (s.ui.appId && s.ui.appId !== 'messages' && s.apps[s.ui.appId]) s.apps[s.ui.appId].background = true;
          s.ui.previousAppId = s.ui.appId;
          s.ui.appId = 'messages';
          s.ui.state = 'app';
          s.ui.overlay = null;
          s.ui.error = null;
          s.ui.activeThreadId = args.threadId;
          s.ui.appState = s.messageThreads[args.threadId].messages.length === 0 ? 'empty' : 'ready';
          s.apps.messages.background = false;
          s.messageThreads[args.threadId].unread = 0;
        });
        ctx.emit('ui', { state: next.ui.state, appId: 'messages', threadId: args.threadId, appState: next.ui.appState });
        return { appId: 'messages', threadId: args.threadId, uiState: next.ui.state, appState: next.ui.appState, messageCount: next.messageThreads[args.threadId].messages.length };
      },
    },
    'phone.sendMessage': {
      kind: 'write',
      description: 'Send a simulated message in the active thread (queued when offline).',
      args: ['threadId', 'text'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        const threadId = args.threadId ?? ctx.state.ui.activeThreadId;
        const thread = typeof threadId === 'string' && hasOwn(ctx.state.messageThreads, threadId) ? ctx.state.messageThreads[threadId] : null;
        if (!thread) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown message thread: ${String(threadId)}`);
        if (ctx.state.ui.appId !== 'messages') fail(ERROR_CODES.PHONE_STATE, 'Messages app must be in the foreground to send');
        if (!isStr(args.text, 1, ctx.cfg('maxMessageLength'))) fail(ERROR_CODES.PHONE_ARG, `message text must be 1..${ctx.cfg('maxMessageLength')} chars`);
        const pending = ctx.state.network.offline === true;
        const message = { id: `msg_${ctx.state.messageThreads[threadId].messages.length + 1}`, from: 'me', text: args.text, at: new Date().toISOString(), pending, failed: false };
        const next = ctx.mutate((s) => {
          s.messageThreads[threadId].messages.push(message);
          s.ui.appState = 'ready';
        });
        ctx.emit('ui', { appId: 'messages', threadId, sent: true, pending });
        return { threadId, message, pending, uiState: next.ui.state, appState: next.ui.appState };
      },
    },

    // --------------------------------------------------------- camera/map/browser/music
    'phone.setMapDestination': {
      kind: 'write',
      description: 'Open the map app and set a simulated destination marker.',
      args: ['x', 'y', 'label?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (typeof args.x !== 'number' || typeof args.y !== 'number' || !Number.isFinite(args.x) || !Number.isFinite(args.y)) fail(ERROR_CODES.PHONE_ARG, 'map destination requires numeric x and y');
        if (ctx.state.network.offline) fail(ERROR_CODES.PHONE_STATE, 'map is unavailable while offline');
        const next = ctx.mutate((s) => {
          if (s.ui.appId && s.ui.appId !== 'map' && s.apps[s.ui.appId]) s.apps[s.ui.appId].background = true;
          s.ui.appId = 'map';
          s.ui.state = 'app';
          s.ui.appState = 'ready';
          s.ui.overlay = null;
          s.apps.map.background = false;
          s.map.current = { x: args.x, y: args.y, label: args.label ?? 'Destination' };
          s.map.markers = [...s.map.markers.slice(-15), s.map.current];
        });
        ctx.emit('ui', { state: next.ui.state, appId: 'map' });
        return { appId: 'map', destination: next.map.current, uiState: next.ui.state };
      },
    },
    'phone.navigateBrowser': {
      kind: 'write',
      description: 'Open the simulated browser and load a URL (no real network access).',
      args: ['url'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (ctx.state.network.offline) fail(ERROR_CODES.PHONE_STATE, 'browser is unavailable while offline');
        if (!isStr(args.url, 1, 512) || !/^(https?:\/\/|about:blank)/.test(args.url)) fail(ERROR_CODES.PHONE_ARG, 'url must start with http://, https:// or about:blank');
        const next = ctx.mutate((s) => {
          if (s.ui.appId && s.ui.appId !== 'browser' && s.apps[s.ui.appId]) s.apps[s.ui.appId].background = true;
          s.ui.appId = 'browser';
          s.ui.state = 'app';
          s.ui.appState = 'loading';
          s.ui.overlay = null;
          s.apps.browser.background = false;
          s.browser.url = args.url;
          s.browser.loading = true;
          s.browser.error = null;
          s.browser.history = [...s.browser.history.slice(-19), args.url];
        });
        ctx.emit('ui', { state: next.ui.state, appId: 'browser', appState: 'loading' });
        return { appId: 'browser', url: args.url, uiState: next.ui.state, appState: 'loading', loading: true };
      },
    },
    'phone.completeLoad': {
      kind: 'write',
      description: 'Complete or fail a pending simulated browser load.',
      args: ['ok', 'title?', 'error?'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (!ctx.state.browser.loading) fail(ERROR_CODES.PHONE_STATE, 'no browser load is in progress');
        const ok = args.ok !== false;
        const next = ctx.mutate((s) => {
          s.browser.loading = false;
          s.browser.pageTitle = ok ? args.title ?? 'Example Page' : null;
          s.browser.error = ok ? null : args.error ?? 'load_failed';
          s.ui.appState = ok ? 'ready' : 'error';
          s.ui.error = ok ? null : s.browser.error;
        });
        ctx.emit('ui', { state: next.ui.state, appId: 'browser', appState: next.ui.appState });
        return { uiState: next.ui.state, appState: next.ui.appState, url: next.browser.url, pageTitle: next.browser.pageTitle, error: next.browser.error };
      },
    },
    'phone.retryLoad': {
      kind: 'write',
      description: 'Retry a failed simulated browser load.',
      handler: (ctx) => {
        requireUnlocked(ctx);
        if (ctx.state.ui.appId !== 'browser' || ctx.state.ui.appState !== 'error' || ctx.state.network.offline) fail(ERROR_CODES.PHONE_STATE, 'no failed browser load available to retry');
        const next = ctx.mutate((s) => {
          s.browser.error = null;
          s.browser.loading = true;
          s.ui.appState = 'loading';
          s.ui.error = null;
          s.browser.attempts = (s.browser.attempts ?? 0) + 1;
        });
        return { uiState: next.ui.state, appState: next.ui.appState, attempts: next.browser.attempts, loading: true };
      },
    },
    'phone.playMusic': {
      kind: 'write',
      description: 'Open the simulated music app and play a named track.',
      args: ['track'],
      handler: (ctx, args = {}) => {
        requireUnlocked(ctx);
        if (ctx.state.network.offline) fail(ERROR_CODES.PHONE_STATE, 'music streaming is unavailable while offline');
        if (!isStr(args.track, 1, 120)) fail(ERROR_CODES.PHONE_ARG, 'track name must be 1..120 chars');
        const next = ctx.mutate((s) => {
          if (s.ui.appId && s.ui.appId !== 'music' && s.apps[s.ui.appId]) s.apps[s.ui.appId].background = true;
          s.ui.appId = 'music';
          s.ui.state = 'app';
          s.ui.appState = 'ready';
          s.ui.overlay = null;
          s.apps.music.background = false;
          s.music.current = args.track;
          s.music.playlist = [...s.music.playlist.slice(-19), args.track];
          s.audio.playing = true;
          s.audio.musicTrack = args.track;
        });
        ctx.emit('ui', { state: next.ui.state, appId: 'music' });
        return { appId: 'music', playing: true, track: args.track, uiState: next.ui.state };
      },
    },
    'phone.pauseMusic': {
      kind: 'write',
      description: 'Pause simulated audio playback.',
      handler: (ctx) => {
        if (!ctx.state.audio.playing) fail(ERROR_CODES.PHONE_STATE, 'audio is not playing');
        const next = ctx.mutate((s) => {
          s.audio.playing = false;
        });
        return { playing: next.audio.playing, track: next.audio.musicTrack };
      },
    },

    // ---------------------------------------------------------------- settings
    'phone.setLanguage': {
      kind: 'write',
      description: 'Set phone locale and text direction (ar-SA/he-IL are RTL).',
      args: ['locale'],
      handler: (ctx, args = {}) => {
        if (!LOCALES.includes(args.locale)) fail(ERROR_CODES.PHONE_UNSUPPORTED, `unsupported locale: ${String(args.locale)}`, { supported: LOCALES });
        const rtl = args.locale === 'ar-SA' || args.locale === 'he-IL';
        const next = ctx.mutate((s) => {
          s.settings.language = args.locale;
          s.render.locale = args.locale;
          s.render.rtl = rtl;
        });
        ctx.emit('ui', { locale: args.locale, rtl });
        return { locale: next.settings.language, rtl: next.render.rtl };
      },
    },
    'phone.setAccessibility': {
      kind: 'write',
      description: 'Set accessibility options: fontScale (0.8..2.0), highContrast, reducedMotion, screenReader.',
      args: ['fontScale?', 'highContrast?', 'reducedMotion?', 'screenReader?'],
      handler: (ctx, args = {}) => {
        if (args.fontScale !== undefined && (typeof args.fontScale !== 'number' || args.fontScale < 0.8 || args.fontScale > 2.0)) fail(ERROR_CODES.PHONE_ARG, 'fontScale must be in 0.8..2.0');
        for (const k of ['highContrast', 'reducedMotion', 'screenReader']) {
          if (args[k] !== undefined && typeof args[k] !== 'boolean') fail(ERROR_CODES.PHONE_ARG, `${k} must be boolean`);
        }
        const next = ctx.mutate((s) => {
          if (args.fontScale !== undefined) {
            s.accessibility.fontScale = args.fontScale;
            s.render.fontScale = args.fontScale;
          }
          for (const k of ['highContrast', 'reducedMotion', 'screenReader']) if (args[k] !== undefined) s.accessibility[k] = args[k];
          s.render.highContrast = s.accessibility.highContrast;
          s.render.reducedMotion = s.accessibility.reducedMotion;
        });
        ctx.emit('ui', { accessibility: next.accessibility });
        return { ...next.accessibility, render: { fontScale: next.render.fontScale, highContrast: next.render.highContrast, reducedMotion: next.render.reducedMotion } };
      },
    },
    'phone.setRenderProfile': {
      kind: 'write',
      description: 'Update render profile: resolution, DPI, scale, HDR, colorSpace, fps, vsync, antialias, blur, shadows, transparency, overflow, emoji, font.',
      args: ['...profile'],
      handler: (ctx, args = {}) => {
        const checks = {
          width: (v) => Number.isInteger(v) && v >= 320 && v <= 3840,
          height: (v) => Number.isInteger(v) && v >= 320 && v <= 3840,
          dpi: (v) => typeof v === 'number' && v >= 120 && v <= 640,
          scale: (v) => typeof v === 'number' && v >= 0.5 && v <= 3,
          hdr: (v) => typeof v === 'boolean',
          vsync: (v) => typeof v === 'boolean',
          blur: (v) => typeof v === 'boolean',
          shadows: (v) => typeof v === 'boolean',
          emoji: (v) => typeof v === 'boolean',
        };
        const enums = {
          colorSpace: ['srgb', 'display-p3', 'rec2020'],
          fps: [30, 60, 90, 120],
          antialias: ['off', 'fxaa', 'msaa2x', 'msaa4x'],
          longTextOverflow: ['ellipsis', 'clip', 'wrap'],
          font: ['default', 'sans', 'serif', 'mono', 'rounded'],
          iconTheme: ['default', 'dark', 'light', 'high-contrast'],
        };
        const allowedKeys = new Set([...Object.keys(checks), ...Object.keys(enums), 'transparency']);
        for (const key of Object.keys(args)) {
          if (!allowedKeys.has(key)) fail(ERROR_CODES.PHONE_ARG, `unknown render profile key: ${key}`);
        }
        for (const [k, fn] of Object.entries(checks)) if (args[k] !== undefined && !fn(args[k])) fail(ERROR_CODES.PHONE_ARG, `invalid render.${k}: ${JSON.stringify(args[k])}`);
        if (args.transparency !== undefined && (typeof args.transparency !== 'number' || args.transparency < 0 || args.transparency > 1)) fail(ERROR_CODES.PHONE_ARG, 'transparency must be in 0..1');
        for (const [k, vals] of Object.entries(enums)) if (args[k] !== undefined && !vals.includes(args[k])) fail(ERROR_CODES.PHONE_ARG, `invalid render.${k}: ${JSON.stringify(args[k])}`, { allowed: vals });
        const next = ctx.mutate((s) => {
          for (const key of Object.keys(args)) s.render[key] = args[key];
        });
        ctx.emit('ui', { render: { width: next.render.width, height: next.render.height, dpi: next.render.dpi, fps: next.render.fps, hdr: next.render.hdr } });
        return { render: { ...next.render } };
      },
    },

    // ------------------------------------------------------------------- input
    'phone.dispatchInput': {
      kind: 'write',
      description: 'Dispatch simulated input (touch, mouse, gamepad, keyboard, shortcut, gesture, multitouch, hover, focus, virtual_keyboard, ime, paste, drag). Never reads real devices.',
      args: ['type', '...fields'],
      handler: (ctx, args = {}) => {
        const s = ctx.state;
        if (s.power !== 'on' || s.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'input is ignored while the phone is off or booting');
        if (s.locked) fail(ERROR_CODES.PHONE_STATE, 'input is blocked by the lock screen; unlock first', { locked: true });
        const type = args.type;
        if (!INPUT_TYPES.includes(type)) fail(ERROR_CODES.PHONE_ARG, `unsupported input type: ${String(type)}`);
        const w = s.render.width;
        const h = s.render.height;
        const inBounds = (x, y) => typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= w && y >= 0 && y <= h;
        const next = ctx.mutate((d) => {
          const inp = d.input;
          inp.seq = (inp.seq ?? 0) + 1;
          inp.lastType = type;
          inp.lastEvent = { type, at: new Date().toISOString() };
          if (type === 'touch') {
            if (!inBounds(args.x, args.y)) fail(ERROR_CODES.PHONE_ARG, `touch coordinates out of bounds (${w}x${h})`);
            if (args.action !== undefined && !['tap', 'down', 'up', 'move'].includes(args.action)) fail(ERROR_CODES.PHONE_ARG, 'touch action must be tap|down|up|move');
            inp.mode = 'touch';
            inp.pointer = { x: args.x, y: args.y, down: args.action === 'down' || args.action === 'tap', pressure: typeof args.pressure === 'number' ? args.pressure : 0.5 };
            inp.lastGesture = args.action === 'tap' ? 'tap' : inp.lastGesture;
          } else if (type === 'mouse') {
            if (!inBounds(args.x ?? 0, args.y ?? 0)) fail(ERROR_CODES.PHONE_ARG, 'mouse coordinates out of bounds');
            inp.mode = 'mouse';
            inp.pointer = { x: args.x ?? 0, y: args.y ?? 0, down: args.button === 'left' && args.action === 'down' };
          } else if (type === 'gamepad') {
            if (!isStr(args.button, 1, 32)) fail(ERROR_CODES.PHONE_ARG, 'gamepad input requires button');
            inp.mode = 'gamepad';
            inp.gamepad = { button: args.button, focusedElement: inp.focusedElement ?? 'home' };
            if (args.button === 'A' || args.button === 'enter') inp.lastActivated = inp.focusedElement ?? 'home';
          } else if (type === 'keyboard') {
            if (!isStr(args.key, 1, 32)) fail(ERROR_CODES.PHONE_ARG, 'keyboard input requires key');
            inp.mode = 'keyboard';
            inp.keyboard = { key: args.key, modifiers: Array.isArray(args.modifiers) ? args.modifiers : [] };
          } else if (type === 'shortcut') {
            if (!Array.isArray(args.keys) || args.keys.length === 0 || args.keys.length > 4) fail(ERROR_CODES.PHONE_ARG, 'shortcut requires keys[1..4]');
            inp.mode = 'keyboard';
            inp.lastShortcut = args.keys.join('+');
          } else if (type === 'gesture') {
            if (!['swipe', 'pinch', 'longpress', 'doubletap'].includes(args.name)) fail(ERROR_CODES.PHONE_ARG, 'gesture name must be swipe|pinch|longpress|doubletap');
            if (args.name === 'swipe' && !['up', 'down', 'left', 'right'].includes(args.direction)) fail(ERROR_CODES.PHONE_ARG, 'swipe direction must be up|down|left|right');
            inp.mode = 'touch';
            inp.lastGesture = args.name;
            inp.gesture = { name: args.name, direction: args.direction ?? null };
            if (args.name === 'swipe' && args.direction === 'up' && d.ui.state === 'home') {
              d.ui.previousState = 'home';
              d.ui.state = 'notification_center';
              d.ui.overlay = 'notification_center';
            }
          } else if (type === 'multitouch') {
            if (!Number.isInteger(args.fingers) || args.fingers < 2 || args.fingers > 5) fail(ERROR_CODES.PHONE_ARG, 'multitouch requires fingers in 2..5');
            if (!['pinch', 'rotate', 'tap'].includes(args.action)) fail(ERROR_CODES.PHONE_ARG, 'multitouch action must be pinch|rotate|tap');
            inp.mode = 'touch';
            inp.multiTouch = { fingers: args.fingers, action: args.action };
          } else if (type === 'hover') {
            if (!inBounds(args.x, args.y)) fail(ERROR_CODES.PHONE_ARG, 'hover coordinates out of bounds');
            inp.hover = true;
            inp.pointer = { x: args.x, y: args.y, down: false };
          } else if (type === 'focus') {
            if (!isStr(args.element, 1, 64)) fail(ERROR_CODES.PHONE_ARG, 'focus requires element');
            inp.focusHistory = [inp.focusedElement ?? null, ...(inp.focusHistory ?? [])].slice(0, 32);
            inp.focusedElement = args.element;
            d.ui.focus = { type: 'element', id: args.element };
          } else if (type === 'virtual_keyboard') {
            if (!['open', 'close'].includes(args.action)) fail(ERROR_CODES.PHONE_ARG, 'virtual_keyboard action must be open|close');
            if (args.action === 'open' && !d.ui.focus) fail(ERROR_CODES.PHONE_ARG, 'no focused field for virtual keyboard');
            d.ui.keyboardOpen = args.action === 'open';
            inp.keyboardOpen = d.ui.keyboardOpen;
          } else if (type === 'ime') {
            if (typeof args.text !== 'string' || args.text.length > 512) fail(ERROR_CODES.PHONE_ARG, 'ime text must be a string up to 512 chars');
            d.ui.keyboardOpen = true;
            inp.ime = { text: args.text, composing: args.composing === true, language: args.language ?? d.settings.language };
            d.ui.ime = { ...inp.ime };
            inp.clipboardDraft = args.text;
          } else if (type === 'paste') {
            if (typeof args.text !== 'string' || args.text.length > 4096) fail(ERROR_CODES.PHONE_ARG, 'paste text must be a string up to 4096 chars');
            inp.clipboard = args.text;
            if (d.ui.keyboardOpen) {
              inp.ime = { ...(inp.ime ?? { composing: false, language: d.settings.language }), text: (inp.ime?.text ?? '') + args.text };
              d.ui.ime = { ...inp.ime };
            }
          } else if (type === 'drag') {
            if (!inBounds(args.fromX, args.fromY) || !inBounds(args.toX, args.toY)) fail(ERROR_CODES.PHONE_ARG, 'drag coordinates out of bounds');
            inp.drag = { fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY };
            inp.pointer = { x: args.toX, y: args.toY, down: false };
            if (args.dropOn) inp.focusedElement = String(args.dropOn).slice(0, 64);
          }
        });
        ctx.emit('input', { type, seq: next.input.seq, mode: next.input.mode ?? null });
        return { accepted: true, type, inputSeq: next.input.seq, state: { ...next.input }, ui: { state: next.ui.state, keyboardOpen: next.ui.keyboardOpen, focusedElement: next.input.focusedElement } };
      },
    },

    // -------------------------------------------------------------- simulation
    'phone.simulate': {
      kind: 'write',
      description: 'Drive timing, network, crash, orientation, split-screen, PiP and notification simulations.',
      args: ['event', '...fields'],
      handler: (ctx, args = {}) => {
        const s = ctx.state;
        if (s.power !== 'on' || s.boot.booting) fail(ERROR_CODES.PHONE_STATE, 'phone must be powered on and unlocked for simulation');
        const ev = args.event;
        if (!SIM_EVENTS.includes(ev)) fail(ERROR_CODES.PHONE_ARG, `unknown simulation event: ${String(ev)}`);
        if (s.locked) fail(ERROR_CODES.PHONE_STATE, 'phone is locked');
        let result = {};
        const next = ctx.mutate((d) => {
          const ui = d.ui;
          switch (ev) {
            case 'app_async_start': {
              if (ui.state !== 'app' || !ui.appId) fail(ERROR_CODES.PHONE_STATE, 'app_async_start requires an open app');
              d.apps[ui.appId].status = 'loading';
              ui.appState = 'loading';
              ui.loading = { appId: ui.appId, startedAt: Date.now(), attempt: (ui.loading?.attempt ?? 0) + 1 };
              result = { uiState: ui.state, appState: 'loading', appId: ui.appId };
              break;
            }
            case 'app_async_complete': {
              if (ui.appState !== 'loading') fail(ERROR_CODES.PHONE_STATE, 'no async load in progress');
              const appId = ui.appId;
              d.apps[appId].status = 'ready';
              ui.appState = 'ready';
              ui.loading = null;
              ui.error = null;
              result = { uiState: ui.state, appState: 'ready', appId };
              break;
            }
            case 'app_async_error': {
              if (ui.appState !== 'loading' && ui.state !== 'app') fail(ERROR_CODES.PHONE_STATE, 'no app load in progress');
              d.apps[ui.appId].status = 'error';
              ui.appState = 'error';
              ui.error = args.message ?? 'async_load_failed';
              ui.loading = null;
              result = { uiState: ui.state, appState: 'error', error: ui.error };
              break;
            }
            case 'network_offline': {
              d.network.offline = true;
              d.network.mode = 'offline';
              result = { offline: true };
              break;
            }
            case 'network_online': {
              d.network.offline = false;
              d.network.mode = 'online';
              d.network.latencyMs = 0;
              result = { offline: false };
              break;
            }
            case 'set_latency': {
              if (typeof args.latencyMs !== 'number' || args.latencyMs < 0 || args.latencyMs > 60000) fail(ERROR_CODES.PHONE_ARG, 'latencyMs must be in 0..60000');
              d.network.latencyMs = args.latencyMs;
              result = { latencyMs: args.latencyMs };
              break;
            }
            case 'timeout': {
              if (ui.appState !== 'loading') fail(ERROR_CODES.PHONE_STATE, 'no pending load to time out');
              if (ui.appId && d.apps[ui.appId]) d.apps[ui.appId].status = 'error';
              ui.appState = 'error';
              ui.error = 'timeout';
              ui.loading = null;
              result = { appState: 'error', error: 'timeout', retryable: true };
              break;
            }
            case 'retry': {
              if (ui.appState !== 'error' || !ui.appId) fail(ERROR_CODES.PHONE_STATE, 'no failed app state to retry');
              ui.appState = 'loading';
              ui.error = null;
              ui.loading = { appId: ui.appId, startedAt: Date.now(), attempt: (ui.loading?.attempt ?? 0) + 1 };
              result = { appState: 'loading', attempt: ui.loading.attempt };
              break;
            }
            case 'rapid_switch': {
              if (!Array.isArray(args.appIds) || args.appIds.length < 2 || args.appIds.length > 16) fail(ERROR_CODES.PHONE_ARG, 'rapid_switch requires 2..16 appIds');
              if (!['app', 'app_switcher'].includes(ui.state)) fail(ERROR_CODES.PHONE_STATE, 'rapid_switch requires an open app or app switcher');
              for (const id of args.appIds) if (typeof id !== 'string' || !hasOwn(d.apps, id)) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown app in rapid_switch: ${id}`);
              for (const id of args.appIds) {
                if (d.apps[id].status === 'crashed') fail(ERROR_CODES.PHONE_CRASHED, `app '${id}' is crashed`);
                if (ui.appId && ui.appId !== id && d.apps[ui.appId]) d.apps[ui.appId].background = true;
                ui.previousAppId = ui.appId;
                ui.appId = id;
                ui.state = 'app';
                ui.appState = d.apps[id].status === 'ready' ? 'ready' : d.apps[id].status;
                ui.overlay = null;
                d.apps[id].background = false;
                ui.transitionSeq += 1;
              }
              result = { appId: ui.appId, uiState: ui.state, appState: ui.appState, transitions: ui.transitionSeq };
              break;
            }
            case 'animation_interrupt': {
              const progress = typeof args.progress === 'number' ? args.progress : 0.5;
              if (progress < 0 || progress > 1) fail(ERROR_CODES.PHONE_ARG, 'animation progress must be in 0..1');
              ui.animation = { id: `anim_${(ui.animation?.id ?? 0) + 1}`, progress, interrupted: true, at: new Date().toISOString() };
              result = { animation: ui.animation };
              break;
            }
            case 'transition_start': {
              if (ui.transition) fail(ERROR_CODES.PHONE_BUSY, 'a transition is already running');
              if (typeof args.durationMs !== 'number' || args.durationMs < 0) fail(ERROR_CODES.PHONE_ARG, 'transition requires non-negative durationMs');
              ui.transition = { to: args.to ?? 'home', durationMs: args.durationMs, startedAt: Date.now(), progress: 0 };
              result = { transition: ui.transition };
              break;
            }
            case 'transition_end': {
              if (!ui.transition) fail(ERROR_CODES.PHONE_STATE, 'no transition in progress');
              const t = ui.transition;
              ui.transition = null;
              ui.transitionHistory = [...(ui.transitionHistory ?? []).slice(-15), { to: t.to, durationMs: t.durationMs, endedAt: new Date().toISOString() }];
              ui.state = t.to === 'app' ? 'app' : t.to;
              if (t.to !== 'app') ui.appId = null;
              ui.appState = t.to === 'app' ? 'ready' : 'none';
              result = { uiState: ui.state, transitionEnded: true };
              break;
            }
            case 'orientation': {
              const allowed = ['portrait', 'landscape', 'reverse-portrait', 'reverse-landscape'];
              if (!allowed.includes(args.value)) fail(ERROR_CODES.PHONE_ARG, `orientation must be one of ${allowed.join('|')}`);
              ui.orientation = args.value;
              d.render.orientation = args.value;
              result = { orientation: args.value, render: { width: args.value.includes('landscape') ? d.render.height : d.render.width, height: args.value.includes('landscape') ? d.render.width : d.render.height } };
              break;
            }
            case 'split_screen': {
              if (ctx.kernel.profile.includes('larp')) fail(ERROR_CODES.PHONE_UNSUPPORTED, 'split screen is not supported by the Larp-City compatibility profile');
              if (typeof args.enabled !== 'boolean') fail(ERROR_CODES.PHONE_ARG, 'split_screen requires boolean enabled');
              if (args.enabled && !ui.appId) fail(ERROR_CODES.PHONE_STATE, 'split screen requires an open app');
              ui.splitScreen = args.enabled;
              result = { splitScreen: args.enabled };
              break;
            }
            case 'pip_enter': {
              if (ctx.kernel.profile.includes('larp')) fail(ERROR_CODES.PHONE_UNSUPPORTED, 'picture-in-picture is not supported by the Larp-City compatibility profile');
              if (ui.state !== 'app' || !ui.appId) fail(ERROR_CODES.PHONE_STATE, 'PiP requires an open app');
              ui.pip = { appId: ui.appId, fromState: ui.state };
              result = { pip: ui.pip };
              break;
            }
            case 'pip_exit': {
              if (!ui.pip) fail(ERROR_CODES.PHONE_STATE, 'PiP is not active');
              ui.pip = null;
              result = { pip: null };
              break;
            }
            case 'app_crash': {
              const appId = args.appId ?? ui.appId ?? 'phone';
              const app = typeof appId === 'string' && hasOwn(d.apps, appId) ? d.apps[appId] : null;
              if (!app) fail(ERROR_CODES.PHONE_NOT_FOUND, `unknown app: ${appId}`);
              app.status = 'crashed';
              ui.state = 'app_crash';
              ui.crashed = true;
              ui.recoveryAvailable = true;
              ui.overlay = null;
              ui.keyboardOpen = false;
              ui.crash = { appId, at: new Date().toISOString(), returnState: ui.previousState ?? 'home' };
              d.recovery.attempts += 0;
              d.recovery.lastCrashAt = ui.crash.at;
              result = { uiState: ui.state, crashedAppId: appId, recoveryAvailable: true };
              break;
            }
            case 'recover': {
              if (ui.state !== 'app_crash') fail(ERROR_CODES.PHONE_STATE, 'no app crash to recover from');
              const crashedApp = ui.crash?.appId;
              if (typeof crashedApp === 'string' && hasOwn(d.apps, crashedApp)) d.apps[crashedApp].status = 'ready';
              const backToApp = args.restartApp === true && crashedApp;
              d.recovery.attempts += 1;
              d.recovery.lastRecoveredAt = new Date().toISOString();
              ui.crashed = false;
              ui.recoveryAvailable = false;
              ui.crash = null;
              ui.overlay = null;
              if (backToApp) {
                ui.appId = crashedApp;
                ui.state = 'app';
                ui.appState = 'ready';
                ui.error = null;
              } else {
                ui.state = 'recovery';
                ui.appId = null;
                ui.appState = 'none';
                ui.recoveryScreen = { shownAt: Date.now(), attempts: d.recovery.attempts };
              }
              result = { uiState: ui.state, appId: ui.appId, appState: ui.appState, recoveryAttempts: d.recovery.attempts };
              break;
            }
            case 'background': {
              if (ui.state !== 'app' || !ui.appId) fail(ERROR_CODES.PHONE_STATE, 'no foreground app to background');
              d.apps[ui.appId].background = true;
              ui.backgroundedAppId = ui.appId;
              ui.state = 'home';
              ui.overlay = null;
              ui.appState = 'none';
              result = { uiState: ui.state, backgroundedAppId: ui.backgroundedAppId };
              break;
            }
            case 'foreground': {
              if (!ui.backgroundedAppId) fail(ERROR_CODES.PHONE_STATE, 'no backgrounded app to foreground');
              const id = ui.backgroundedAppId;
              d.apps[id].background = false;
              ui.appId = id;
              ui.state = 'app';
              ui.appState = d.apps[id].status === 'ready' ? 'ready' : d.apps[id].status;
              ui.backgroundedAppId = null;
              result = { uiState: ui.state, appId: id, appState: ui.appState };
              break;
            }
            case 'notification_post': {
              if (!isStr(args.title, 1, 120)) fail(ERROR_CODES.PHONE_ARG, 'notification title must be 1..120 chars');
              const max = ctx.cfg('maxNotifications');
              if (d.notifications.length >= max) fail(ERROR_CODES.LIMIT, `notification limit reached (${max})`);
              const note = { id: `note_${d.notifications.length + 1}`, title: args.title, body: String(args.body ?? '').slice(0, 512), priority: ['low', 'normal', 'high'].includes(args.priority) ? args.priority : 'normal', at: new Date().toISOString(), read: false };
              d.notifications.push(note);
              result = { notification: note, count: d.notifications.length };
              break;
            }
            case 'notification_clear': {
              const count = d.notifications.length;
              d.notifications = [];
              if (ui.state === 'notification_center') ui.appState = 'empty';
              result = { cleared: count };
              break;
            }
            case 'suspend': {
              ui.suspended = true;
              result = { suspended: true };
              break;
            }
            case 'resume': {
              if (!ui.suspended) fail(ERROR_CODES.PHONE_STATE, 'phone is not suspended');
              ui.suspended = false;
              result = { suspended: false, uiState: ui.state };
              break;
            }
            default:
              fail(ERROR_CODES.PHONE_ARG, `unhandled simulation event: ${ev}`);
          }
        });
        ctx.emit('simulate', { event: ev, uiState: next.ui.state, appState: next.ui.appState });
        return { event: ev, ...result, uiState: next.ui.state, appState: next.ui.appState, version: ctx.version };
      },
    },
  };

  const hooks = {
    'phone.renderBudget': {
      type: 'function_hook',
      target: 'phone.renderFrame',
      description: 'Throttle render callback work by a scale factor.',
      handler: (ctx, args, params) => {
        const workMs = args.frameMs ?? 12;
        if (typeof workMs !== 'number' || !Number.isFinite(workMs) || workMs < 0 || workMs > 1000) fail(ERROR_CODES.PHONE_ARG, 'frameMs must be a number in 0..1000');
        const scale = typeof params.scale === 'number' ? params.scale : 0.5;
        const budget = ctx.cfg('renderBudgetMs');
        const frameMs = Math.min(budget, workMs * scale);
        const result = { frame_ms: Number(frameMs.toFixed(3)), work_ms: workMs, budget_ms: budget, dispatch: 'hook', throttled: true, dropped: false, hook: 'phone.renderThrottle', scale };
        ctx.emit('frame', { frame_ms: result.frame_ms, work_ms: workMs, budget_ms: budget, hook: 'phone.renderThrottle' });
        return result;
      },
    },
  };

  return {
    meta,
    initialState: () => ({
      power: 'off',
      locked: true,
      boot: { booting: false, startedAt: null, bootedAt: null },
      ui: {
        state: 'off',
        previousState: null,
        appId: null,
        previousAppId: null,
        appState: 'none',
        overlay: null,
        error: null,
        errorState: null,
        crashed: false,
        crash: null,
        recoveryAvailable: false,
        recoveryScreen: null,
        keyboardOpen: false,
        focus: { type: 'home', id: 'home' },
        focusHistory: [],
        activeThreadId: null,
        ime: { text: '', composing: false, language: 'en-US' },
        transition: null,
        transitionSeq: 0,
        transitionHistory: [],
        animation: null,
        orientation: 'portrait',
        splitScreen: false,
        pip: null,
        backgroundedAppId: null,
        suspended: false,
        minimizedCall: false,
        loading: null,
        overlayHistory: [],
      },
      apps: Object.fromEntries(
        Object.entries(APPS).map(([id, a]) => [id, { id, name: a.name, status: a.status, background: false, requiresNetwork: a.requiresNetwork, lastOpenedAt: null }]),
      ),
      notifications: [{ id: 'note_seed', title: 'Welcome to ViceKit', body: 'PhoneKit is simulated and sandboxed.', priority: 'normal', at: '2026-01-01T00:00:00.000Z', read: false }],
      call: { state: 'idle', from: null, startedAt: null, muted: false },
      messageThreads: {
        frank: { id: 'frank', name: 'Frank', unread: 1, messages: [{ id: 'msg_1', from: 'them', text: 'Meet at the marina.', at: '2026-01-01T00:00:00.000Z', pending: false }] },
        sam: { id: 'sam', name: 'Sam', unread: 0, messages: [] },
        new: { id: 'new', name: 'New Thread', unread: 0, messages: [] },
      },
      map: { markers: [], current: null },
      browser: { url: 'about:blank', history: [], loading: false, error: null, pageTitle: null, attempts: 0 },
      music: { playlist: [], current: null },
      audio: { volume: 0.6, musicTrack: null, playing: false, muted: false },
      network: { mode: 'online', offline: false, latencyMs: 0 },
      settings: { wifi: true, bluetooth: false, brightness: 0.8, volume: 0.6, airplaneMode: false, doNotDisturb: false, language: 'en-US', timeFormat: '24h', wallpaper: 'sunset' },
      accessibility: { fontScale: 1.0, highContrast: false, reducedMotion: false, screenReader: false },
      render: {
        width: 1080,
        height: 2400,
        dpi: 420,
        scale: 1.0,
        hdr: false,
        colorSpace: 'srgb',
        fps: 60,
        vsync: true,
        antialias: 'msaa2x',
        blur: true,
        shadows: true,
        transparency: 0.0,
        longTextOverflow: 'ellipsis',
        font: 'default',
        iconTheme: 'default',
        fontScale: 1.0,
        emoji: true,
        locale: 'en-US',
        rtl: false,
        highContrast: false,
        reducedMotion: false,
        orientation: 'portrait',
        frameCount: 0,
        lastFrameMs: null,
        droppedFrames: 0,
      },
      input: {
        mode: 'touch',
        seq: 0,
        lastType: null,
        lastEvent: null,
        pointer: { x: 0, y: 0, down: false, pressure: 0 },
        gesture: null,
        lastGesture: null,
        multiTouch: null,
        hover: false,
        focusedElement: 'home',
        focusHistory: [],
        gamepad: null,
        keyboard: null,
        lastShortcut: null,
        keyboardOpen: false,
        ime: null,
        clipboard: '',
        clipboardDraft: '',
        drag: null,
      },
      resources: { textures: 12, fonts: 4, audio: 3, handles: 32, leakedHandles: 0, loadedAudio: [] },
      recovery: { attempts: 0, lastCrashAt: null, lastRecoveredAt: null },
      metrics: { last_frame_ms: 0, frames_sampled: 0 },
    }),
    config: {
      renderBudgetMs: 8,
      updateHz: 60,
      maxNotifications: 32,
      maxMessageLength: 2000,
      appSwitchDelayMs: 0,
    },
    memoryRegions: [
      { id: 'phone.render.config', name: 'Phone render config (budgetMs, updateHz, maxNotifications, reserved)', baseAddress: 0x7ff600100000, hex: '080000003c0000002000000000000000' },
    ],
    vtables: {
      'phone.render.dispatch': 0x7ff600201000,
    },
    methods,
    hooks,
  };
}
