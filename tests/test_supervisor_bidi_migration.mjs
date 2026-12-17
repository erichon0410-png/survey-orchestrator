import "./lib/isolated_data.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import * as supervisor from '../scripts/fleet_supervisor.mjs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

test('supervisor defaults to 3013 and requires explicit opt-in for 3014', () => {
  assert.equal(typeof supervisor.selectSupervisorPorts, 'function');
  assert.deepEqual(supervisor.selectSupervisorPorts([], {}), [3013]);
  assert.deepEqual(supervisor.selectSupervisorPorts(['--parallel'], {}), [3013, 3014]);
  assert.deepEqual(supervisor.selectSupervisorPorts(['--single', '3014'], {}), [3014]);
  assert.deepEqual(supervisor.selectSupervisorPorts(['--parallel', '--single', '3014'], {}), [3014]);
  assert.deepEqual(supervisor.selectSupervisorPorts([], { FLEET_PARALLEL: '1' }), [3013, 3014]);
  assert.throws(() => supervisor.selectSupervisorPorts(['--single', '3015'], {}), /inactive|unsupported/);
});

test('supervisor health uses geckodriver HTTP even before a WebSocket session exists', async () => {
  assert.equal(typeof supervisor.checkBidiReadiness, 'function');
  const calls = [];
  const result = await supervisor.checkBidiReadiness(3013, { fetchFn: async (url, options) => {
    calls.push([url, options.method]);
    return { ok: true, json: async () => ({ value: { ready: true, message: 'ready' } }) };
  } });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['http://127.0.0.1:3013/wd/status', 'GET']]);
  const busy = await supervisor.checkBidiReadiness(3013, { sessionFile: null, clientFactory: () => { throw new Error('No undiscovered socket allowed'); }, fetchFn: async () => ({ ok: true, json: async () => ({ value: { ready: false } }) }) });
  assert.equal(busy.ok, false, 'HTTP busy is not proof of a working BiDi session');
  const failed = await supervisor.checkBidiReadiness(3013, { fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /offline/);
});

for (const behavior of ['success', 'error', 'silent', 'close']) {
  test(`supervisor verifies the active BiDi WebSocket (${behavior}) without creating or deleting sessions`, async t => {
    const server = createServer();
    const sockets = new WebSocketServer({ server });
    const commands = [];
    const requests = [];
    sockets.on('connection', (ws, req) => {
      assert.equal(req.url, '/cdp/session/health');
      ws.on('message', data => {
        const command = JSON.parse(data);
        commands.push(command);
        if (behavior === 'success') ws.send(JSON.stringify({ type: 'success', id: command.id, result: { contexts: [] } }));
        if (behavior === 'error') ws.send(JSON.stringify({ type: 'error', id: command.id, error: 'invalid session id' }));
        if (behavior === 'close') ws.close();
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      for (const ws of sockets.clients) ws.terminate();
      await new Promise(resolve => sockets.close(resolve));
      await new Promise(resolve => server.close(resolve));
    });
    const result = await supervisor.checkBidiReadiness(server.address().port, {
      timeoutMs: 100, sessionFile: null,
      fetchFn: async (url, options) => {
        requests.push([url, options.method]);
        return { ok: true, json: async () => ({ value: url.endsWith('/status')
          ? { ready: false }
          : [{ sessionId: 'health', capabilities: { webSocketUrl: 'ws://localhost:9222/session/health' } }] }) };
      },
    });
    assert.equal(result.ok, behavior === 'success', result.error || behavior);
    assert.deepEqual(commands.map(c => c.method), ['browsingContext.getTree']);
    assert.ok(requests.every(([, method]) => method === 'GET'), 'health cannot launch/end a browser');
    if (behavior === 'silent') assert.match(result.error, /timeout/);
    if (behavior === 'error') assert.match(result.error, /invalid session/);
  });
}

test('supervisor bounds the WebSocket handshake and never releases the active session', async t => {
  const server = createServer();
  const sockets = new Set();
  server.on('upgrade', (_req, socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  const start = Date.now();
  const result = await supervisor.checkBidiReadiness(server.address().port, {
    timeoutMs: 50, wsUrl: 'ws://localhost:9222/session/active', sessionFile: null,
    fetchFn: async (_url, options) => {
      assert.equal(options.method, 'GET');
      return { ok: true, json: async () => ({ value: { ready: false } }) };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out|timeout/);
  assert.ok(Date.now() - start < 1000, 'respect caller handshake timeout');
});

test('supervisor restarts only the selected Camoufox compose service, never a Chromium process', async () => {
  assert.equal(typeof supervisor.restartCamoufoxContainer, 'function');
  const calls = [];
  const result = await supervisor.restartCamoufoxContainer('SurveyCompleter-gmail-03', {
    execFileSync: (command, args) => calls.push([command, args]),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [['docker', ['compose', 'restart', 'browser-03']]]);
  const refused = await supervisor.restartCamoufoxContainer('SurveyCompleter-gmail-05', {
    execFileSync: () => { throw new Error('Must not restart inactive containers'); },
  });
  assert.equal(refused.ok, false);
});
