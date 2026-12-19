import { ViceKitError, ERROR_CODES, assert, toErrorPayload } from '../errors.js';
import { deepClone, hasPermission, shortId } from '../util.js';

/**
 * CommandBus is the only path through which scripts and AI workers reach game
 * state. Writes are serialised through a single promise chain; every command
 * is permission-checked, version-checked (when a read_version is supplied),
 * idempotent by idempotency_key, audited and emitted on the event stream.
 */
export class CommandBus {
  constructor({ kernel, eventBus, audit, clock = () => new Date() } = {}) {
    if (!kernel) throw new ViceKitError(ERROR_CODES.ARG, 'CommandBus requires kernel');
    this.kernel = kernel;
    this.eventBus = eventBus;
    this.audit = audit;
    this.clock = clock;
    this.idempotency = new Map();
    this.maxIdempotency = 5000;
    this.writeChain = Promise.resolve();
    this.writeWindowValidator = null;
    this.stats = { reads: 0, writes: 0, denied: 0, errors: 0, replay: 0 };
  }

  /**
   * Install the orchestrator-backed validator. Signature:
   *   validator({ windowId, taskId, aiId, kit, method }) -> { ok: boolean, reason?: string }
   * When no validator is installed, write commands must carry no window and are
   * rejected with VK_E_WRITE_WINDOW (fail closed in production runtime).
   */
  setWriteWindowValidator(fn) {
    this.writeWindowValidator = typeof fn === 'function' ? fn : null;
  }

  normalizeEnvelope(envelope, def) {
    assert(envelope && typeof envelope === 'object', ERROR_CODES.ARG, 'command envelope must be an object');
    const method = envelope.method ?? def.method;
    assert(typeof method === 'string', ERROR_CODES.ARG, 'command envelope requires method');
    if (envelope.kit !== undefined && envelope.kit !== null && envelope.kit !== def.kit) {
      throw new ViceKitError(ERROR_CODES.ARG, `envelope.kit '${envelope.kit}' does not match the handler kit '${def.kit}' for ${def.method}`, {
        envelope_kit: envelope.kit,
        handler_kit: def.kit,
        method: def.method,
      });
    }
    // The handler registration is authoritative for resource/audit/window checks.
    const kit = def.kit;
    const commandId = envelope.command_id ?? shortId('cmd');
    const env = {
      session_id: envelope.session_id ?? null,
      task_id: envelope.task_id ?? null,
      ai_id: envelope.ai_id ?? envelope.who ?? 'anonymous',
      role: envelope.role ?? 'script',
      command_id: commandId,
      idempotency_key: envelope.idempotency_key ?? commandId,
      method,
      kit,
      args: envelope.args ?? {},
      resource_set: Array.isArray(envelope.resource_set) && envelope.resource_set.length > 0 ? envelope.resource_set : [kit],
      read_version: envelope.read_version ?? null,
      write_intent: envelope.write_intent ?? def.kind === 'write',
      patch_type: envelope.patch_type ?? null,
      timeout_ms: envelope.timeout_ms ?? def.timeout_ms ?? 2000,
      priority: envelope.priority ?? 5,
      permissions: Array.isArray(envelope.permissions) ? envelope.permissions : [],
      trace_id: envelope.trace_id ?? shortId('trc'),
      disk_budget: envelope.disk_budget ?? null,
      write_window: envelope.write_window ?? null,
    };
    if (!env.resource_set.includes(kit)) env.resource_set = [kit, ...env.resource_set];
    return env;
  }

  _audit(env, def, result, extra = {}) {
    if (!this.audit) return;
    try {
      this.audit.append({
        who: env.ai_id,
        role: env.role,
        ai_id: env.ai_id,
        session_id: env.session_id,
        task_id: env.task_id,
        resource: env.kit,
        action: `command:${env.method}`,
        permission: def.permission,
        result,
        rollback_point: env.write_window ? `write_window:${env.write_window}` : null,
        disk_bytes: 0,
        trace_id: env.trace_id,
        details: { command_id: env.command_id, idempotency_key: env.idempotency_key, kind: def.kind, ...extra },
      });
    } catch {
      // Audit failures never alter command semantics.
    }
  }

