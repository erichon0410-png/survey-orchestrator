import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { BidiClient } from '../scripts/bidi_control.mjs';
import { selectSurveyTarget, isPortalDomain } from '../scripts/system1_runner.mjs';
import { harvestControls } from '../scripts/harvest_controls.mjs';
import { stealthClick } from '../scripts/stealth_mouse.mjs';
import { groundPage } from '../scripts/vision_grounder.mjs';
import { PortalManager } from '../scripts/portal_manager.mjs';
import { SurveyOrchestratorFSM, STATES, EVENTS } from '../scripts/orchestrator_fsm.mjs';
import { classifyPageState } from '../scripts/page_state_classifier.mjs';
import http from 'node:http';

const source = fs.readFileSync(new URL('../scripts/autonomous_survey_loop.mjs', import.meta.url), 'utf8');
const port = 39199; // In-memory peer only; never connect to live canaries.
const dashboard = { context: 'dashboard', url: 'https://www.swagbucks.com/surveys', children: [] };
const survey = { context: 'survey', url: 'https://example.test/survey', children: [] };
const plain = value => JSON.parse(JSON.stringify(value));

function remote(value) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', value: value.map(remote) };
  if (typeof value === 'object') return { type: 'object', value: Object.entries(value).map(([key, item]) => [key, remote(item)]) };
  return { type: typeof value, value };
}

class Peer extends EventEmitter {
  commands = [];
  contexts = [dashboard, survey];
  defaultEvaluateValue = (expression) => {
    const activeUrl = this.contexts[0]?.url || 'https://www.swagbucks.com/surveys';
    if (expression === 'window.location.href' || expression === 'location.href') {
      return activeUrl;
    }
    if (typeof expression === 'string' && (expression.includes('location.href') || expression.includes('readyState'))) {
      return { url: activeUrl, title: 'Page', bodyText: 'Your surveys and questions', readyState: 'complete' };
    }
    return null;
  };
  evaluateValue = (expression) => this.defaultEvaluateValue(expression);
  send(data, callback) {
    const command = JSON.parse(data);
    assert.ok(['browsingContext.getTree', 'browsingContext.close', 'browsingContext.navigate',
      'browsingContext.captureScreenshot', 'browsingContext.activate', 'script.evaluate', 'input.performActions'].includes(command.method),
    `Not a native BiDi command: ${command.method}`);
    this.commands.push(command);
    let result = {};
    if (command.method === 'browsingContext.getTree') result = { contexts: this.contexts };
    if (command.method === 'script.evaluate') {
      let val = this.evaluateValue(command.params.expression);
      if (typeof command.params.expression === 'string' && command.params.expression.includes('bodyText') && !command.params.expression.includes('visibleControls')) {
        val = this.defaultEvaluateValue(command.params.expression);
      } else if (val == null) {
        val = this.defaultEvaluateValue(command.params.expression);
      }
      result = { type: 'success', realm: 'test', result: remote(val) };
    }
    if (command.method === 'browsingContext.captureScreenshot') result = { data: Buffer.from('offline screenshot').toString('base64') };
    if (command.method === 'browsingContext.close') this.contexts = this.contexts.filter(c => c.context !== command.params.context);
    if (command.method === 'browsingContext.navigate') this.contexts = [dashboard];
    this.onCommand?.(command);
    callback?.();
    queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'success', id: command.id, result })));
  }
  close() { this.emit('close', 1000, 'test'); }
}

