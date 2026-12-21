import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ViceKitError, ERROR_CODES, assert } from '../errors.js';
import { nowIso, shortId } from '../util.js';
import { RuntimeKernel } from './kernel.js';
import { RuntimeAgent } from './runtime-agent.js';
import { EventBus } from '../session/event-bus.js';
import { AuditLog } from '../session/audit-log.js';
import { CommandBus } from '../command-bus/command-bus.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { ProbeRegistry } from '../analysis/probe-registry.js';
import { ArtifactStore } from '../analysis/artifact-store.js';
import { SnapshotStore } from '../hotpatch/snapshot-store.js';
import { HotpatchManager } from '../hotpatch/manager.js';
import { getDefaultMatrixRegistry } from '../usage-matrix/registry.js';

export const KIT_NAMES = Object.freeze(['phone', 'camera', 'vehicle', 'texture', 'character', 'npc', 'map', 'game']);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function loadKitModules(names = KIT_NAMES) {
  const modules = [];
  for (const name of names) {
    const url = new URL(`../../kits/${name}/index.js`, import.meta.url);
    const mod = await import(url.href);
    modules.push(mod);
  }
  return modules;
}

/**
 * GameRuntime wires one game instance: kernel, event bus, audit log, command
 * bus, dynamic-analysis probes/artifacts, hotpatch manager, orchestrator and
 * the single Runtime Agent.
 */
export class GameRuntime {
  constructor({
    kitModules = [],
    diskGuard = null,
    instance = {},
    clock = () => new Date(),
    matrixRegistry = null,
    maxEventRetention = 5000,
    maxProbes = 64,
    leaseTtlMs = 30000,
    writeWindowTtlMs = 5000,
    lockTimeoutMs = 2000,
  } = {}) {
    if (!diskGuard) throw new ViceKitError(ERROR_CODES.ARG, 'GameRuntime requires a DiskGuard for artifacts and bounded disk output');
    this.diskGuard = diskGuard;
    this.clock = clock;
    this.repoRoot = REPO_ROOT;
    this.instance = {
      instance_id: instance.instance_id ?? shortId('inst'),
      launcher: instance.launcher ?? 'Harness',
      profile: instance.profile ?? 'vodaka-series-s',
      mode: instance.mode ?? 'harness',
      game_version: instance.game_version ?? '1.0.2.1',
      renderer: instance.renderer ?? (instance.launcher === 'Larp-City' ? 'larp-compat' : 'vodaka-d3d12'),
      pid: instance.pid ?? process.pid,
    };

    this.kernel = new RuntimeKernel({ launcher: this.instance.launcher, profile: this.instance.profile, clock });
    this.eventBus = new EventBus({ maxRetained: maxEventRetention, clock });
    this.audit = new AuditLog({ clock });
    this.kernel.on('resource.changed', (change) => {
      this.eventBus.publish('resource.changed', {
        resource: change.kit,
        version: change.version,
        payload: { kit: change.kit, before_version: change.beforeVersion, version: change.version, source: change.meta?.source ?? null, at: change.at },
        trace_id: change.meta?.trace_id ?? null,
      });
    });

    this.probeRegistry = new ProbeRegistry({ kernel: this.kernel, eventBus: this.eventBus, clock });
    this.artifactStore = new ArtifactStore({ diskGuard, eventBus: this.eventBus, audit: this.audit, clock });
    this.snapshotStore = new SnapshotStore({ clock });
    // Default to the repository's real usage matrices so patch candidates must reference an
    // existing matrix item (tests may inject a custom registry, or false to disable).
    const effectiveMatrixRegistry = matrixRegistry === null ? getDefaultMatrixRegistry() : matrixRegistry || null;
    this.hotpatchManager = new HotpatchManager({
      kernel: this.kernel,
      snapshotStore: this.snapshotStore,
      artifactStore: this.artifactStore,
      matrixRegistry: effectiveMatrixRegistry,
      clock,
      audit: this.audit,
      eventBus: this.eventBus,
      diskGuard,
    });
    this.commandBus = new CommandBus({ kernel: this.kernel, eventBus: this.eventBus, audit: this.audit, clock });
    this.orchestrator = new Orchestrator({
      kernel: this.kernel,
      commandBus: this.commandBus,
      hotpatchManager: this.hotpatchManager,
      artifactStore: this.artifactStore,
      eventBus: this.eventBus,
      audit: this.audit,
      clock,
      defaultLeaseTtlMs: leaseTtlMs,
      defaultWriteWindowMs: writeWindowTtlMs,
      defaultLockTimeoutMs: lockTimeoutMs,
    });
    this.hotpatchManager.orchestrator = this.orchestrator;
    this.runtimeAgent = new RuntimeAgent({
      kernel: this.kernel,
      commandBus: this.commandBus,
      orchestrator: this.orchestrator,
      hotpatchManager: this.hotpatchManager,
      probeRegistry: this.probeRegistry,
      artifactStore: this.artifactStore,
      snapshotStore: this.snapshotStore,
      eventBus: this.eventBus,
      audit: this.audit,
      clock,
    });
    this.hotpatchManager.scriptInstaller = this.runtimeAgent;

    this.kitModules = new Map();
    this.registeredVms = new Set();
    // Share the VM lifecycle set so injected script VMs are disposed with the runtime too.
    this.runtimeAgent.registeredVms = this.registeredVms;
    for (const mod of kitModules) this.registerKit(mod);
  }

