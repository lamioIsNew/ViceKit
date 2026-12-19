/**
 * LiveBridge — JSON-lines client for an authorized external bridge endpoint.
 *
 * This is a client only. It never injects into a process, never launches the
 * game or launcher, and never touches install directories. Requests are
 * serialized one at a time over a single TCP connection.
 *
 * Wire protocol:
 *   request:  {"id":"vk_1","op":"attach_session","params":{...}}\n
 *   response: {"id":"vk_1","ok":true,"value":...}\n
 *          or {"id":"vk_1","ok":false,"error":{"code":"VK_E_*","message":"...","details":{}}}\n
 *
 * Optional bearer token (VICEKIT_BRIDGE_TOKEN) is sent only inside the
 * attach_session handshake params and is never logged or included in errors.
 */
import net from 'node:net';
import { ViceKitError, ERROR_CODES } from '../errors.js';
import { shortId } from '../util.js';

const MAX_RESPONSE_BUFFER_BYTES = 4 * 1024 * 1024;

function parseEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge endpoint is not configured', {});
  }
  const raw = endpoint.trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'invalid bridge endpoint; expected tcp://host:port', {});
  }
  if (url.protocol !== 'tcp:') {
    throw new ViceKitError(
      ERROR_CODES.BRIDGE_UNAVAILABLE,
      `unsupported bridge endpoint scheme '${url.protocol}'; only tcp://host:port is supported (ViceKit does not inject or use other transports)`,
      { scheme: url.protocol.replace(/:$/, '') },
    );
  }
  let host = url.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) {
    throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'invalid bridge endpoint; missing host in tcp://host:port', {});
  }
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'invalid bridge endpoint; expected tcp://host:port with port 1..65535', {});
  }
  return { host, port };
}

export class LiveBridge {
  constructor({ endpoint, token = null, timeoutMs = 3000 } = {}) {
    const parsed = parseEndpoint(endpoint);
    this.endpoint = endpoint.trim();
    this.host = parsed.host;
    this.port = parsed.port;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 3000;
    this._token = typeof token === 'string' && token.length > 0 ? token : null;
    this._socket = null;
    this._connecting = null;
    this._connectingSocket = null;
    this._buffer = '';
    this._pending = null;
    this._nextId = 1;
    this._queue = Promise.resolve();
    this._closed = false;
    this._attached = false;
    this._sessionId = null;
  }

  get attached() {
    return this._attached;
  }

