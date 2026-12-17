import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { vocaelaGround } from '../scripts/vision_grounder.mjs';

const viewport = { cssWidth: 800, cssHeight: 600 };
const instruction = 'Find the first unanswered form field; do NOT click Continue, Next, or Submit';
const field = (overrides = {}) => ({
  role: 'textbox', tag: 'input', type: 'text', label: 'Month', id: 'month',
  selector: '#month', x: 200, y: 300, w: 100, h: 30, isCenter: true, value: '',
  ...overrides,
});

async function server(t, handler) {
  const srv = http.createServer(handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { srv.closeAllConnections(); return new Promise(resolve => srv.close(resolve)); });
  return { host: '127.0.0.1', port: srv.address().port };
}

test('unavailable model degrades to the first empty harvested field, not Continue', async t => {
  const paths = [];
  const endpoint = await server(t, (req, res) => { paths.push(req.url); res.writeHead(503); res.end(); });
  const target = field();
  const harvested = { controls: [
    field({ role: 'button', tag: 'button', label: 'Continue', isSubmitOrNext: true }),
    field({ id: 'answered', value: '04', y: 200 }),
    target,
  ] };
  const result = await vocaelaGround({ approvedFixture:true, ...endpoint, screenshot: Buffer.from('png'), instruction, harvested, viewport });
  assert.ok(result, 'a model outage must not discard usable DOM controls');
  assert.equal(result.action, 'click');
  assert.deepEqual(result.coordinate, [0.25, 0.5]);
  assert.equal(result.source, 'dom');
  assert.equal(result.control.id, 'month');
  assert.deepEqual(paths, ['/health'], 'do not send the image to an unavailable model');
});

test('page grounding uses the real harvester and viewport even when screenshot capture fails', async () => {
  const { groundPage } = await import('../scripts/vision_grounder.mjs');
  const calls = [];
  const client = {
    evaluate: async (expression, context) => {
      assert.equal(context, 'known-page');
      calls.push(expression);
      return expression.includes('window.innerWidth') ? viewport : { controls: [field()] };
    },
    screenshot: async context => { assert.equal(context, 'known-page'); throw new Error('capture unavailable'); },
  };
  assert.equal(typeof groundPage, 'function', 'the loop needs a shared capture + DOM fallback path');
  const result = await groundPage(client, 'known-page', { instruction });
  assert.deepEqual(result.coordinate, [0.25, 0.5]);
  assert.equal(result.source, 'dom');
  assert.ok(calls.some(expression => expression.includes('getBoundingClientRect')));
});

test('negative model coordinates must not lose their sign and become a valid click', async t => {
  const endpoint = await server(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.url === '/health' ? '{}' : JSON.stringify({ choices: [{ message: { content: '(-0.2, 0.5)' } }] }));
  });
  const result = await vocaelaGround({ approvedFixture:true, ...endpoint, screenshot: Buffer.from('png'), instruction });
  assert.equal(result, null);
});

for (const [name, content, expected] of [
  ['tuple', '(0.3, 0.4)', [0.3, 0.4]],
  ['JSON', '{"action":"click","coordinate":[0.6,0.7]}', [0.6, 0.7]],
  ['text content blocks', [{ type: 'text', text: '(0.3, 0.4)' }], [0.3, 0.4]],
  ['invalid action', '{"action":"drag","coordinate":[0.6,0.7]}', null],
  ['pixel coordinates', '(300, 400)', null],
  ['malformed output', 'I cannot see a field', null],
  ['missing content', null, null],
]) {
  test(`model ${name} is validated before using DOM recovery`, async t => {
    const endpoint = await server(t, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.url === '/health' ? '{}' : JSON.stringify({ choices: [{ message: { content } }] }));
    });
    const result = await vocaelaGround({ approvedFixture:true, ...endpoint, screenshot: Buffer.from('png'), instruction,
      harvested: { controls: [field()] }, viewport });
    assert.deepEqual(result.coordinate, expected || [0.25, 0.5]);
    assert.equal(result.source, expected ? undefined : 'dom');
  });
}

test('a hanging inference is aborted within its budget and returns DOM coordinates', async t => {
  let inferenceRequested = false;
  const endpoint = await server(t, (req, res) => {
    if (req.url === '/health') { res.writeHead(200); res.end('{}'); }
    else { inferenceRequested = true; /* deliberately never respond */ }
  });
  const result = await vocaelaGround({ approvedFixture:true, ...endpoint, screenshot: Buffer.from('png'), instruction,
    harvested: { controls: [field()] }, viewport, timeoutMs: 100 });
  assert.equal(inferenceRequested, true);
  assert.equal(result.source, 'dom');
  assert.deepEqual(result.coordinate, [0.25, 0.5]);
});

test('DOM recovery skips answered groups, disabled/hidden/offscreen controls and navigation', async () => {
  const { groundFromDom } = await import('../scripts/vision_grounder.mjs');
  const radio = (overrides = {}) => field({ role: 'radio', type: 'radio', value: 'choice', ...overrides });
  const controls = [
    field({ role: 'button', label: 'See Results', isSubmitOrNext: true }),
    field({ disabled: true }), field({ type: 'hidden' }), field({ type: 'password' }),
    field({ y: 700 }), field({ x: -1 }), field({ w: 0 }), field({ x: NaN }),
    radio({ id: 'checked', name: 'answered', selector: '#checked', checked: true }),
    radio({ id: 'unchecked', name: 'answered', selector: '#unchecked' }),
    radio({ id: 'group-answered', name: 'group', selector: '#group-answered' }),
    radio({ id: 'target', name: 'unanswered', selector: '#target', x: 400, y: 450 }),
  ];
  const harvested = { controls, questionGroups: [{ hasChecked: true, options: [controls.at(-2)] }] };
  assert.equal(groundFromDom(harvested, viewport, instruction).control.id, 'target');
  assert.equal(groundFromDom(harvested, null, instruction), null);
  assert.equal(groundFromDom({ controls: controls.slice(0, -1), questionGroups: harvested.questionGroups }, viewport, instruction), null);
});

test('vocaelaGround defaults undefined instruction so JSON payload always contains valid text property', async t => {
  let receivedBody = null;
  const endpoint = await server(t, (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    } else {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        receivedBody = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '(0.5, 0.5)' } }] }));
      });
    }
  });
  const result = await vocaelaGround({ approvedFixture:true,
    ...endpoint,
    screenshot: Buffer.from('png'),
    instruction: undefined,
    harvested: { controls: [field()] },
    viewport
  });
  assert.ok(receivedBody);
  const userMsg = receivedBody.messages.find(m => m.role === 'user');
  assert.ok(userMsg);
  const textItem = userMsg.content.find(c => c.type === 'text');
  assert.ok(textItem, 'text item must be present in user message content');
  assert.equal(typeof textItem.text, 'string', 'text property must be a string, never undefined/missing');
  assert.ok(textItem.text.length > 0, 'text property must not be empty');
});
