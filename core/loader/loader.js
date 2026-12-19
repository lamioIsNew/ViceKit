import fs from 'node:fs';
import { ViceKitError, ERROR_CODES, toErrorPayload } from '../errors.js';
import { deepClone, sha256, shortId, permissionMatches } from '../util.js';
import { LuauProcessVm, DEFAULT_NATIVE_HOST } from '../vm/luau-process-vm.js';
import { buildModSource, DEFAULT_SDK_DIR } from '../sandbox/sdk-loader.js';
import { readPackage } from './package.js';

/**
 * ModLoader loads validated .vckpkg packages into independent Luau VM
 * processes. It enforces the 100 MB total RAM budget and the 10 MB
 * virtualization-layer overhead budget, grants only permissions declared in
 * the manifest (intersected with caller grants), and ties each mod session to
 * the Runtime Agent's CommandBus path.
 */
export class ModLoader {
  constructor({
    runtime,
    sdkDir = DEFAULT_SDK_DIR,
    nativeHostPath = DEFAULT_NATIVE_HOST,
    maxMods = 16,
    defaultMemoryBytes = 8 * 1024 * 1024,
    minMemoryBytes = 1024 * 1024,
    maxTotalModRamBytes = 100 * 1024 * 1024,
    baseOverheadBytes = 2 * 1024 * 1024,
    perVmOverheadBytes = 512 * 1024,
    maxOverheadBytes = 10 * 1024 * 1024,
    requireAllGrants = false,
  } = {}) {
    if (!runtime) throw new ViceKitError(ERROR_CODES.ARG, 'ModLoader requires a GameRuntime');
    this.runtime = runtime;
    this.sdkDir = sdkDir;
    this.nativeHostPath = nativeHostPath;
    this.maxMods = maxMods;
    this.defaultMemoryBytes = defaultMemoryBytes;
    this.minMemoryBytes = minMemoryBytes;
    this.maxTotalModRamBytes = maxTotalModRamBytes;
    this.baseOverheadBytes = baseOverheadBytes;
    this.perVmOverheadBytes = perVmOverheadBytes;
    this.maxOverheadBytes = maxOverheadBytes;
    this.requireAllGrants = requireAllGrants;
    this.mods = new Map();
    // Synchronous reservations close the gap between budget check and the first await,
    // so concurrent loadPackage calls can never oversubscribe RAM/overhead or reuse a mod id.
    this.reservations = new Map();
  }

  _plannedRam(extraBytes = 0) {
    let used = 0;
    for (const rec of this.mods.values()) used += rec.memory_bytes;
    for (const reservation of this.reservations.values()) used += reservation.memory_bytes;
    return used + extraBytes;
  }

  _plannedOverhead(extraMods = 0) {
    return this.baseOverheadBytes + this.perVmOverheadBytes * (this.mods.size + this.reservations.size + extraMods);
  }

  budgetStatus() {
    const usedRam = this._plannedRam();
    const overhead = this._plannedOverhead();
    return {
      mods: this.mods.size,
      pending_reservations: this.reservations.size,
      max_mods: this.maxMods,
      configured_mod_ram_bytes: usedRam,
      max_total_mod_ram_bytes: this.maxTotalModRamBytes,
      virtualization_overhead_bytes: overhead,
      max_virtualization_overhead_bytes: this.maxOverheadBytes,
      total_budget_bytes: 100 * 1024 * 1024,
      ram_ok: usedRam <= this.maxTotalModRamBytes,
      overhead_ok: overhead <= this.maxOverheadBytes,
    };
  }

  _checkBudgets(memoryBytes) {
    if (this.mods.size + this.reservations.size + 1 > this.maxMods) {
      throw new ViceKitError(ERROR_CODES.VM_BUDGET_OVERHEAD, `mod limit reached (${this.maxMods}) under the 10 MB virtualization overhead budget`);
    }
    const nextRam = this._plannedRam(memoryBytes);
    if (nextRam > this.maxTotalModRamBytes) {
      throw new ViceKitError(ERROR_CODES.VM_BUDGET_RAM, `mod RAM budget exceeded: ${nextRam} > ${this.maxTotalModRamBytes}`, {
        planned_bytes: nextRam,
        max_total_mod_ram_bytes: this.maxTotalModRamBytes,
      });
    }
    const nextOverhead = this._plannedOverhead(1);
    if (nextOverhead > this.maxOverheadBytes) {
      throw new ViceKitError(ERROR_CODES.VM_BUDGET_OVERHEAD, `virtualization overhead budget exceeded: ${nextOverhead} > ${this.maxOverheadBytes}`, {
        planned_overhead_bytes: nextOverhead,
        max_overhead_bytes: this.maxOverheadBytes,
      });
    }
    return { ram: nextRam, overhead: nextOverhead };
  }

