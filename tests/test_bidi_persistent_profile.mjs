import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapBidiSession, connectBidi } from '../scripts/cdp_readonly.mjs';

for (const owner of ['bootstrap', 'connect']) {
  test(`${owner} creates sessions using the durable Camoufox cookie profile`, async () => {
    let capabilities;
    const fetchFn = async (url, init = {}) => {
      if (url.endsWith('/status')) return { ok: true, json: async () => ({ value: { ready: true } }) };
      assert.equal(init.method, 'POST');
      assert.ok(url.endsWith('/session'));
      capabilities = JSON.parse(init.body).capabilities.alwaysMatch;
      return { ok: true, json: async () => ({ value: {
        sessionId: 'profile-test', capabilities: { webSocketUrl: 'ws://localhost:9222/session/profile-test' },
      } }) };
    };
    const options = { fetchFn, sessionFile: null, persistent: true,
      clientFactory: () => ({ async connect() {}, async close() {} }), };
    if (owner === 'bootstrap') await bootstrapBidiSession(3014, options);
    else { const client = await connectBidi(3014, options); await client.close(); }
    assert.deepEqual(capabilities['moz:firefoxOptions']?.args,
      ['-profile', process.env.FIREFOX_PROFILE || '/config/.config/camoufox-profile']);
    assert.equal(capabilities.webSocketUrl, true);
  });
}