  registerKit(mod) {
    assert(mod && typeof mod === 'object', ERROR_CODES.ARG, 'kit module must be an object');
    const kit = typeof mod.createKit === 'function' ? mod.createKit(this.kernel) : mod.kit ?? mod.default ?? mod;
    const meta = kit.meta ?? mod.meta;
    assert(meta && typeof meta.name === 'string' && meta.name.length > 0, ERROR_CODES.ARG, 'kit module requires meta.name');
    const name = meta.name;
    if (this.kitModules.has(name)) throw new ViceKitError(ERROR_CODES.CONFLICT, `kit already registered: ${name}`);
    const initialState = typeof kit.initialState === 'function' ? kit.initialState() : kit.initialState;
    assert(initialState !== undefined, ERROR_CODES.ARG, `kit ${name} requires initialState`);
    this.kernel.registerResource(name, initialState);
    this.kernel.registerConfig(name, kit.config ?? {});

    for (const region of kit.memoryRegions ?? []) {
      this.kernel.registerMemoryRegion(region.id, region);
    }
    const vtables = kit.vtables ?? {};
    if (Array.isArray(vtables)) {
      for (const v of vtables) this.kernel.registerVtable(v.slot, v.pointer);
    } else {
      for (const [slot, pointer] of Object.entries(vtables)) this.kernel.registerVtable(slot, pointer);
    }

    const methods = kit.methods ?? {};
    for (const [method, def] of Object.entries(methods)) {
      if (!method.startsWith(`${name}.`)) throw new ViceKitError(ERROR_CODES.ARG, `kit ${name} method ${method} must be namespaced as ${name}.*`);
      if (!def || typeof def.handler !== 'function') throw new ViceKitError(ERROR_CODES.ARG, `method ${method} requires handler`);
      this.kernel.registerHandler(method, {
        kit: name,
        kind: def.kind,
        permission: def.permission ?? `${name}.${def.kind}`,
        fn: def.handler,
        description: def.description ?? '',
        args: def.args ?? [],
        timeout_ms: def.timeout_ms ?? 2000,
      });
    }

    const hooks = kit.hooks ?? {};
    for (const [hookName, hook] of Object.entries(hooks)) {
      const fullName = hookName.startsWith(`${name}.`) ? hookName : `${name}.${hookName}`;
      this.hotpatchManager.registerHook(fullName, { ...hook, kit: name });
    }

    // Namespaced hotpatch candidates declared by the kit for docs/matrix cross-check.
    const record = {
      name,
      version: meta.version ?? '0.1.0',
      meta: { ...meta, name },
      methodNames: Object.keys(methods),
      hookNames: Object.keys(hooks).map((h) => (h.startsWith(`${name}.`) ? h : `${name}.${h}`)),
    };
    this.kitModules.set(name, record);
    return record;
  }