async function fixture(t, overrides = {}) {
  const peer = new Peer();
  const bidi = new BidiClient({ _transport: peer });
  await bidi.connect();
  t.after(() => bidi.close());
  const writes = [];
  const statuses = [];
  let heartbeat;
  const sandbox = {
    Buffer, path, Date, AbortSignal, URL,
    console: { log() {}, error() {} },
    process: { env: { NODE_ENV: 'test' }, cwd: () => '/offline', argv: [], on() {} },
    fs: { existsSync: () => false, mkdirSync() {}, writeFileSync: (...args) => writes.push(args) },
    fetch: () => { throw new Error('Offline test forbids HTTP discovery'); },
    setTimeout: callback => { callback(); return 0; },
    selectSurveyTarget,
    // Persistent production sessions no longer accept an injected bidi option.
    // Bind the fixture directly to the in-memory peer; never discover a live session.
    withBidiSession: async (actualPort, options, fn) => {
      assert.equal(actualPort, port);
      assert.deepEqual(plain(options), {}, 'loop delegates active-context selection to the BiDi helper');
      const flatten = (contexts, parent = null) => contexts.flatMap(target => [
        { ...target, id: target.context, type: parent == null ? 'page' : 'iframe', parent },
        ...flatten(target.children || [], target.context),
      ]);
      const target = selectSurveyTarget(flatten(await bidi.targets()));
      if (!target) throw new Error('No offline active page');
      return fn(bidi, target.context, { target, isIframe: target.type === 'iframe' });
    },
    createLayaStatus: () => Object.assign(update => statuses.push(plain(update || {})), { flush: async () => {} }),
    setInterval: callback => { heartbeat = callback; return { unref() {} }; },
    clearInterval: () => { heartbeat = null; },
    tryExecuteFastPath: async () => ({ handled: false }),
    PortalManager,
    SurveyOrchestratorFSM,
    STATES,
    EVENTS,
    classifyPageState,
    isPortalDomain,
    detectAndDismissStallModals: async () => {},
    harvestMultiContext: async () => ({
      controls: [{ role: 'radio', label: 'Select option', name: 'q1' }],
      questionGroups: [{ isVisible: true, semanticType: 'single_choice', options: [{ role: 'radio' }, { role: 'radio' }] }],
      diagnostics: { nativeFieldCount: 2, readyState: 'complete' }
    }),
    enumerateContexts: async () => [{ context: 'survey' }],
    waitForSettlement: async () => ({ settled: true, waitedMs: 0 }),
    harvestControls: (client, opts) => harvestControls(client, { ...opts, sleepFn: async () => {} }),
    stealthClick: (client, control, options) => stealthClick(client, control, {
      ...options, stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0,
    }),
    shouldUseVision: () => false,
    captureAndGround: () => { throw new Error('Legacy screenshot path is forbidden'); },
    groundPage: async (client, context) => {
      const screenshot = Buffer.from(await client.screenshot(context), 'base64');
      assert.equal(screenshot.toString(), 'offline screenshot');
      return { action: 'click', coordinate: [0.25, 0.5] };
    },
    reasonPageAction: async () => null,
    executePlan: async () => ({ success: false }),
    guardNextClick: async () => ({ allow: true }),
    readSwagbucksBalance: async () => ({ raw: 5000 }),
    autoLaunchDashboardSurvey: () => { throw new Error('Unexpected dashboard launch'); },
    isDashboardPage: () => true,
    ensureLoggedIn: async () => ({ loggedIn: true }),
    ...overrides,
  };
  // Evaluate the actual loop with its imports injected; no browser/network side effects.
  const script = source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  vm.runInNewContext(`${script}\nthis.loop = { isSurveyOpen, getPageSignature, handleInterstitialIfAny, runAutonomousLoop };`, sandbox);
  return { peer, bidi, loop: sandbox.loop, writes, statuses, heartbeat: () => heartbeat?.() };
}



await test('status reports consent, multi-question progress, dashboard URL and final balance', async t => {
  let fixtureState;
  let attempt = 0;
  fixtureState = await fixture(t, {
    tryExecuteFastPath: async () => {
      if (attempt++ === 0) return { handled: true, action: 'consent_page_submitted' };
      fixtureState.peer.contexts = [dashboard];
      return { handled: true, action: 'multi_question_submitted', questionsAnswered: 3 };
    },
  });
  fixtureState.peer.evaluateValue = expression => expression.includes('location.pathname') ? '/survey|Please answer this question' : null;
  const result = await fixtureState.loop.runAutonomousLoop(port);
  assert.equal(result.questionsAnswered, 3);
  assert.ok(fixtureState.statuses.some(s => s.state === 'consent_page' && s.questions_answered === 0));
  assert.ok(fixtureState.statuses.some(s => s.questions_answered === 3 && s.last_action === 'multi_question_submitted'));
  assert.ok(fixtureState.statuses.some(s => s.current_question_text === 'Please answer this question'));
  assert.ok(fixtureState.statuses.some(s => s.url === dashboard.url));
  assert.equal(fixtureState.statuses.at(-1).state, 'completed');
  assert.equal(fixtureState.statuses.at(-1).balance_sb, 5000);
});

