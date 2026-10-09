import test from 'node:test';
import assert from 'node:assert/strict';
import * as supervisor from '../scripts/fleet_supervisor.mjs';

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
  const busy = await supervisor.checkBidiReadiness(3013, { fetchFn: async () => ({ ok: true, json: async () => ({ value: { ready: false } }) }) });
  assert.equal(busy.ok, true, 'active session does not trigger a repair loop');
  const failed = await supervisor.checkBidiReadiness(3013, { fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /offline/);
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