  getKitMeta(name) {
    const rec = this.kitModules.get(name);
    if (!rec) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `kit not registered: ${name}`);
    return rec.meta;
  }

  listKits() {
    return [...this.kitModules.keys()];
  }

  getKitApi(name) {
    const rec = this.kitModules.get(name);
    if (!rec) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `kit not registered: ${name}`);
    return {
      name,
      version: rec.version,
      meta: rec.meta,
      hooks: [...rec.hookNames],
      methods: rec.methodNames.map((m) => {
        const h = this.kernel.getHandler(m);
        return { name: h.method, kind: h.kind, permission: h.permission, description: h.description, args: h.args, timeout_ms: h.timeout_ms };
      }),
    };
  }

  apiCatalog() {
    const kits = [...this.kitModules.keys()].map((name) => this.getKitApi(name));
    const permissions = new Set();
    for (const kid of kits) {
      permissions.add(kid.meta.permissions.read);
      permissions.add(kid.meta.permissions.write);
      for (const m of kid.methods) permissions.add(m.permission);
    }
    return { api_version: '1.0', kits, permissions: [...permissions].sort() };
  }

  adminPermissions() {
    return ['analysis.probe', 'hotpatch.apply', 'hotpatch.verify', 'hotpatch.rollback', 'runtime.snapshot', 'artifact.write', 'artifact.read', 'orchestrator.submit', 'orchestrator.start', 'orchestrator.control', 'orchestrator.complete', 'checkpoint.commit', 'write.window', 'disk.admin'];
  }

  grantAllPermissions() {
    return [...new Set([...this.apiCatalog().permissions, ...this.adminPermissions()])];
  }

  attachVm(vm, sessionId) {
    this.registeredVms.add(vm);
    const session = this.runtimeAgent.getSession(sessionId);
    vm.setHostRouter((method, args) => this.runtimeAgent.invokeFromVm({ session_id: session.session_id }, method, args));
    return vm;
  }

  async tick(dtMs = 16.6667) {
    const t = await this.kernel.tick(dtMs);
    this.orchestrator.tick();
    return t;
  }

  getStatus() {
    return {
      instance: this.instance,
      kits: this.listKits(),
      kernel: {
        tick: this.kernel.tickCount,
        time_ms: this.kernel.timeMs,
        resource_versions: this.kernel.resourceVersions(),
        calls: this.kernel.getCallStats(),
      },
      command_bus: this.commandBus.getStats(),
      orchestrator: this.orchestrator.get_status(),
      probes: this.probeRegistry.listProbes(),
      patches: this.hotpatchManager.listPatches(),
      artifacts: this.artifactStore.listArtifacts().length,
      disk: this.diskGuard.status(),
      event_cursor: this.eventBus.getCursor(),
      audit_entries: this.audit.count(),
    };
  }

  async dispose() {
    for (const vm of [...this.registeredVms]) {
      try {
        await vm.destroy();
      } catch {
        // ignore
      }
    }
    this.registeredVms.clear();
    for (const sess of this.runtimeAgent.listSessions()) {
      try {
        this.runtimeAgent.detach_session(sess.session_id);
      } catch {
        // ignore
      }
    }
  }
}

export async function createGameRuntime(options = {}) {
  const kits = options.kits ?? KIT_NAMES;
  const kitModules = options.kitModules ?? (await loadKitModules(kits));
  return new GameRuntime({ ...options, kitModules });
}

export { nowIso };