await test('clean abort writes completed with a fresh final balance, without touching browser sessions', async t => {
  const { loop, peer, statuses } = await fixture(t, { readSwagbucksBalance: async () => ({ raw: 4321 }) });
  const result = await loop.runAutonomousLoop(port, { signal: AbortSignal.abort() });
  assert.equal(result.completed, true);
  assert.equal(statuses.at(-1).state, 'completed');
  assert.equal(statuses.at(-1).balance_sb, 4321);
  assert.equal(peer.commands.length, 0);
});

await test('heartbeat publishes while an action is pending and is stopped on completion', async t => {
  let fixtureState;
  let heartbeatPublished = false;
  fixtureState = await fixture(t, {
    tryExecuteFastPath: async () => {
      const before = fixtureState.statuses.length;
      fixtureState.heartbeat();
      heartbeatPublished = fixtureState.statuses.length === before + 1;
      fixtureState.peer.contexts = [dashboard];
      return { handled: true, action: 'clicked radio' };
    },
  });
  fixtureState.peer.evaluateValue = expression => expression.includes('location.pathname') ? '/survey|Question' : null;
  await fixtureState.loop.runAutonomousLoop(port);
  assert.equal(heartbeatPublished, true);
  const count = fixtureState.statuses.length;
  fixtureState.heartbeat();
  assert.equal(fixtureState.statuses.length, count);
});

await test('loop imports only the native BiDi transport and emits no CDP command names', () => {
  assert.doesNotMatch(source, /withCDPSession|\/cdp\/json|Runtime\.evaluate|Page\.(navigate|getLayoutMetrics|captureScreenshot)|Input\.(dispatchMouseEvent|insertText)/);
  assert.match(source, /withBidiSession/);
});

await test('discovery enumerates BiDi contexts and preserves iframe identity and parent', async t => {
  const { peer, loop } = await fixture(t);
  peer.contexts = [{ ...dashboard, children: [{ context: 'frame', url: 'https://example.test/survey', children: [] }] }];
  const target = await loop.isSurveyOpen(port);
  assert.equal(target.context, 'frame');
  assert.equal(target.id, 'frame');
  assert.equal(target.type, 'iframe');
  assert.equal(target.parent, 'dashboard');
  assert.ok(peer.commands.every(c => c.method === 'browsingContext.getTree'));
  assert.ok(peer.commands.length >= 2, 'enumerate contexts using the bootstrapped client');
});

await test('portal.prdgforward is an active third-party target, not a dashboard or blocked host', async t => {
  const { peer, loop } = await fixture(t);
  const portal = { context: 'portal', url: 'https://portal.prdgforward.com/r/fixture', children: [] };
  peer.contexts = [dashboard, portal];
  const target = await loop.isSurveyOpen(port);
  assert.equal(target.context, portal.context);
  assert.equal(target.url, portal.url);
  assert.ok(peer.commands.every(c => c.method === 'browsingContext.getTree'));
});

await test('dashboard and unavailable sessions still report no active survey', async t => {
  const { peer, loop, bidi } = await fixture(t);
  peer.contexts = [dashboard];
  assert.equal(await loop.isSurveyOpen(port), false);
  peer.contexts = [];
  assert.equal(await loop.isSurveyOpen(port), false);
  await bidi.close();
  assert.equal(await loop.isSurveyOpen(port), false);
});