  _publish(topic, resource, version, payload, traceId) {
    if (this.eventBus) this.eventBus.publish(topic, { resource, version, payload, trace_id: traceId });
  }

  _pruneIdempotency() {
    while (this.idempotency.size > this.maxIdempotency) {
      const oldest = this.idempotency.keys().next().value;
      this.idempotency.delete(oldest);
    }
  }

  async dispatch(envelope = {}) {
    const method = envelope.method;
    const def = typeof method === 'string' ? this.kernel.getHandler(method) : null;
    if (!def) {
      this.stats.errors += 1;
      throw new ViceKitError(ERROR_CODES.NOT_FOUND, `API method not found: ${String(method)}`);
    }
    const env = this.normalizeEnvelope(envelope, def);

    // 1. Authorization (fail before idempotency lookup leaks cached state).
    if (!hasPermission(env.permissions, def.permission)) {
      this.stats.denied += 1;
      this._audit(env, def, 'denied', { reason: 'permission', required: def.permission });
      this._publish('command.denied', env.kit, this.kernel.getVersion(env.kit), { command_id: env.command_id, method: env.method, required: def.permission }, env.trace_id);
      throw new ViceKitError(ERROR_CODES.PERMISSION, `permission denied: ${env.method} requires '${def.permission}'`, {
        required: def.permission,
        granted: env.permissions,
        method: env.method,
      });
    }

    // 2. Idempotency: duplicate keys return the first result without re-executing.
    const idemKey = `${env.session_id ?? 'nosession'}:${env.task_id ?? 'notask'}:${env.ai_id}:${env.idempotency_key}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) {
      this.stats.replay += 1;
      this._audit(env, def, 'replayed', { original_command_id: existing.command_id });
      return this._withTimeout(existing.promise, env.timeout_ms, null);
    }

    const stateAtStart = this.kernel.getResource(env.kit).version;

    // 3. Read-version consistency check.
    const checkVersion = () => {
      if (env.read_version === null || env.read_version === undefined) return;
      const expected = typeof env.read_version === 'object' ? env.read_version[env.kit] : env.read_version;
      if (expected === undefined) return;
      const current = this.kernel.getVersion(env.kit);
      if (expected !== current) {
        this.stats.errors += 1;
        this._audit(env, def, 'error', { error: ERROR_CODES.READ_VERSION, expected, current });
        throw new ViceKitError(ERROR_CODES.READ_VERSION, `stale read_version for ${env.kit}: expected ${expected}, current ${current}`, {
          kit: env.kit,
          expected,
          current,
        });
      }
    };

    let task;
    if (def.kind === 'write') {
      task = { cancelled: false };
      const run = this.writeChain.then(async () => {
        if (task.cancelled) throw new ViceKitError(ERROR_CODES.TIMEOUT, 'write command timed out while queued');
        return this._execute(env, def, idemKey, task, checkVersion, stateAtStart);
      });
      this.writeChain = run.then(
        () => undefined,
        () => undefined,
      );
      // The idempotency entry holds the REAL execution promise, not the caller-facing timeout
      // race: a timed-out write that later commits stays deduplicated, so retries cannot
      // execute the same logical command twice.
      const entry = { command_id: env.command_id, promise: run };
      this.idempotency.set(idemKey, entry);
      this._pruneIdempotency();
      run.catch(() => {
        // Only a genuinely failed execution is retryable; a timeout while still running is not removed.
        const cur = this.idempotency.get(idemKey);
        if (cur === entry) this.idempotency.delete(idemKey);
      });
      return this._withTimeout(run, env.timeout_ms, () => {
        task.cancelled = true;
      });
    }

    const readRun = this._execute(env, def, idemKey, null, checkVersion, stateAtStart);
    const entry = { command_id: env.command_id, promise: readRun };
    this.idempotency.set(idemKey, entry);
    this._pruneIdempotency();
    readRun.catch(() => {
      const cur = this.idempotency.get(idemKey);
      if (cur === entry) this.idempotency.delete(idemKey);
    });
    // Reads are also bounded by the envelope timeout so a stalled handler cannot hang a worker.
    return this._withTimeout(readRun, env.timeout_ms, null);
  }

  /**
   * Run a trusted administrative mutation (e.g. snapshot restore) on the same
   * single-writer chain as commands so it cannot interleave with writes.
   */
  runExclusive(fn, { timeoutMs = 5000 } = {}) {
    if (typeof fn !== 'function') throw new ViceKitError(ERROR_CODES.ARG, 'runExclusive requires a function');
    const run = this.writeChain.then(() => fn());
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return this._withTimeout(run, timeoutMs, null);
  }

  _withTimeout(promise, timeoutMs, onTimeout) {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          onTimeout?.();
        } catch {
          // ignore
        }
        reject(new ViceKitError(ERROR_CODES.TIMEOUT, `command timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async _execute(env, def, idemKey, task, checkVersion, versionBefore) {
    try {
      checkVersion();

      if (def.kind === 'write') {
        if (!env.write_intent) {
          throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `write method ${env.method} requires write_intent=true`);
        }
        // Global write serialisation: only one write window may be active.
        if (typeof this.writeWindowValidator !== 'function') {
          throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `no write-window validator configured; refusing write ${env.method}`);
        }
        const verdict = await this.writeWindowValidator({
          windowId: env.write_window,
          taskId: env.task_id,
          aiId: env.ai_id,
          kit: env.kit,
          method: env.method,
          resourceSet: env.resource_set,
          permissions: env.permissions,
        });
        if (!verdict || verdict.ok !== true) {
          throw new ViceKitError(ERROR_CODES.WRITE_WINDOW, `write window rejected for ${env.method}: ${verdict?.reason ?? 'not authorized'}`, {
            method: env.method,
            reason: verdict?.reason ?? 'not authorized',
          });
        }
        this.stats.writes += 1;
      } else {
        this.stats.reads += 1;
      }

      const rawResult = await this.kernel.call(env.method, env.args, {
        session_id: env.session_id,
        task_id: env.task_id,
        ai_id: env.ai_id,
        role: env.role,
        trace_id: env.trace_id,
        command_id: env.command_id,
        write_window: env.write_window,
        patch_type: env.patch_type,
        read_version: env.read_version,
      });
      // Detach caller from live kernel state: returned values are deep clones.
      const result = deepClone(rawResult);

      const versionAfter = this.kernel.getVersion(env.kit);
      const output = {
        ok: true,
        command_id: env.command_id,
        method: env.method,
        kit: env.kit,
        kind: def.kind,
        value: result,
        resource_version: versionAfter,
        read_version: env.read_version,
        trace_id: env.trace_id,
      };
      this._audit(env, def, 'ok', { version_before: versionBefore, version_after: versionAfter });
      this._publish(
        def.kind === 'write' ? 'resource.updated' : 'command.completed',
        env.kit,
        versionAfter,
        { command_id: env.command_id, method: env.method, kind: def.kind, version_before: versionBefore, version_after: versionAfter },
        env.trace_id,
      );
      return output;
    } catch (err) {
      this.stats.errors += 1;
      const payload = toErrorPayload(err);
      this._audit(env, def, 'error', { error: payload.code, message: payload.message });
      this._publish(
        'command.failed',
        env.kit,
        this.kernel.getVersion(env.kit),
        { command_id: env.command_id, method: env.method, error: payload.code, message: payload.message },
        env.trace_id,
      );
      throw err;
    }
  }

  getStats() {
    return { ...this.stats, idempotencyEntries: this.idempotency.size, queuedWrites: 0 };
  }
}
