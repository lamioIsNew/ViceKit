import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ViceKitError, ERROR_CODES, mapHostErrorToCode } from '../errors.js';
import { shortId } from '../util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_NATIVE_HOST = path.resolve(HERE, 'native', 'bin', 'vicekit-luau-host.exe');

function normalizeResult(msg) {
  if (msg.ok) {
    return { ok: true, value: msg.value ?? null, logs: msg.logs ?? [], stats: msg.stats ?? {} };
  }
  const hostCode = msg.error?.code ?? 'VK_E_SCRIPT';
  return {
    ok: false,
    error: {
      code: mapHostErrorToCode(hostCode),
      host_code: hostCode,
      message: msg.error?.message ?? 'Luau execution failed',
      details: { status: msg.error?.status ?? null },
    },
    logs: msg.logs ?? [],
    stats: msg.stats ?? {},
  };
}

/**
 * One native Luau host process == one mod VM instance.
 *
 * Host calls emitted by the VM are serviced asynchronously by `hostRouter`
 * (RuntimeAgent.invokeFromVm), which enforces permissions, resource versions,
 * idempotency, write windows and auditing. The VM itself has no file, process,
 * network or native handle access.
 */
export class LuauProcessVm {
  constructor({
    modId = null,
    memoryBytes = 8 * 1024 * 1024,
    executablePath = DEFAULT_NATIVE_HOST,
    hostRouter = null,
    name = null,
  } = {}) {
    this.modId = modId ?? shortId('mod');
    this.name = name ?? this.modId;
    this.memoryBytes = memoryBytes;
    this.executablePath = executablePath;
    this.hostRouter = hostRouter;
    this.child = null;
    this.rl = null;
    this.pending = null;
    this.nextId = 1;
    this.stderr = '';
    this.destroyed = false;
    this.started = false;
    this.exited = false;
    this.exitInfo = null;
    this.lastStats = { memory_peak: 0, memory_used: 0, safepoint_ticks: 0, logs: [] };
  }

  setHostRouter(fn) {
    this.hostRouter = typeof fn === 'function' ? fn : null;
  }