await test('affiliate redirect closes its BiDi browsing context without HTTP', async t => {
  const { peer, loop } = await fixture(t);
  peer.contexts = [{ context: 'offer', url: 'https://disneyplus.com/offer', children: [] }];
  assert.equal(await loop.isSurveyOpen(port), false);
  assert.deepEqual(peer.commands.find(c => c.method === 'browsingContext.close').params, { context: 'offer' });
  assert.deepEqual(peer.contexts, []);
});

await test('page signature decodes script.evaluate values and keeps error fallback', async t => {
  const { peer, loop } = await fixture(t);
  peer.evaluateValue = () => '/survey|Question';
  assert.equal(await loop.getPageSignature(port, survey), '/survey|Question');
  assert.equal(peer.commands.find(c => c.method === 'script.evaluate').params.target.context, 'survey');
  peer.evaluateValue = () => null;
  assert.equal(await loop.getPageSignature(port, survey), '');
  peer.evaluateValue = () => { throw new Error('Evaluation failed'); };
  assert.equal(await loop.getPageSignature(port, survey), '');
});

await test('dashboard return during fastpath skips interstitial, vision and modal recovery', async t => {
  let state;
  let interstitialReads = 0;
  let visionCalls = 0;
  let modalCalls = 0;
  state = await fixture(t, {
    tryExecuteFastPath: async () => {
      state.peer.contexts = [dashboard];
      return { handled: false, reason: 'survey_returned_dashboard' };
    },
    harvestControls: async () => { interstitialReads++; return null; },
    shouldUseVision: () => true,
    groundPage: async () => { visionCalls++; return null; },
    detectAndDismissStallModals: async () => { modalCalls++; },
  });
  state.peer.evaluateValue = () => '/r/fixture|';
  const result = await state.loop.runAutonomousLoop(port);
  assert.equal(result.questionsAnswered, 0);
  assert.equal(interstitialReads, 0, 'dashboard return should immediately re-enter discovery');
  assert.equal(visionCalls, 0, 'do not ask vision to answer dashboard navigation');
  assert.equal(modalCalls, 0, 'do not dismiss dashboard outcome notices as survey stalls');
  assert.ok(state.statuses.some(s => s.state === 'idle' && s.last_action === 'survey returned to dashboard'));
  assert.ok(!state.peer.commands.some(c => c.method === 'browsingContext.navigate' || c.method === 'browsingContext.close'));
});

await test('interstitial recovery never clicks Continue on an unready prescreener shell', async t => {
  const { loop, peer } = await fixture(t, {
    harvestControls: async () => ({
      harvestReady: false, controls: [], questionGroups: [],
      nextButton: { role: 'button', isSubmitOrNext: true, label: 'Continue', x: 100, y: 100, w: 40, h: 20 },
    }),
  });
  assert.equal(await loop.handleInterstitialIfAny(port), false);
  assert.equal(peer.commands.filter(c => c.method === 'input.performActions').length, 0);
});

await test('interstitial harvesting and trusted click are bound to the native context', async t => {
  const { peer, loop } = await fixture(t);
  peer.evaluateValue = expression => expression.includes('const tgtX')
    ? { x: 100, y: 100, w: 40, h: 20 }
    : expression.includes('querySelectorAll')
      ? { controls: [{ role: 'button', isSubmitOrNext: true, label: 'Next', x: 100, y: 100, w: 40, h: 20 }] }
      : null;
  assert.equal(await loop.handleInterstitialIfAny(port, survey), true);
  const actions = peer.commands.filter(c => c.method === 'input.performActions');
  assert.ok(actions.length > 0);
  assert.ok(actions.every(c => c.params.context === 'survey'));
});

await test('persistent stall performs native scroll recovery and dashboard navigation', async t => {
  const { peer, loop } = await fixture(t);
  peer.evaluateValue = expression => expression.includes("location.pathname") ? '/survey|Same question' : null;
  const result = await loop.runAutonomousLoop(port, {});
  assert.deepEqual(plain(result), { completed: true, questionsAnswered: 0 });
  const expressions = peer.commands.filter(c => c.method === 'script.evaluate').map(c => c.params.expression);
  for (const expression of ['window.scrollBy(0, 350)', 'window.scrollTo(0, document.body.scrollHeight)', 'window.scrollTo(0, 0)']) {
    assert.ok(expressions.includes(expression), `Missing recovery: ${expression}`);
  }
  assert.deepEqual(peer.commands.find(c => c.method === 'browsingContext.navigate').params,
    { context: 'survey', url: 'https://www.swagbucks.com/surveys' });
});

