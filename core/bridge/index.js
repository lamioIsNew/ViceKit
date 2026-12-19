import { ViceKitError, ERROR_CODES } from '../errors.js';
import { LiveBridge } from '../launcher-adapter/live-bridge.js';

/**
 * Bridge layer between the host runtime and a compatibility-layer instance.
 *
 * The reference implementation ships two transports:
 *  - InProcessBridge: the deterministic harness runtime used by tests/tools.
 *    It speaks the same JSON-line bridge protocol as LiveBridge, in memory.
 *  - LiveBridge (re-exported from launcher-adapter): TCP JSON-lines client to an
 *    authorized `VICEKIT_BRIDGE_ENDPOINT` exposed by a real Vodaka/Larp-City
 *    session. ViceKit never injects native code and never modifies install dirs.
 */

export class InProcessBridge {
  constructor({ instanceId = 'harness', handler = null } = {}) {
    this.instanceId = instanceId;
    this.handler = handler;
    this.attached = false;
    this.closed = false;
    this.seq = 0;
  }

  async attach({ session_id, ai_id, role, permissions = [], task_id = null } = {}) {
    if (this.closed) throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'in-process bridge is closed');
    if (typeof this.handler !== 'function') throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'in-process bridge has no handler');
    this.attached = true;
    this.session = { session_id, ai_id, role, permissions, task_id };
    return { ok: true, instance_id: this.instanceId, mode: 'in-process-harness', session: this.session, protocol: 'json-lines/1.0' };
  }

  async request(op, params = {}) {
    if (!this.attached) throw new ViceKitError(ERROR_CODES.NOT_ATTACHED, 'in-process bridge is not attached');
    this.seq += 1;
    return this.handler({ id: this.seq, op, params, session: this.session });
  }

  async readState(kit) {
    return this.request('read_state', { kit });
  }

  async executeRead(req) {
    return this.request('execute_read', req);
  }

  async executeWrite(req) {
    return this.request('execute_write', req);
  }

  async applyHotpatch(req) {
    return this.request('apply_hotpatch', req);
  }

  async revertHotpatch(req) {
    return this.request('revert_hotpatch', req);
  }

  async close() {
    this.closed = true;
    this.attached = false;
    return { closed: true };
  }
}

export { LiveBridge };

export function createBridgeForInstance(instance, options = {}) {
  if (instance?.mode === 'live') return LiveBridge.fromEnvironment(instance, options);
  throw new ViceKitError(ERROR_CODES.BRIDGE_UNAVAILABLE, 'live bridge requested for a harness instance; pass mode:"live" with VICEKIT_BRIDGE_ENDPOINT', {
    instance_id: instance?.instance_id ?? null,
  });
}
