import { sites,parseBalance } from "../scripts/sites.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../scripts/read_balance.mjs', import.meta.url), 'utf8');
const port = 39199; // Offline only; never discover or connect to fleet sessions.

function fixture(document, hostname = 'www.swagbucks.com') {
  const calls = [];
  const waits = [];
  const sandbox = { sites, parseBalance,
    process: { argv: [] },
    setTimeout: (fn, delay) => { waits.push(delay); fn(); },
    withBidiSession: async (actualPort, options, fn) => {
      assert.equal(actualPort, port);
      assert.equal(options.match, 'swagbucks');
      return fn({ evaluate: async (expression, context) => {
        assert.equal(context, 'dashboard');
        calls.push(expression);
        return vm.runInNewContext(expression, {
          document: typeof document === 'function' ? document() : document,
          location: { hostname, pathname: '/home' },
          NodeFilter: { SHOW_TEXT: 4 },
        });
      } }, 'dashboard');
    },
  };
  vm.runInNewContext(source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '')
    + '\nthis.readBalance = readSwagbucksBalance;', sandbox);
  return { read: () => sandbox.readBalance(port), calls, waits };
}

await test('balance returns null instead of passing a missing body to TreeWalker', async t => {
  for (const body of [null, undefined]) {
    await t.test(String(body), async () => {
      const { read, calls, waits } = fixture({
        body,
        readyState: 'complete',
        querySelector: () => null,
        createTreeWalker(root) {
          if (!root) throw new TypeError('Document.createTreeWalker: Argument 1 is not an object.');
          assert.fail('TreeWalker must not be created without a body');
        },
      });
      assert.equal(await read(), null);
      assert.equal(calls.length, 5, 'a missing DOM must not wait forever');
      assert.deepEqual(waits, [500, 500, 500, 500]);
    });
  }
});

await test('balance waits for the Swagbucks /home DOM to finish loading', async () => {
  let reads = 0;
  const { read, calls, waits } = fixture(() => {
    const loading = reads++ === 0;
    return {
      body: loading ? null : {},
      readyState: loading ? 'loading' : 'complete',
      querySelector: () => ({ innerText: loading ? '999 SB' : '1,234 SB' }),
    };
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await read())), {
    raw: 1234, text: '1,234 SB', selector: '.toggler_balanceNumber__2bB8k',
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [500]);
});

await test('balance ignores a non-Swagbucks page selected during a redirect', async () => {
  for (const hostname of ['survey.example.test', 'swagbucks.com.example.test']) {
    const { read } = fixture({
      body: {}, readyState: 'complete',
      querySelector: () => ({ innerText: '9,999 SB' }),
    }, hostname);
    assert.equal(await read(), null);
  }
});

await test('balance preserves selector parsing, including a genuine zero balance', async () => {
  for (const [text, raw] of [['1,234 SB', 1234], ['0 SB', 0]]) {
    const { read, calls, waits } = fixture({
      body: {}, readyState: 'complete',
      querySelector: selector => selector === '#sbBalance' ? { innerText: text } : null,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(await read())), { raw, text, selector: '#sbBalance' });
    assert.equal(calls.length, 1);
    assert.equal(waits.length, 0);
  }
});

await test('ignores unscoped reward text', async () => {
  const body = {};
  const { read } = fixture({
    body, readyState: 'complete', querySelector: () => null,
    createTreeWalker(root, filter) {
      assert.equal(root, body);
      assert.equal(filter, 4);
      const nodes = [{ nodeValue: 'not a balance' }, { nodeValue: '1,234 SB' }];
      return { nextNode: () => nodes.shift() };
    },
  });
  assert.equal(await read(),null);
});

await test('balance returns null when a ready page has no balance', async () => {
  const { read } = fixture({
    body: {}, readyState: 'complete', querySelector: () => null,
    createTreeWalker: () => ({ nextNode: () => null }),
  });
  assert.equal(await read(), null);
});

await test('balance preserves unrelated evaluation errors for the caller', async () => {
  const { read } = fixture({
    readyState: 'complete', querySelector() { throw new Error('offline evaluation failure'); },
  });
  await assert.rejects(read(), /offline evaluation failure/);
});

test('strict site balance units and misleading labels',()=>{
  assert.deepEqual(parseBalance(3013,'$1,200.04'),{cents:120004});
  assert.deepEqual(parseBalance(3014,'3 SB'),{raw:3});
  assert.deepEqual(parseBalance(3013,'0 points'),{raw:0});
  for(const value of ['bonus 50 SB','5.0 SB','100 pts',null,'12,3 SB']) assert.equal(parseBalance(3014,value),null);
});