await test('remembered failure uses native alternative scroll and navigation', async t => {
  const { peer, loop } = await fixture(t, {
    fs: { existsSync: () => true, readFileSync: () => JSON.stringify({ '/survey|Same question': [{}, {}, {}] }), mkdirSync() {}, writeFileSync() {} },
  });
  peer.evaluateValue = expression => expression.includes('location.pathname') ? '/survey|Same question' : null;
  await loop.runAutonomousLoop(port, {});
  assert.ok(peer.commands.some(c => c.params.expression === 'window.scrollBy(0, -document.body.scrollHeight)'));
  assert.ok(peer.commands.some(c => c.method === 'browsingContext.navigate'));
});

await test('vision fallback uses native screenshot, viewport evaluation, click and typing', async t => {
  const { peer, loop } = await fixture(t, { shouldUseVision: () => true });
  peer.evaluateValue = expression => expression.includes('location.pathname') ? '/survey|Question'
    : expression.includes('window.innerWidth') ? { cssWidth: 800, cssHeight: 600 }
      : expression.includes('bestDist') ? { tag: 'input', type: 'text', value: '', dist: 0 }
        : null;
  peer.onCommand = command => {
    if (command.method === 'input.performActions' && command.params.actions[0].type === 'key') peer.contexts = [dashboard];
  };
  const result = await loop.runAutonomousLoop(port, {});
  assert.deepEqual(plain(result), { completed: true, questionsAnswered: 1 });
  assert.ok(peer.commands.some(c => c.method === 'browsingContext.captureScreenshot' && c.params.context === 'survey'));
  const click = peer.commands.find(c => c.method === 'input.performActions' && c.params.actions[0].type === 'pointer');
  assert.deepEqual(click.params.actions[0].actions, [
    { type: 'pointerMove', x: 200, y: 300 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 },
  ]);
  const typing = peer.commands.find(c => c.method === 'input.performActions' && c.params.actions[0].type === 'key');
  assert.equal(typing.params.context, 'survey');
  assert.equal(typing.params.actions[0].actions.filter(a => a.type === 'keyDown').map(a => a.value).join(''), 'Yes');
});

await test('unhandled fastpath clicks harvested coordinates when the vision endpoint is unavailable', async t => {
  const server = http.createServer((_req, res) => { res.writeHead(503); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  let grounded = 0;
  const { peer, loop } = await fixture(t, {
    shouldUseVision: () => true,
    groundPage: async (client, context, options) => {
      grounded++;
      return groundPage(client, context, { ...options, host: '127.0.0.1', port: server.address().port });
    },
  });
  peer.evaluateValue = expression => expression.includes('location.pathname') ? '/survey|Choose an option'
    : expression.includes('window.innerWidth') ? { cssWidth: 800, cssHeight: 600 }
      : expression.includes('querySelectorAll') && !expression.includes('bestDist') ? {
        controls: [{ role: 'radio', type: 'radio', id: 'first', name: 'q1', label: 'First option',
          value: 'one', checked: false, x: 120, y: 240, w: 20, h: 20 }],
      } : null;
  peer.onCommand = command => {
    if (command.method === 'input.performActions') peer.contexts = [dashboard];
  };
  const result = await loop.runAutonomousLoop(port);
  assert.equal(grounded, 1, 'the actual loop must use the DOM-capable grounder');
  assert.equal(result.questionsAnswered, 1);
  const click = peer.commands.find(c => c.method === 'input.performActions');
  assert.deepEqual(click.params.actions[0].actions[0], { type: 'pointerMove', x: 120, y: 240 });
  assert.equal(click.params.context, 'survey');
  assert.ok(!peer.commands.some(c => c.params.expression?.includes('bestDist')),
    'a grounded radio must not refocus an unrelated text field');
});