  async loadPackage(packageInput, { grantedPermissions = null, task_id = null, ai_id = null, role = 'script', memoryBytes = null, loadBudget = 300000, trace_id = null, modId = null } = {}) {
    let buffer;
    if (Buffer.isBuffer(packageInput)) buffer = packageInput;
    else if (typeof packageInput === 'string') {
      try {
        buffer = fs.readFileSync(packageInput);
      } catch (err) {
        throw new ViceKitError(ERROR_CODES.PKG_FORMAT, `cannot read package file: ${err.message}`);
      }
    } else if (packageInput instanceof Uint8Array) buffer = Buffer.from(packageInput);
    else throw new ViceKitError(ERROR_CODES.ARG, 'packageInput must be a Buffer, Uint8Array or file path');

    if (grantedPermissions !== null && !Array.isArray(grantedPermissions)) {
      throw new ViceKitError(ERROR_CODES.ARG, 'grantedPermissions must be an array of permission strings, null, or omitted');
    }

    const pkg = readPackage(buffer);
    const manifest = pkg.manifest;
    const memory = memoryBytes ?? this.defaultMemoryBytes;
    if (!Number.isInteger(memory) || memory < this.minMemoryBytes || memory > 64 * 1024 * 1024) {
      throw new ViceKitError(ERROR_CODES.ARG, `memoryBytes must be an integer in ${this.minMemoryBytes}..${64 * 1024 * 1024}`);
    }
    const id = modId ?? `mod:${manifest.id}`;
    if (this.mods.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `mod already loaded: ${id}`);
    if (this.reservations.has(id)) throw new ViceKitError(ERROR_CODES.CONFLICT, `mod is already loading: ${id}`);

    const grantList = grantedPermissions === null ? null : [...grantedPermissions];
    const effectivePermissions = grantList === null ? [...manifest.permissions] : manifest.permissions.filter((p) => grantList.some((g) => permissionMatches(g, p)));
    const missing = manifest.permissions.filter((p) => !effectivePermissions.includes(p));
    if (this.requireAllGrants && missing.length > 0) {
      throw new ViceKitError(ERROR_CODES.PKG_PERMISSION, `caller did not grant all permissions requested by ${manifest.id}: ${missing.join(', ')}`, { missing });
    }

    const entryData = pkg.entries.get(manifest.entry);
    const entryFile = pkg.files.find((f) => f.path === manifest.entry);
    if (!entryFile || entryFile.kind !== 'script') throw new ViceKitError(ERROR_CODES.UNSUPPORTED, 'only .vck source entries can be executed by the loader');
    const entrySource = entryData.toString('utf8');
    const fullSource = buildModSource(entrySource, { sdkDir: this.sdkDir });

    // Reserve budget + id synchronously before the first await (no interleaving loads can oversubscribe).
    const budgets = this._checkBudgets(memory);
    const reservation = { memory_bytes: memory };
    this.reservations.set(id, reservation);

    let session = null;
    let vm = null;
    let committed = false;
    try {
      session = this.runtime.runtimeAgent.attach_session({
        ai_id: ai_id ?? `mod:${manifest.id}`,
        role,
        permissions: effectivePermissions,
        task_id,
        trace_id,
      });
      vm = new LuauProcessVm({
        modId: id,
        name: manifest.name,
        memoryBytes: memory,
        executablePath: this.nativeHostPath,
        hostRouter: (method, args) => this.runtime.runtimeAgent.invokeFromVm({ session_id: session.session_id }, method, args),
      });
      await vm.init();
      const loaded = await vm.load(fullSource, manifest.entry, { budget: loadBudget });
      if (!loaded.ok) {
        const code = loaded.error?.code ?? ERROR_CODES.VM_SCRIPT;
        throw new ViceKitError(code, `mod ${manifest.id} failed to load: ${loaded.error?.message ?? 'unknown Luau error'}`, {
          mod_id: manifest.id,
          entry: manifest.entry,
          logs: loaded.logs ?? [],
          stats: loaded.stats ?? {},
        });
      }
      const record = {
        mod_id: id,
        manifest: deepClone(manifest),
        package_hash: pkg.meta.package_hash,
        package_size: pkg.meta.size,
        granted_permissions: effectivePermissions,
        denied_permissions: missing,
        session_id: session.session_id,
        ai_id: session.ai_id,
        task_id,
        vm,
        memory_bytes: memory,
        overhead_bytes: this.perVmOverheadBytes,
        resource_files: pkg.files.filter((f) => f.kind !== 'script').map((f) => ({ path: f.path, kind: f.kind, sha256: f.sha256 })),
        load_logs: loaded.logs ?? [],
        load_stats: loaded.stats ?? {},
        load_result: loaded,
        loaded_at: new Date().toISOString(),
      };
      this.mods.set(id, record);
      committed = true;
      this.runtime.registeredVms.add(vm);
      this.runtime.eventBus.publish('mod.loaded', {
        resource: 'loader',
        version: this.mods.size,
        payload: { mod_id: id, manifest_id: manifest.id, version: manifest.version, permissions: effectivePermissions, denied: missing, memory_bytes: memory, package_hash: pkg.meta.package_hash },
        trace_id: trace_id ?? session.trace_id,
      });
      return {
        ok: true,
        mod_id: id,
        manifest: deepClone(manifest),
        permissions: effectivePermissions,
        denied_permissions: missing,
        session_id: session.session_id,
        memory_bytes: memory,
        memory_limit: memory,
        memory_used: loaded.stats.memory_used ?? null,
        memory_peak: loaded.stats.memory_peak ?? null,
        logs: loaded.logs ?? [],
        package_hash: pkg.meta.package_hash,
        budgets,
        resource_files: record.resource_files,
      };
    } catch (err) {
      if (vm) {
        try {
          await vm.destroy();
        } catch {
          // ignore
        }
      }
      if (session) {
        try {
          this.runtime.runtimeAgent.detach_session(session.session_id);
        } catch {
          // ignore
        }
      }
      if (err instanceof ViceKitError) throw err;
      throw new ViceKitError(ERROR_CODES.VM_SCRIPT, `failed to load mod ${manifest.id}: ${err.message}`);
    } finally {
      if (!committed && vm) this.runtime.registeredVms.delete(vm);
      if (this.reservations.get(id) === reservation) this.reservations.delete(id);
    }
  }

