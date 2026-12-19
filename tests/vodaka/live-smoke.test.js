import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { ERROR_CODES } from '../../core/errors.js';
import { runLauncherSmoke, smokeSummaryText } from '../../core/launcher-adapter/smoke.js';
import { LiveBridge } from '../../core/launcher-adapter/live-bridge.js';

/**
 * Clearly-fake local TCP bridge fixture for unit tests. It is a plain
 * net.createServer on 127.0.0.1:0, not a game and not a real bridge.
 */
async function startFakeBridge(t, { tokenExpected = null, handlers = {} } = {}) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        received.push(req);
        const handler = handlers[req.op];
        if (typeof handler === 'function') {
          const res = handler(req);
          if (res === undefined) continue; // simulate no response (for timeout test)
          socket.write(`${JSON.stringify({ id: req.id, ...res })}\n`);
        } else {
          socket.write(
            `${JSON.stringify({ id: req.id, ok: false, error: { code: ERROR_CODES.UNSUPPORTED, message: `unknown op ${req.op}`, details: {} } })}\n`,
          );
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { endpoint: `tcp://127.0.0.1:${port}`, port, received, tokenExpected };
}

test('runLauncherSmoke("vodaka") on this machine never fails because the game is missing', async () => {
  const report = await runLauncherSmoke('vodaka', { includeSystem: true });
  console.log(smokeSummaryText(report));
  assert.equal(report.launcher, 'Vodaka');
  assert.ok(Array.isArray(report.steps));
  assert.equal(report.wroteToInstall, false);
  const discoverStep = report.steps.find((s) => s.name === 'adapter.discover');
  const guardStep = report.steps.find((s) => s.name === 'guard.install_dir_readonly');
  const liveStep = report.steps.find((s) => s.name === 'live.attach');
  assert.ok(discoverStep);
  assert.ok(guardStep);
  assert.ok(liveStep);
  assert.equal(discoverStep.status, 'PASS');
  assert.equal(guardStep.status, 'PASS');
  assert.ok(['PASS', 'PARTIAL', 'SKIPPED'].includes(report.overall), `unexpected overall: ${report.overall}`);
  assert.ok(report.discovered && typeof report.discovered.attachable === 'boolean');

  if (!report.discovered.attachable) {
    assert.ok(['SKIPPED', 'BLOCKED'].includes(liveStep.status));
    assert.ok(liveStep.detail.length > 0);
    // Missing game/launcher must never be reported as PASS or full PASS.
    assert.notEqual(liveStep.status, 'PASS');
  } else {
    // Attachable implies an authorized endpoint exists; smoke attempted attach.
    assert.ok(['PASS', 'FAIL', 'BLOCKED'].includes(liveStep.status));
  }
});