  static fromEnvironment(instance, { env = process.env, timeoutMs = 3000 } = {}) {
    if (!instance || instance.attachable !== true) {
      const reason = instance && typeof instance.attachReason === 'string' && instance.attachReason.length > 0
        ? instance.attachReason
        : 'no bridge endpoint';
      throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, reason, { attachable: false });
    }
    const safeEnv = env && typeof env === 'object' ? env : {};
    const endpoint = typeof safeEnv.VICEKIT_BRIDGE_ENDPOINT === 'string' ? safeEnv.VICEKIT_BRIDGE_ENDPOINT.trim() : '';
    if (!endpoint) {
      throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'no authorized bridge endpoint configured (VICEKIT_BRIDGE_ENDPOINT)', { attachable: true });
    }
    const token = typeof safeEnv.VICEKIT_BRIDGE_TOKEN === 'string' && safeEnv.VICEKIT_BRIDGE_TOKEN.length > 0 ? safeEnv.VICEKIT_BRIDGE_TOKEN : null;
    return new LiveBridge({ endpoint, token, timeoutMs });
  }

  _failPending(err) {
    const pending = this._pending;
    this._pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  _connect() {
    if (this._closed) {
      return Promise.reject(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge connection is closed', {}));
    }
    if (this._socket && !this._socket.destroyed) return Promise.resolve(this._socket);
    if (this._connecting) return this._connecting;

    const socket = net.createConnection({ host: this.host, port: this.port });
    this._connectingSocket = socket;
    this._connecting = new Promise((resolve, reject) => {
      let settled = false;
      const clearConnectingSocket = () => {
        if (this._connectingSocket === socket) this._connectingSocket = null;
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._connecting = null;
        clearConnectingSocket();
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        reject(new ViceKitError(ERROR_CODES.TIMEOUT, `bridge connection timed out after ${this.timeoutMs}ms`, { timeoutMs: this.timeoutMs }));
      }, this.timeoutMs);

      const onError = (err) => {
        const suffix = err && err.code ? ` (${err.code})` : '';
        const ve = new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, `bridge connection error${suffix}`, {});
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._connecting = null;
          clearConnectingSocket();
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          reject(ve);
          return;
        }
        if (this._socket === socket) {
          this._socket = null;
          this._buffer = '';
        }
        this._failPending(ve);
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      };

      socket.on('error', onError);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._connecting = null;
        clearConnectingSocket();
        if (this._closed) {
          // close() raced with a pending connect: never keep or hand out this socket.
          try {
            socket.destroy();
          } catch {
            // ignore
          }
          reject(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge closed during connect', {}));
          return;
        }
        this._socket = socket;
        this._buffer = '';
        if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
        resolve(socket);
      });
      socket.on('data', (chunk) => {
        if (this._socket !== socket) return;
        this._handleData(chunk);
      });
      socket.on('close', () => {
        if (this._connectingSocket === socket) this._connectingSocket = null;
        if (this._socket === socket) {
          this._socket = null;
          this._buffer = '';
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._connecting = null;
          reject(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge connection closed before connect', {}));
        } else if (this._pending) {
          this._failPending(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge connection closed before response', {}));
        }
      });
    });
    return this._connecting;
  }

  _handleData(chunk) {
    this._buffer += chunk.toString('utf8');
    if (this._buffer.length > MAX_RESPONSE_BUFFER_BYTES) {
      this._buffer = '';
      const socket = this._socket;
      this._socket = null;
      if (socket) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      this._failPending(new ViceKitError(ERROR_CODES.PROTOCOL, 'bridge response exceeded maximum buffer size', {}));
      return;
    }
    let newlineIndex;
    while ((newlineIndex = this._buffer.indexOf('\n')) !== -1) {
      const line = this._buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this._buffer = this._buffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        if (this._pending) {
          this._failPending(new ViceKitError(ERROR_CODES.PROTOCOL, 'bridge returned invalid JSON', {}));
        }
        continue;
      }
      const pending = this._pending;
      if (!pending) continue;
      if (!message || typeof message !== 'object' || message.id !== pending.id) continue;
      this._pending = null;
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.value);
      } else {
        const errObj = message.error && typeof message.error === 'object' ? message.error : {};
        pending.reject(
          new ViceKitError(
            typeof errObj.code === 'string' && errObj.code.length > 0 ? errObj.code : ERROR_CODES.PROTOCOL,
            typeof errObj.message === 'string' && errObj.message.length > 0 ? errObj.message : 'bridge request failed',
            errObj.details && typeof errObj.details === 'object' ? errObj.details : {},
          ),
        );
      }
    }
  }

  async _send(op, params) {
    if (this._closed) throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge is closed', {});
    await this._connect();
    const socket = this._socket;
    if (!socket || socket.destroyed) {
      throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge connection is not available', {});
    }
    return await new Promise((resolve, reject) => {
      const id = `vk_${this._nextId++}`;
      let line;
      try {
        line = `${JSON.stringify({ id, op, params: params && typeof params === 'object' ? params : {} })}\n`;
      } catch {
        reject(new ViceKitError(ERROR_CODES.ARG, `bridge request '${op}' is not serializable`, { op }));
        return;
      }
      const timer = setTimeout(() => {
        if (!this._pending || this._pending.id !== id) return;
        this._pending = null;
        const s = this._socket;
        this._socket = null;
        this._buffer = '';
        if (s) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        reject(new ViceKitError(ERROR_CODES.TIMEOUT, `bridge request '${op}' timed out after ${this.timeoutMs}ms`, { op, timeoutMs: this.timeoutMs }));
      }, this.timeoutMs);
      this._pending = { id, op, timer, resolve, reject };
      socket.write(line, (err) => {
        if (err && this._pending && this._pending.id === id) {
          this._pending = null;
          clearTimeout(timer);
          const suffix = err && err.code ? ` (${err.code})` : '';
          reject(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, `bridge write failed${suffix}`, { op }));
        }
      });
    });
  }

  _enqueue(op, params) {
    const run = this._queue.then(() => this._send(op, params));
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async attach({ session_id = null, ai_id = 'vicekit', role = 'observer', permissions = [], task_id = null, ...rest } = {}) {
    const params = {
      ...rest,
      session_id: session_id ?? shortId('sess'),
      ai_id,
      role,
      permissions: Array.isArray(permissions) ? permissions : [],
      task_id: task_id ?? null,
    };
    if (this._token) params.token = this._token;
    const value = await this._enqueue('attach_session', params);
    this._attached = true;
    this._sessionId = params.session_id;
    return value;
  }

  readState(kit) {
    const params = {};
    if (typeof kit === 'string' && kit.length > 0) params.kit = kit;
    else if (kit && typeof kit === 'object') Object.assign(params, kit);
    return this._enqueue('read_state', params);
  }

  executeRead(req = {}) {
    return this._enqueue('execute_read', req);
  }

  executeWrite(req = {}) {
    return this._enqueue('execute_write', req);
  }

  applyHotpatch(req = {}) {
    return this._enqueue('apply_hotpatch', req);
  }

  revertHotpatch(req = {}) {
    return this._enqueue('revert_hotpatch', req);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._attached = false;
    const socket = this._socket;
    const connectingSocket = this._connectingSocket;
    this._socket = null;
    this._connectingSocket = null;
    this._buffer = '';
    this._connecting = null;
    this._failPending(new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'bridge closed', {}));
    for (const s of [socket, connectingSocket]) {
      if (!s) continue;
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
  }

  toJSON() {
    return { endpoint: this.endpoint, timeoutMs: this.timeoutMs, attached: this._attached };
  }
}