  _spawn() {
    if (this.child) return;
    if (!fs.existsSync(this.executablePath)) {
      throw new ViceKitError(ERROR_CODES.VM_NATIVE_MISSING, `native Luau host not found at ${this.executablePath}; run 'npm run build:native'`, {
        executable: this.executablePath,
        build_command: 'npm run build:native',
      });
    }
    this.child = spawn(this.executablePath, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.exitInfo = null;
    this.exited = false;
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8192);
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._onLine(line));
    this.child.on('error', (err) => this._failAll(new ViceKitError(ERROR_CODES.VM_PROTOCOL, `native Luau host error: ${err.message}`)));
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      this._failAll(
        new ViceKitError(ERROR_CODES.VM_PROTOCOL, `native Luau host exited unexpectedly (code=${code}, signal=${signal})`, {
          code,
          signal,
          stderr: this.stderr,
        }),
      );
    });
    this.child.stdin.on('error', () => {
      // handled via exit
    });
  }

  _writeLine(obj) {
    if (!this.child || this.exited || !this.child.stdin.writable) {
      throw new ViceKitError(ERROR_CODES.VM_PROTOCOL, 'native Luau host stdin is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _onLine(line) {
    if (!line || !line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === 'host_call') {
      this._handleHostCall(msg);
      return;
    }
    if (msg.type === 'done') {
      const p = this.pending;
      if (!p || p.id !== msg.id) return;
      this.pending = null;
      clearTimeout(p.timer);
      if (msg.stats) {
        this.lastStats.memory_used = msg.stats.memory_used ?? this.lastStats.memory_used;
        this.lastStats.memory_peak = Math.max(this.lastStats.memory_peak, msg.stats.memory_peak ?? 0);
        this.lastStats.safepoint_ticks = msg.stats.safepoint_ticks ?? 0;
      }
      if (Array.isArray(msg.logs)) this.lastStats.logs = msg.logs;
      p.resolve(normalizeResult(msg));
      return;
    }
    if (msg.type === 'log') {
      this.stderr = (this.stderr + `${msg.message ?? ''}\n`).slice(-8192);
    }
  }

  _handleHostCall(msg) {
    const respond = (envelope) => {
      try {
        this._writeLine({
          type: 'host_result',
          seq: msg.seq,
          ok: envelope?.ok === true,
          value: envelope?.ok === true ? envelope.value ?? null : undefined,
          error: envelope?.ok === true ? undefined : envelope?.error ?? { code: ERROR_CODES.VM_PROTOCOL, message: 'host router returned no envelope' },
        });
      } catch {
        // child died; pending request will reject via exit handler
      }
    };
    if (typeof this.hostRouter !== 'function') {
      respond({ ok: false, error: { code: ERROR_CODES.NOT_ATTACHED, message: 'VM has no host router attached', details: {} } });
      return;
    }
    Promise.resolve()
      .then(() => this.hostRouter(msg.method, Array.isArray(msg.args) ? msg.args : [msg.args]))
      .then((envelope) => respond(envelope))
      .catch((err) =>
        respond({
          ok: false,
          error: {
            code: err?.code?.startsWith?.('VK_E_') ? err.code : ERROR_CODES.VM_PROTOCOL,
            message: err?.message ?? String(err),
            details: err?.details ?? {},
          },
        }),
      );
  }

  _failAll(err) {
    const p = this.pending;
    if (p) {
      this.pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  async _request(payload, { timeoutMs = 10000 } = {}) {
    if (this.destroyed) throw new ViceKitError(ERROR_CODES.VM_STATE, 'VM has been destroyed');
    if (this.pending) throw new ViceKitError(ERROR_CODES.VM_STATE, 'another request is already in flight');
    this._spawn();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending && this.pending.id === id) {
          this.pending = null;
          // A killed host is unusable; mark the VM destroyed so later calls fail cleanly
          // with VK_E_VM_STATE instead of a confusing "stdin not writable" protocol error.
          this.destroyed = true;
          try {
            this.child?.kill();
          } catch {
            // ignore
          }
          reject(new ViceKitError(ERROR_CODES.VM_TIMEOUT, `Luau VM '${this.modId}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending = { id, resolve, reject, timer };
      try {
        this._writeLine({ id, ...payload });
      } catch (err) {
        this.pending = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async init({ timeoutMs = 5000 } = {}) {
    const res = await this._request({ op: 'init', memory_bytes: this.memoryBytes, name: this.name }, { timeoutMs });
    if (!res.ok) throw new ViceKitError(res.error?.code ?? ERROR_CODES.VM_STATE, res.error?.message ?? 'Luau init failed', res.error?.details ?? {});
    this.started = true;
    this.initResult = res.value;
    return res;
  }

  async load(source, chunk = `${this.name}.vck`, { budget = 200000, timeoutMs = 8000 } = {}) {
    if (typeof source !== 'string') throw new ViceKitError(ERROR_CODES.ARG, 'Luau source must be a string');
    if (!this.started) await this.init();
    return this._request({ op: 'load', source, chunk, budget }, { timeoutMs });
  }

  async call(exportName, args = [], { budget = 100000, timeoutMs = 8000 } = {}) {
    if (!this.started) throw new ViceKitError(ERROR_CODES.VM_STATE, 'VM not initialised');
    if (!Array.isArray(args)) args = [args];
    return this._request({ op: 'call', export: exportName, args, budget }, { timeoutMs });
  }

  async destroy() {
    if (this.destroyed) return { destroyed: true };
    this.destroyed = true;
    const child = this.child;
    if (!child || this.exited) {
      this.child = null;
      this.rl?.close();
      return { destroyed: true, already_exited: true };
    }
    try {
      await Promise.race([
        new Promise((resolve) => {
          const id = this.nextId++;
          const onExit = () => resolve();
          child.once('exit', onExit);
          try {
            this._writeLine({ id, op: 'shutdown' });
          } catch {
            resolve();
          }
          setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
            resolve();
          }, 500);
        }),
      ]);
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.rl?.close();
    this.child = null;
    return { destroyed: true };
  }
}