  _require(modId) {
    const rec = this.mods.get(modId);
    if (!rec) throw new ViceKitError(ERROR_CODES.NOT_FOUND, `mod not loaded: ${modId}`);
    return rec;
  }

  async callMod(modId, exportName, args = [], { budget = 100000, timeoutMs = 8000 } = {}) {
    const rec = this._require(modId);
    const res = await rec.vm.call(exportName, args, { budget, timeoutMs });
    rec.last_call = { export: exportName, ok: res.ok, at: new Date().toISOString() };
    return res;
  }

  async tickMods({ dtMs = 16.6667, budget = 50000 } = {}) {
    const results = [];
    const tick = this.runtime.kernel.tickCount + 1;
    for (const rec of this.mods.values()) {
      try {
        const res = await rec.vm.call('on_tick', [{ dtMs, tick }], { budget });
        if (!res.ok && res.error?.code === ERROR_CODES.VM_EXPORT) {
          results.push({ mod_id: rec.mod_id, export: 'on_tick', ok: true, skipped: true, reason: 'no on_tick export' });
        } else {
          results.push({ mod_id: rec.mod_id, export: 'on_tick', ...res });
        }
      } catch (err) {
        results.push({ mod_id: rec.mod_id, export: 'on_tick', ok: false, error: toErrorPayload(err) });
      }
    }
    return results;
  }

  listMods() {
    return [...this.mods.values()].map((r) => ({
      mod_id: r.mod_id,
      manifest: deepClone(r.manifest),
      permissions: [...r.granted_permissions],
      denied_permissions: [...r.denied_permissions],
      session_id: r.session_id,
      memory_bytes: r.memory_bytes,
      package_hash: r.package_hash,
      load_stats: r.load_stats,
      last_call: r.last_call ?? null,
    }));
  }

  hasMod(modId) {
    return this.mods.has(modId);
  }

  async unloadMod(modId) {
    const rec = this._require(modId);
    this.mods.delete(modId);
    this.runtime.registeredVms.delete(rec.vm);
    try {
      await rec.vm.destroy();
    } catch {
      // ignore
    }
    try {
      this.runtime.runtimeAgent.detach_session(rec.session_id);
    } catch {
      // ignore
    }
    this.runtime.eventBus.publish('mod.unloaded', { resource: 'loader', version: this.mods.size, payload: { mod_id: modId } });
    return { mod_id: modId, unloaded: true };
  }

  async unloadAll() {
    for (const id of [...this.mods.keys()]) await this.unloadMod(id);
    return { unloaded: true };
  }

  /** Convenience for tests/tools: build a one-script package from source and load it. */
  async loadSource({ source, manifest = {}, entry = 'scripts/main.vck', ...options } = {}) {
    const { createZip } = await import('./zip.js');
    const fullManifest = {
      id: manifest.id ?? 'dev.example.mod',
      name: manifest.name ?? 'devmod',
      version: manifest.version ?? '0.1.0',
      api_version: '1.0',
      entry,
      description: manifest.description ?? 'Development mod loaded from source.',
      author: manifest.author ?? 'ViceKit Developer',
      kits: manifest.kits ?? ['phone'],
      permissions: manifest.permissions ?? [],
      files: [],
    };
    const scriptBuf = Buffer.from(source, 'utf8');
    fullManifest.files = [{ path: entry, kind: 'script', sha256: sha256(scriptBuf) }];
    const manifestBuf = Buffer.from(`${JSON.stringify(fullManifest, null, 2)}\n`, 'utf8');
    const buffer = createZip([
      { name: 'manifest.json', data: manifestBuf },
      { name: entry, data: scriptBuf },
    ]);
    return this.loadPackage(buffer, options);
  }
}

export { shortId };