test('LiveBridge local fake TCP fixture: handshake with token, read, server error', async (t) => {
  const token = 'fixture-token-not-real-0123456789';
  const fixture = await startFakeBridge(t, {
    tokenExpected: token,
    handlers: {
      attach_session: (req) => {
        if (req.params.token !== token) {
          return { ok: false, error: { code: ERROR_CODES.PERMISSION, message: 'bad token', details: {} } };
        }
        return {
          ok: true,
          value: { attached: true, session_id: req.params.session_id, ai_id: req.params.ai_id, role: req.params.role },
        };
      },
      read_state: (req) => ({ ok: true, value: { kit: req.params.kit ?? null, state: 'fake-fixture-state' } }),
      execute_read: (req) => ({
        ok: false,
        error: { code: ERROR_CODES.PERMISSION, message: 'read denied by fake fixture', details: { method: req.params.method } },
      }),
      execute_write: (req) => ({ ok: true, value: { written: true, method: req.params.method } }),
    },
  });

  const instance = {
    launcher: 'Vodaka',
    attachable: true,
    attachReason: 'authorized bridge endpoint configured and game process detected; attach via LiveBridge without injection',
  };
  const env = { VICEKIT_BRIDGE_ENDPOINT: fixture.endpoint, VICEKIT_BRIDGE_TOKEN: token };
  const bridge = LiveBridge.fromEnvironment(instance, { env, timeoutMs: 2000 });
  try {
    const attached = await bridge.attach({
      session_id: 'sess_fixture',
      ai_id: 'fixture-ai',
      role: 'builder',
      permissions: ['phone.read'],
      task_id: 'task_fixture',
    });
    assert.equal(attached.attached, true);
    assert.equal(attached.session_id, 'sess_fixture');
    assert.equal(bridge.attached, true);

    const state = await bridge.readState('phone');
    assert.deepEqual(state, { kit: 'phone', state: 'fake-fixture-state' });

    const writeRes = await bridge.executeWrite({ method: 'phone.powerOn', args: {} });
    assert.deepEqual(writeRes, { written: true, method: 'phone.powerOn' });

    let caught = null;
    try {
      await bridge.executeRead({ method: 'phone.getState' });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected executeRead to reject');
    assert.equal(caught.code, ERROR_CODES.PERMISSION);
    assert.equal(caught.message, 'read denied by fake fixture');
    assert.deepEqual(caught.details, { method: 'phone.getState' });
    assert.ok(!JSON.stringify(caught).includes(token), 'token must not leak into errors');

    // Requests are serialized and only the attach handshake carries the token.
    assert.equal(fixture.received.length, 4);
    assert.deepEqual(
      fixture.received.map((r) => r.op),
      ['attach_session', 'read_state', 'execute_write', 'execute_read'],
    );
    for (const req of fixture.received) {
      assert.ok(typeof req.id === 'string' && req.id.length > 0);
      assert.ok(req.params && typeof req.params === 'object');
    }
    const attachReq = fixture.received[0];
    assert.equal(attachReq.params.token, token);
    assert.equal(attachReq.params.session_id, 'sess_fixture');
    assert.equal(attachReq.params.ai_id, 'fixture-ai');
    assert.equal(attachReq.params.role, 'builder');
    assert.deepEqual(attachReq.params.permissions, ['phone.read']);
    assert.equal(attachReq.params.task_id, 'task_fixture');
    for (const req of fixture.received.slice(1)) {
      assert.equal(req.params.token, undefined);
    }
    assert.ok(!JSON.stringify(bridge).includes(token), 'toJSON must not expose token');
  } finally {
    bridge.close();
  }
});

test('LiveBridge.fromEnvironment rejects non-attachable instances, missing endpoints and non-TCP schemes', () => {
  assert.throws(
    () =>
      LiveBridge.fromEnvironment(
        { attachable: false, attachReason: 'no authorized bridge endpoint; ViceKit does not inject native mods or modify install directories' },
        { env: { VICEKIT_BRIDGE_ENDPOINT: 'tcp://127.0.0.1:45999' } },
      ),
    (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE && /no authorized bridge endpoint/.test(err.message),
  );
  assert.throws(
    () => LiveBridge.fromEnvironment({ attachable: true }, { env: {} }),
    (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE,
  );
  assert.throws(
    () => LiveBridge.fromEnvironment({ attachable: true }, { env: { VICEKIT_BRIDGE_ENDPOINT: 'pipe://vicekit-bridge' } }),
    (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE && /unsupported bridge endpoint scheme/i.test(err.message) && /pipe:/.test(err.message),
  );
  assert.throws(
    () => new LiveBridge({ endpoint: 'http://127.0.0.1:8080' }),
    (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE && /unsupported bridge endpoint scheme/i.test(err.message),
  );
  assert.throws(
    () => new LiveBridge({ endpoint: 'tcp://127.0.0.1:0' }),
    (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE,
  );
});

test('LiveBridge maps request timeout to TIMEOUT and refused connection to BRIDGE_UNAVAILABLE', async (t) => {
  const slow = await startFakeBridge(t, {
    handlers: {
      attach_session: () => ({ ok: true, value: { attached: true } }),
      read_state: () => undefined, // never respond
    },
  });
  const slowBridge = new LiveBridge({ endpoint: slow.endpoint, timeoutMs: 120 });
  try {
    await slowBridge.attach({ session_id: 'sess_slow' });
    await assert.rejects(
      slowBridge.readState('phone'),
      (err) => err.code === ERROR_CODES.TIMEOUT && /timed out/.test(err.message),
    );
  } finally {
    slowBridge.close();
  }

  // Pick a free port and close it immediately so the connect is refused.
  const tempServer = net.createServer();
  await new Promise((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
  const deadPort = tempServer.address().port;
  await new Promise((resolve) => tempServer.close(() => resolve()));
  const refusedBridge = new LiveBridge({ endpoint: `tcp://127.0.0.1:${deadPort}`, timeoutMs: 1000 });
  try {
    await assert.rejects(
      refusedBridge.readState('phone'),
      (err) => err.code === ERROR_CODES.BRIDGE_UNAVAILABLE && /bridge connection error/.test(err.message),
    );
  } finally {
    refusedBridge.close();
  }
});
