import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { getHarvestScript, harvestControls } from '../scripts/harvest_controls.mjs';
import { evaluateControls, evaluateControlsNeural } from '../scripts/system1_decision.mjs';
import { validateTypedAnswer } from '../scripts/control_answers.mjs';
import * as runner from '../scripts/system1_runner.mjs';
import { getVirtualCursorScript, stealthClick, stealthMove } from '../scripts/stealth_mouse.mjs';
import { decodeRemoteValue } from '../scripts/bidi_control.mjs';

let browser;
let page;
let reads;
let client;
const opts = { context: 'fixture', useNeuralLaya: false, allowSubmit: false, sleepFn: async () => {}, stepDelayMs: 0, dwellMs: 0, holdMs: 0, settleMs: 0, jitterFactor: 0 };
before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  client = {
    evaluate: async (expression, context) => {
      assert.equal(context, 'fixture');
      if (expression.includes('visibleControls')) reads++;
      return page.evaluate(expression);
    },
    pointerMove: (x, y) => page.mouse.move(x, y),
    bidi: async (method, params) => {
      assert.equal(params.context, 'fixture');
      if (method === 'input.performActions') {
        for (const source of params.actions) for (const action of source.actions) {
          if (action.type === 'pointerDown') await page.mouse.down();
          if (action.type === 'pointerUp') await page.mouse.up();
        }
      } else assert.equal(method, 'browsingContext.activate');
    },
  };
});
after(async () => { await browser?.close(); });
async function load(html) { reads = 0; await page.setContent(html); return harvestControls(client, opts); }
test('harvester excludes social sign-in decoys and runner submits the actual checkbox form', async () => {
  runner.resetNextGuard();
  await load(`<aside id="singleSignOnBox"><button type="button" id="google">Continue with Google</button>
    <button type="button" id="email">Continue with Email</button></aside>
    <main><form id="survey">${checkboxPage}<button id="next" type="submit">Next</button></form></main>`);
  await page.evaluate(() => {
    window.authClicks = 0; window.advanced = false;
    document.querySelectorAll('#singleSignOnBox button').forEach(b => b.onclick = () => window.authClicks++);
    document.querySelector('form').onsubmit = e => {
      e.preventDefault();
      if (document.querySelector('#buy').checked && document.querySelector('#shy').checked && !document.querySelector('#bake').checked) {
        window.advanced = true;
        document.querySelector('main').innerHTML = '<h1>Prescreener completed</h1>';
      }
    };
  });
  const harvested = await harvestControls(client, opts);
  assert.equal(harvested.controls.find(c => c.id === 'google').isSubmitOrNext, false);
  assert.equal(harvested.controls.find(c => c.id === 'email').isSubmitOrNext, false);
  assert.equal(harvested.nextButton.id, 'next');
  const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client,
    sleepFn:async ms => {
      if (ms === 1500) await page.evaluate(() => {
        document.querySelector('#next').outerHTML = '<button id="next" type="submit" style="margin-top:1100px">Next</button>';
      });
    },
  });
  assert.equal(result.handled, true, JSON.stringify(result));
  assert.equal(result.nextClicked, true);
  assert.equal(await page.evaluate(() => window.advanced), true, 'Next must submit verified checkbox answers after re-render and scrolling');
  assert.equal(await page.evaluate(() => window.authClicks), 0, 'never open an OAuth popup');
});

test('same-URL prescreener steps with reused input names each advance after all checkbox groups are verified', async () => {
  runner.resetNextGuard();
  await load('<main id="steps"></main>');
  await page.evaluate(() => {
    window.step = 1; window.submissions = [];
    function render() {
      document.getElementById('steps').innerHTML = `<form>
        <fieldset id="first"><legend>Please choose "Alpha" for step ${window.step}</legend>
          <label><input type="checkbox" id="alpha" name="q1">Alpha</label>
          <label><input type="checkbox" id="beta" name="q1">Beta</label></fieldset>
        <fieldset id="second"><legend>Please choose "Gamma" for step ${window.step}</legend>
          <label><input type="checkbox" id="gamma" name="q2">Gamma</label>
          <label><input type="checkbox" id="delta" name="q2">Delta</label></fieldset>
        <button type="submit" id="next">Next</button></form>`;
      document.querySelector('form').onsubmit = e => {
        e.preventDefault();
        if (!document.getElementById('alpha').checked || !document.getElementById('gamma').checked) return;
        window.submissions.push(window.step);
        window.step++;
        render();
      };
    }
    render();
  });
  for (const step of [1, 2, 3]) {
    const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client });
    assert.equal(result.handled, true, JSON.stringify(result));
    assert.equal(result.questionsAnswered, 2);
    assert.equal(result.nextClicked, true);
    assert.equal(await page.evaluate(() => window.step), step + 1, 'same URL and input names must not mask a new question');
  }
  assert.deepEqual(await page.evaluate(() => window.submissions), [1, 2, 3]);
});

test('runner reports an unadvanced Next and validation diagnostics instead of successful submission', async () => {
  runner.resetNextGuard();
  await load(`<title>Prescreener</title>${checkboxPage}<button id="next" type="button">Next</button><div id="errors"></div>`);
  await page.evaluate(() => {
    window.nextClicks = 0;
    document.querySelector('#next').onclick = () => {
      window.nextClicks++;
      document.querySelector('#errors').innerHTML = '<h3 role="alert">Please answer all questions</h3><p class="validation-error">At least one answer is required</p>';
    };
  });
  const logs = [];
  const beforeNext = await runner.scanPageForUnanswered(client, 'fixture');
  const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client, logFn:line => logs.push(line) });
  assert.equal(result.scan.sig, beforeNext.sig, 'validation headings must not count as a new question');
  assert.equal(result.handled, false, 'a trusted click alone is not successful submission');
  assert.equal(result.reason, 'validation_unanswered');
  assert.equal(result.nextClicked, true);
  assert.equal(result.nextAdvanced, false);
  assert.equal(await page.evaluate(() => window.nextClicks), 1);
  const diagnostic = JSON.parse(logs.find(line => line.startsWith('[fastpath] next_result ')).split('next_result ')[1]);
  assert.equal(diagnostic.before.url, 'about:blank');
  assert.equal(diagnostic.before.title, 'Prescreener');
  assert.equal(diagnostic.after.url, diagnostic.before.url);
  assert.equal(diagnostic.validationErrorCount, 1);
  assert.equal(diagnostic.target.tag, 'button');
});

test('runner rechecks questions revealed during pre-submit dwell before clicking Next', async () => {
  runner.resetNextGuard();
  await load(`${checkboxPage}<div id="dependent"></div><button id="next" type="button">Next</button>`);
  await page.evaluate(() => { window.nextClicks = 0; document.querySelector('#next').onclick = () => window.nextClicks++; });
  let revealed = false;
  const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client,
    sleepFn:async ms => {
      if (ms === 1500 && !revealed) {
        revealed = true;
        await page.evaluate(() => {
          document.querySelector('#dependent').innerHTML = '<label>Describe the quantum flux<textarea id="essay" required></textarea></label>';
          document.querySelector('#next').style.marginTop = '1000px';
        });
      }
    },
  });
  assert.equal(result.handled, false);
  assert.equal(await page.evaluate(() => window.nextClicks), 0, 'fresh pending groups must prevent premature submission');
});

test('logged-out marketing registration buttons are not survey navigation', async () => {
  const harvested = await load(`<main><div id="singleSignOnBox">
    <button type="submit">Continue with Google</button><button type="submit">Continue with Email</button>
    <button type="submit">Log In</button></div><section><button type="submit">Join Swagbucks</button></section></main>`);
  assert.equal(harvested.nextButton, null, 'registration cannot be a replacement for excluded OAuth navigation');
});

test('runner tolerates a transient empty post-Next scan and verifies the resulting page', async () => {
  runner.resetNextGuard();
  await load(`<main>${checkboxPage}<button id="next" type="button">Next</button></main>`);
  await page.evaluate(() => { document.querySelector('#next').onclick = () => { document.querySelector('main').innerHTML = '<h1>Prescreener completed</h1>'; }; });
  let scans = 0;
  const transientClient = { ...client, evaluate:async (expression, context) => {
    if (expression === runner.SCAN_EXPR && ++scans === 2) return null;
    return client.evaluate(expression, context);
  } };
  const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:transientClient });
  assert.equal(result.handled, true, JSON.stringify(result));
  assert.equal(result.nextAdvanced, true);
  assert.equal(scans, 3);
});

test('a genuinely unchanged page keeps the two-click budget after checkbox answers are verified', async () => {
  runner.resetNextGuard();
  await load(`${checkboxPage}<button id="next" type="button">Next</button>`);
  await page.evaluate(() => { window.nextClicks = 0; document.querySelector('#next').onclick = () => window.nextClicks++; });
  const original = await runner.scanPageForUnanswered(client, 'fixture');
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client });
    assert.equal(result.handled, false);
    assert.equal(result.reason, 'next_not_advancing');
    const current = await runner.scanPageForUnanswered(client, 'fixture');
    assert.equal(current.sig, original.sig, 'checked state must not reset navigation identity');
  }
  assert.equal(await page.evaluate(() => window.nextClicks), 2, 'third blind click must be blocked');
});

const groupFor = (h, semantic) => h.questionGroups.find(g => g.semanticType === semantic);
const choicePage = `<fieldset id="gender"><legend>What is your gender?</legend><label><input id="male" name="g" type="radio" value="m">Male</label><label><input id="female" name="g" type="radio" value="f">Female</label></fieldset>`;
const checkboxPage = `<fieldset id="words" data-min-selections="2" data-max-selections="2"><legend>Which two words rhyme with "cry"?</legend><label><input id="buy" type="checkbox" name="buy" value="b">Buy</label><label><input id="shy" type="checkbox" name="shy" value="s">Shy</label><label><input id="bake" type="checkbox" name="bake" value="k" checked>Bake</label><label><input id="none" type="checkbox" value="none">None of the above</label><label><input id="disabled" type="checkbox" disabled>Disabled</label></fieldset>`;
const selectPage = `<label for="state">Which state do you reside in?</label><select id="state" required><option value="">Choose</option><option value="OH-store">Ohio</option><option value="CA-store">California</option></select>`;
const sliderPage = `<fieldset id="experience"><legend>Rate your experience</legend><input id="score" type="range" min="0" max="10" step="2" value="0" required></fieldset>`;
const matrixPage = `<fieldset id="service"><legend>Rate these services</legend><table id="services"><tr><th>Service</th><th>Disagree</th><th>Agree</th></tr><tr id="quality"><th scope="row">Quality</th><td><input type="radio" name="quality" id="q-no" value="no" required></td><td><input type="radio" name="quality" id="q-yes" value="yes"></td></tr><tr id="speed"><th scope="row">Speed</th><td><input type="radio" name="speed" id="s-no" value="no" required></td><td><input type="radio" name="speed" id="s-yes" value="yes"></td></tr></table></fieldset>`;

test('harvester adds stable IDs, checkbox grouping, disabled choices, selection constraints and current state', async () => {
  const h = await load(checkboxPage);
  const g = groupFor(h, 'multi_choice');
  assert.ok(g, 'checkbox question group missing');
  assert.equal(g.widgetType, 'checkbox');
  assert.equal(g.options.length, 5);
  assert.equal(g.validationConstraints.minSelections, 2);
  assert.equal(g.validationConstraints.maxSelections, 2);
  assert.equal(g.isComplete, false, 'one checked box does not meet minimum');
  assert.equal(g.options.find(o => o.id === 'disabled').disabled, true);
  assert.deepEqual(g.currentState.optionIds, [g.options.find(o => o.id === 'bake').optionId]);
  const again = await harvestControls(client, opts);
  assert.deepEqual(again.questionGroups[0].options.map(o => o.optionId), g.options.map(o => o.optionId));
  for (const c of h.checkboxes) {
    assert.equal(c.questionGroupId, g.questionGroupId);
    assert.equal(c.semanticType, 'multi_choice');
    assert.equal(typeof c.x, 'number');
    assert.ok(c.optionId);
  }
});
test('harvester represents selects, native/ARIA sliders, numeric bounds, dates and ratings independently of widgets', async () => {
  const h = await load(selectPage + sliderPage + `<label>Age<input id="age" type="number" min="18" max="99" required></label><input id="dob" type="date" min="1900-01-01"><div role="slider" style="height:20px" id="aria-score" aria-label="Rating" aria-valuemin="1" aria-valuemax="5" aria-valuenow="2" tabindex="0"></div><fieldset id="stars"><legend>Rate satisfaction</legend>${[1,2,3,4,5].map(n => `<label><input type="radio" name="rating" value="${n}">${n}</label>`).join('')}</fieldset>`);
  const select = groupFor(h, 'dropdown');
  assert.ok(select);
  assert.equal(select.widgetType, 'select');
  assert.equal(select.options.find(o => o.label === 'Ohio').value, 'OH-store');
  assert.equal(select.validationConstraints.required, true);
  const slider = h.questionGroups.find(g => g.options.some(o => o.id === 'score'));
  assert.equal(slider.semanticType, 'slider');
  assert.equal(slider.widgetType, 'slider');
  assert.equal(slider.validationConstraints.step, 2);
  assert.equal(slider.currentState.value, 0);
  const aria = h.controls.find(c => c.id === 'aria-score');
  assert.equal(aria.semanticType, 'slider');
  assert.equal(aria.validationConstraints.max, 5);
  assert.equal(aria.currentState.value, 2);
  assert.equal(groupFor(h, 'numeric').validationConstraints.min, 18);
  assert.equal(groupFor(h, 'date').validationConstraints.min, '1900-01-01');
  assert.equal(groupFor(h, 'rating').widgetType, 'radio');
});
test('harvester emits matrix headers, row association and per-row constraints', async () => {
  const h = await load(matrixPage);
  const g = groupFor(h, 'matrix');
  assert.ok(g, 'matrix group missing');
  assert.equal(g.rows.length, 2);
  assert.deepEqual(g.rows.map(r => r.title), ['Quality', 'Speed']);
  assert.ok(g.columns.some(c => c.label === 'Agree'));
  assert.equal(g.rows[0].validationConstraints.required, true);
  assert.equal(g.options[0].rowId, g.rows[0].rowId);
  assert.equal(g.options[0].label, 'Disagree');
});
test('typed decisions contain IDs and values, never target coordinates; unknown legacy controls still work', async () => {
  let h = await load(choicePage);
  let d = evaluateControls(h);
  assert.deepEqual(d.answer, { type: 'single', optionId: groupFor(h, 'single_choice').options.find(o => o.id === 'female').optionId });
  assert.equal(d.targetControl, undefined);
  h = await load(checkboxPage);
  d = evaluateControls(h);
  assert.deepEqual(d.answer, { type: 'set', optionIds: groupFor(h, 'multi_choice').options.filter(o => ['buy','shy'].includes(o.id)).map(o => o.optionId) });
  h = await load('<label>What is your age?<input type="number" id="age" min="18" max="99"></label>');
  assert.deepEqual(evaluateControls(h).answer, { type: 'number', value: 32 });
  h = await load(sliderPage);
  assert.deepEqual(evaluateControls(h).answer, { type: 'number', value: 8 });
  h = await load(matrixPage);
  d = evaluateControls(h);
  assert.equal(d.answer.type, 'rowMapping');
  assert.equal(Object.keys(d.answer.rows).length, 2);
  assert.equal(Object.values(d.answer.rows)[0].type, 'single');
  assert.equal(evaluateControls([{ role:'radio', label:'Female', x:1,y:2 },{role:'radio',label:'Male',x:1,y:3}]).targetControl.label, 'Female');
});
test('typed decisions refuse impossible cardinality and avoid disabled options', async () => {
  const h = await load(choicePage);
  h.questionGroups[0].options.find(o => o.id === 'female').disabled = true;
  const enabled = evaluateControls(h);
  assert.equal(enabled.canHandle,false);
  const h2 = await load(checkboxPage);
  h2.questionGroups[0].validationConstraints.maxSelections = 1;
  const d = evaluateControls(h2);
  assert.equal(d.canHandle, false);
  assert.match(d.reason, /constraint|selection/);
});
test('unknown radio question remains unanswered', async () => {
  const h = await load(`<fieldset id="cosmic"><legend>Select the cosmic quadrant</legend>
    <label><input id="unavailable" name="cosmic" type="radio" disabled>Unavailable</label>
    <label><input id="none" name="cosmic" type="radio">None of the above</label>
    <label><input id="alpha" name="cosmic" type="radio">Option Alpha</label>
    <label><input id="beta" name="cosmic" type="radio">Option Beta</label></fieldset>`);
  const g = groupFor(h, 'single_choice');
  const d = evaluateControls(h);
  assert.equal(d.canHandle,false);
  const res = await runner.tryExecuteFastPath(0, { ...opts, bidi:client });
  assert.equal(res.handled,false);
  assert.equal(await page.isChecked('#alpha'),false);
  assert.equal(await page.isChecked('#none'), false);
});
test('neural fallback preserves typed IDs for recognized groups', async () => {
  const h = await load(choicePage);
  const d = await evaluateControlsNeural(h, undefined, {fetchFn: async () => ({ answers:{survey_question:{type:'choice',choice:'Female',confidence:0.99}} })});
  assert.equal(d.answer?.type, 'single');
  assert.equal(d.answer.optionId, groupFor(h,'single_choice').options.find(o=>o.id==='female').optionId);
  assert.equal(d.targetControl, undefined);
});
for (const [name, html, check] of [
  ['radio', choicePage, async () => assert.equal(await page.isChecked('#female'), true)],
  ['checkbox set (including deselection)', checkboxPage, async () => { assert.equal(await page.isChecked('#buy'),true); assert.equal(await page.isChecked('#shy'),true); assert.equal(await page.isChecked('#bake'),false); }],
  ['select stored value', selectPage, async () => assert.equal(await page.inputValue('#state'), 'OH-store')],
  ['text input', '<label>ZIP code<input id="zip" type="text"></label>', async () => assert.equal(await page.inputValue('#zip'),'43065')],
  ['numeric input', '<label>What is your age?<input id="age" type="number" min="18" max="99"></label>', async () => assert.equal(await page.inputValue('#age'),'32')],
  ['slider', sliderPage, async () => assert.equal(await page.inputValue('#score'),'8')],
  ['rating radio', `<fieldset><legend>Rate your experience</legend>${[1,2,3,4,5].map(n=>`<label><input id="r${n}" type="radio" name="r" value="${n}">${n}</label>`).join('')}</fieldset>`, async () => assert.equal(await page.isChecked('#r4'),true)],
  ['matrix rows', matrixPage, async () => {assert.equal(await page.isChecked('#q-yes'),true);assert.equal(await page.isChecked('#s-yes'),true);}],
]) {
  test(`runner dispatches ${name} and re-harvests after each action`, async () => {
    await load(html);
    const res = await runner.tryExecuteFastPath(0, { ...opts, bidi: client });
    assert.equal(res.handled, true, JSON.stringify(res));
    assert.equal(res.nextClicked, false);
    assert.ok(reads >= 3, `expected initial/readback harvests; got ${reads}`);
    await check();
  });
}
test('dropdown persona match sets the stored value and dispatches bubbling input/change events', async () => {
  const h = await load(`<label for="state">Which state do you reside in?</label><select id="state" required>
    <option value="">Choose</option><option id="california" value="CA-store">California</option>
    <option id="ohio" value="OH-store">Ohio</option></select>`);
  const g = groupFor(h, 'dropdown');
  const d = evaluateControls(h);
  assert.deepEqual(d.answer, { type:'single', optionId:'ohio' });
  assert.ok(d.confidence >= 0.85, 'persona heuristic must win over the first option');
  await page.evaluate(() => {
    window.selectEvents = [];
    for (const type of ['input', 'change']) document.body.addEventListener(type, e => {
      window.selectEvents.push({ type:e.type, value:e.target.value, bubbles:e.bubbles });
    });
  });
  const result = await runner.executeTypedAnswer(client, g, d.answer, opts);
  assert.equal(result.verified, true, result.reason);
  assert.deepEqual(result.state, { optionId:'ohio' });
  assert.equal(await page.inputValue('#state'), 'OH-store');
  assert.deepEqual(await page.evaluate(() => window.selectEvents), [
    { type:'input', value:'OH-store', bubbles:true },
    { type:'change', value:'OH-store', bubbles:true },
  ]);
});

test('unmatched dropdown skips placeholders and disabled options, then abstains', async () => {
  const h = await load(`<label for="quadrant">Select the cosmic quadrant</label><select id="quadrant" required>
    <option value="">Choose</option><option value="-1">Select one</option>
    <option value="unavailable" disabled>Unavailable</option>
    <optgroup label="Unavailable group" disabled><option value="blocked">Blocked</option></optgroup>
    <option value="alpha-store">Option Alpha</option><option value="beta-store">Option Beta</option></select>`);
  const g = groupFor(h, 'dropdown');
  assert.deepEqual(g.options.map(o => [o.label, o.value, o.disabled]), [
    ['Unavailable', 'unavailable', true], ['Blocked', 'blocked', true],
    ['Option Alpha', 'alpha-store', false], ['Option Beta', 'beta-store', false],
  ]);
  const alpha = g.options.find(o => o.value === 'alpha-store');
  assert.equal(alpha.optionId, 'quadrant:option:alpha-store:0');
  const d = evaluateControls(h);
  assert.equal(d.canHandle,false);
  const result = await runner.tryExecuteFastPath(0, { ...opts, bidi:client });
  assert.equal(result.handled,false);
  assert.equal(await page.inputValue('#quadrant'), '');
});

test('runner rejects a select change reverted by the page and never submits', async () => {
  await load(selectPage + '<button id="next" type="submit">Next</button>');
  await page.evaluate(() => { document.querySelector('select').onchange = e => {e.target.value = '';}; window.nextClicks=0; document.querySelector('button').onclick=()=>window.nextClicks++; });
  const res = await runner.tryExecuteFastPath(0, { ...opts, allowSubmit:true, bidi:client });
  assert.equal(res.handled,false);
  assert.match(res.reason,/verification/);
  assert.equal(await page.evaluate(()=>window.nextClicks),0);
});
test('runner re-harvests dependent questions and never submits an unanswered newly revealed group', async () => {
  await load(selectPage + '<div id="dependent"></div><button type="submit">Next</button>');
  await page.evaluate(() => { document.querySelector('select').onchange=()=>{document.querySelector('#dependent').innerHTML='<label>Describe your quantum flux<textarea id="essay"></textarea></label>';}; window.nextClicks=0; document.querySelector('button').onclick=()=>window.nextClicks++; });
  const res=await runner.tryExecuteFastPath(0,{...opts,allowSubmit:true,bidi:client});
  assert.equal(res.handled,false);
  assert.equal(await page.evaluate(()=>window.nextClicks),0);
});
test('typed action handler validates before touching the page and reports unsupported ARIA slider safely', async () => {
  const h=await load(sliderPage);
  assert.equal(typeof runner.executeTypedAnswer,'function');
  const g=groupFor(h,'slider');
  const invalid=await runner.executeTypedAnswer(client,g,{type:'number',value:11},opts);
  assert.equal(invalid.verified,false);
  assert.equal(await page.inputValue('#score'),'0');
  const h2=await load('<div id="custom" role="slider" aria-valuemin="0" aria-valuemax="10" aria-valuenow="0" tabindex="0">Custom</div>');
  const custom=await runner.executeTypedAnswer(client,groupFor(h2,'slider'),{type:'number',value:8},opts);
  assert.equal(custom.verified,false);
});
test('coordinate-only click keeps its exact viewport point instead of centering the background element', async () => {
  await page.goto('about:blank');
  await load('<style>body { margin:0; min-height:4000px; }</style><main style="height:3000px"></main>');
  const target = { x: 250, y: 200 };
  const result = await stealthClick(client, target, opts);
  assert.deepEqual({ x: result.x, y: result.y }, target);
  assert.equal(await page.locator('#codex-virtual-cursor').count(), 0);
  assert.equal(await page.evaluate(() => scrollY), 0, 'raw viewport points must not scroll or retarget their background');
});
test('input preserves markup and identity, focuses once and honours cancellation',async()=>{
  await page.goto('about:blank');
  const snapshot=()=>page.evaluate(()=>[document.body.innerHTML,navigator.webdriver,navigator.languages,navigator.userAgent]);
  for (const text of ['first','replacement']) {
    await load('<button style="width:200px;height:100px">'+text+'</button>');
    const before=await snapshot();
    await page.evaluate(()=>{window.count=0; document.querySelector('button').onclick=()=>window.count++});
    await page.evaluate('('+getVirtualCursorScript()+')()');
    await stealthClick(client,{x:50,y:50},opts);
    await assert.rejects(stealthClick(client,{x:50,y:50},{...opts,signal:AbortSignal.abort()}),/abort/i);
    assert.deepEqual(await page.evaluate(()=>[count,document.activeElement.tagName]),[1,'BUTTON']);
    assert.deepEqual(await snapshot(),before);
  }
});

for (const widget of ['radio', 'checkbox']) {
  for (const geometry of ['missing', 'stale']) {
    test(`typed ${widget} resolves ${geometry} coordinates and a stale selector at click time`, async () => {
      const h = await load(`<fieldset id="other"><legend>Other question</legend>
        <label><input id="decoy" type="${widget}" name="other" value="same">Same label</label></fieldset>
        <fieldset id="target"><legend>Target question</legend>
        <label><input id="answer" type="${widget}" name="target" value="same">Same label</label></fieldset>`);
      const g = h.questionGroups.find(group => group.options.some(o => o.id === 'answer'));
      const control = g.options[0];
      // Preserve the semantic option ID, but lose cached targeting metadata.
      control.selector = '#removed-by-rerender';
      delete control.id;
      if (geometry === 'missing') { delete control.x; delete control.y; }
      else { control.x = h.controls.find(o => o.id === 'decoy').x; control.y = h.controls.find(o => o.id === 'decoy').y; }
      // Replace the input and move it after the harvest, as a prescreener SPA does.
      await page.evaluate(() => {
        const target = document.getElementById('target');
        target.innerHTML = target.innerHTML;
        target.style.marginTop = '900px';
      });
      const answer = widget === 'radio' ? { type:'single', optionId:control.optionId }
        : { type:'set', optionIds:[control.optionId] };
      const result = await runner.executeTypedAnswer(client, g, answer, opts);
      assert.equal(result.verified, true, result.reason);
      assert.equal(await page.isChecked('#answer'), true);
      assert.equal(await page.isChecked('#decoy'), false, 'same-label controls in other groups must not be clicked');
    });
  }
}
test('typed click resolves a selector-based option ID when cached coordinates and selector are missing', async () => {
  const h = await load('<fieldset id="no-id"><legend>Choose a quadrant</legend><label><input type="radio" name="quadrant" value="alpha">Alpha</label></fieldset>');
  const g = groupFor(h, 'single_choice');
  const control = g.options[0];
  delete control.selector;
  delete control.x;
  delete control.y;
  control.label = '';
  const result = await runner.executeTypedAnswer(client, g, { type:'single', optionId:control.optionId }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('input'), true);
});
test('typed click measures the visible label for a visually hidden input after re-render', async () => {
  const h = await load('<fieldset id="hidden"><legend>Choose a quadrant</legend><label for="alpha" style="display:block;width:200px;height:30px">Alpha</label><input id="alpha" type="checkbox" name="q"></fieldset>');
  const g = groupFor(h, 'multi_choice');
  await page.evaluate(() => { document.getElementById('alpha').style.cssText = 'position:absolute;left:-9999px;width:1px;height:1px'; });
  const result = await runner.executeTypedAnswer(client, g, { type:'set', optionIds:['alpha'] }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('#alpha'), true);
});
test('typed click queries explicit labels when native label association is unavailable', async () => {
  const h = await load(`<fieldset id="explicit"><legend>Choose a quadrant</legend>
    <label for="alpha" style="display:block;width:220px;height:40px">Alpha</label>
    <input id="alpha" type="checkbox" style="display:none"></fieldset>`);
  const g = groupFor(h, 'multi_choice');
  await page.evaluate(() => Object.defineProperty(document.getElementById('alpha'), 'labels', { value:[] }));
  const result = await runner.executeTypedAnswer(client, g, { type:'set', optionIds:['alpha'] }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('#alpha'), true);
});

test('typed click uses a guarded coordinate fallback and logs failed identity queries', async () => {
  const h = await load(`<fieldset id="fallback"><legend>Choose a quadrant</legend>
    <input id="alpha" type="checkbox" style="display:none">
    <label for="alpha" style="display:block;width:220px;height:40px">Alpha</label></fieldset>`);
  const g = groupFor(h, 'multi_choice');
  const logs = [];
  // Model identity selectors becoming unavailable while the harvested point is
  // still on the same label. Its native .control link remains authoritative.
  const fallbackClient = { ...client, evaluate: async (expression, context) => {
    if (!expression.includes('const id =')) return client.evaluate(expression, context);
    return page.evaluate(`(() => {
      const byId = document.getElementById.bind(document);
      const query = document.querySelectorAll.bind(document);
      document.getElementById = id => id === 'alpha' ? null : byId(id);
      document.querySelectorAll = selector => ['alpha', '#alpha', 'label[for]'].includes(selector) ? [] : query(selector);
      try { return ${expression}; }
      finally { document.getElementById = byId; document.querySelectorAll = query; }
    })()`);
  } };
  const result = await runner.executeTypedAnswer(fallbackClient, g, { type:'set', optionIds:['alpha'] }, { ...opts, logFn:line => logs.push(line) });
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('#alpha'), true);
  assert.ok(logs.some(line => line.includes('coordinate_fallback') && line.includes('alpha') && line.includes('fixture')));
});

test('typed click rejects a removed control without falling back to its stale coordinates or label', async () => {
  const h = await load(choicePage);
  const g = groupFor(h, 'single_choice');
  const control = g.options.find(o => o.id === 'female');
  await page.evaluate(() => {
    const old = document.getElementById('female');
    old.outerHTML = '<button id="replacement">Female</button>';
    window.replacementClicks = 0;
    document.getElementById('replacement').onclick = () => window.replacementClicks++;
  });
  const logs = [];
  const result = await runner.executeTypedAnswer(client, g, { type:'single', optionId:control.optionId }, { ...opts, logFn:line => logs.push(line) });
  assert.equal(result.verified, false);
  assert.match(result.reason, /option_target_not_found/);
  assert.equal(await page.evaluate(() => window.replacementClicks), 0);
  const diagnostic = JSON.parse(logs.find(line => line.startsWith('[typed-controls] resolution_failed ')).split('resolution_failed ')[1]);
  assert.equal(diagnostic.context, 'fixture');
  assert.equal(diagnostic.optionId, 'female');
  assert.equal(diagnostic.selector, '#female');
  assert.equal(diagnostic.diagnostics.idFound, false);
  assert.equal(diagnostic.diagnostics.coordinateHit, 'BUTTON');
  assert.equal(diagnostic.diagnostics.inFrame, false);
});
test('typed click checks live disabled state instead of trusting the harvested state', async () => {
  const h = await load(choicePage);
  const g = groupFor(h, 'single_choice');
  await page.evaluate(() => { document.getElementById('female').disabled = true; });
  const result = await runner.executeTypedAnswer(client, g, { type:'single', optionId:'female' }, opts);
  assert.equal(result.verified, false);
  assert.match(result.reason, /option_missing_or_disabled/);
  assert.equal(await page.isChecked('#female'), false);
});
test('typed click reads live checked state to avoid toggling an option selected after harvest', async () => {
  const h = await load('<fieldset id="live"><legend>Choose a quadrant</legend><label><input id="alpha" type="checkbox">Alpha</label></fieldset>');
  const g = groupFor(h, 'multi_choice');
  await page.evaluate(() => { document.getElementById('alpha').checked = true; window.optionClicks = 0; document.getElementById('alpha').onclick = () => window.optionClicks++; });
  const result = await runner.executeTypedAnswer(client, g, { type:'set', optionIds:['alpha'] }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.evaluate(() => window.optionClicks), 0);
});

test('typed live targeting retains configured jitter inside the freshly measured box', async () => {
  const h = await load('<fieldset id="jitter"><legend>Choose a quadrant</legend><label style="display:block;width:400px;height:80px"><input id="alpha" type="checkbox" style="position:absolute;left:-9999px">Alpha</label></fieldset>');
  const g = groupFor(h, 'multi_choice');
  const moves = [];
  const trackedClient = { ...client, pointerMove: async (x, y) => { moves.push({x, y}); await page.mouse.move(x, y); } };
  const bounds = await page.locator('label').boundingBox();
  const random = Math.random;
  let result;
  try {
    Math.random = () => 0.5;
    result = await runner.executeTypedAnswer(trackedClient, g, { type:'set', optionIds:['alpha'] }, { ...opts, jitterFactor:0.4 });
  } finally { Math.random = random; }
  assert.equal(result.verified, true, result.reason);
  const clicked = moves.at(-1);
  assert.notEqual(clicked.x, Math.floor(bounds.x + bounds.width / 2), 'jitter must not be lost when normalizing to a bare viewport point');
  assert.ok(clicked.x >= bounds.x && clicked.x < bounds.x + bounds.width);
  assert.ok(clicked.y >= bounds.y && clicked.y < bounds.y + bounds.height);
});
test('typed live targeting keeps the legacy injected-send path working', async () => {
  const h = await load(choicePage);
  const g = groupFor(h, 'single_choice');
  const send = async (method, params) => {
    if (method === 'Runtime.evaluate') return { result:{ value:await page.evaluate(params.expression) } };
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseMoved') await page.mouse.move(params.x, params.y);
      else if (params.type === 'mousePressed') await page.mouse.down();
      else if (params.type === 'mouseReleased') await page.mouse.up();
    } else assert.equal(method, 'Page.bringToFront');
    return {};
  };
  const result = await runner.executeTypedAnswer(send, g, { type:'single', optionId:'female' }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('#female'), true);
});

test('harvester retries empty and prescreener shell snapshots until question controls render', async () => {
  reads = 0;
  await page.setContent('<main id="root"></main>');
  const delays = [];
  const logs = [];
  const prescreenerClient = { evaluate: async (expression, context) => ({
    ...await client.evaluate(expression, context),
    url: 'https://www.swagbucks.com/surveys/prescreener-v2?callback=private',
  }) };
  const h = await harvestControls(prescreenerClient, { ...opts,
    logFn: line => logs.push(line),
    sleepFn: async ms => {
      delays.push(ms);
      await page.setContent(delays.length === 1
        ? '<nav><a href="#">Surveys</a></nav><button type="submit">Continue</button>'
        : choicePage);
    },
  });
  assert.equal(h.questionGroups.length, 1, 'must wait for fields, not accept the navigation/Continue shell');
  assert.deepEqual(delays, [250, 500]);
  assert.equal(reads, 3);
  assert.equal(h.harvestAttempts, 3);
  assert.equal(h.harvestReady, true);
  assert.ok(logs.some(line => line.includes('retry')));
  assert.ok(logs.some(line => line.includes('recovered')));
  assert.ok(logs.every(line => !line.includes('private')), 'diagnostic logs must not expose callback query strings');
});

test('exhausted prescreener shell reports diagnostics and never advances Continue', async () => {
  reads = 0;
  await page.setContent('<button type="submit" onclick="window.nextClicks++">Continue</button>');
  await page.evaluate(() => { window.nextClicks = 0; });
  const delays = [];
  const logs = [];
  const shellClient = { ...client, evaluate: async (expression, context) => ({
    ...await client.evaluate(expression, context),
    url: 'https://www.swagbucks.com/surveys/prescreener-v2',
  }) };
  const res = await runner.tryExecuteFastPath(0, { ...opts, bidi: shellClient,
    allowSubmit: true, sleepFn: async ms => delays.push(ms), logFn: line => logs.push(line),
  });
  assert.equal(res.handled, false);
  assert.equal(res.reason, 'page_not_questionnaire');
  assert.equal(res.harvestAttempts, undefined);
  assert.equal(res.diagnostics?.readyState, undefined);
  assert.equal(res.diagnostics?.candidateCount, undefined);
  assert.equal(res.diagnostics?.visibleCount, undefined);
  assert.equal(reads, 5);
  assert.deepEqual(delays, [250, 500, 1000, 2000]);
  assert.ok(logs.some(line => line.includes('exhausted')));
  assert.equal(await page.evaluate(() => window.nextClicks), 0);
});

for (const widget of ['radio', 'checkbox']) {
  test(`prescreener CSS-module ${widget} labels share a named group and question heading without a fieldset`, async () => {
    // Mirrors the read-only live prescreener DOM: hidden native inputs, visible
    // labels, a sibling heading, and hashed classes rather than question markers.
    const h = await load(`<style>input { opacity:0; width:0; height:0; } label { display:block; height:40px; }</style>
      <main class="content_content__T5hBU"><div><h3>Which shows have you watched?</h3></div>
      <div class="container_container__1AVrF">
        <label for="tracker"><input id="tracker" type="${widget}" name="question-121969">Tracker</label>
        <label for="fbi"><input id="fbi" type="${widget}" name="question-121969">FBI</label>
      </div></main>`);
    assert.equal(h.questionGroups.length, 1, 'each label must not become a separate question');
    assert.equal(h.questionGroups[0].title, 'Which shows have you watched?');
    assert.equal(h.questionGroups[0].semanticType, widget === 'radio' ? 'single_choice' : 'multi_choice');
    assert.deepEqual(h.questionGroups[0].options.map(o => o.id), ['tracker', 'fbi']);
    assert.equal(h.harvestAttempts, 1, 'populated forms must keep the single-evaluation fast path');
    assert.equal(h.diagnostics.labelFallbackCount, 2);
  });
}

test('BiDi harvest preserves option IDs and clicks the visible label of a hidden native input', async () => {
  await load(`<style>input { display:none; } label { display:block; width:240px; height:40px; }</style>
    <main id="prescreener"><h3>Choose an option</h3>
      <input id="alpha" name="q" type="checkbox"><label for="alpha">Alpha</label>
      <input id="beta" name="q" type="checkbox"><label for="beta">Beta</label>
    </main>`);
  // Firefox BiDi serializes duplicate objects as internalId-only references.
  // Encode inside the page so Playwright cannot erase object identity first.
  const bidiClient = { ...client, evaluate: async (expression, context) => {
    assert.equal(context, 'fixture');
    const remote = await page.evaluate(`(() => {
      const seen = new Map();
      function encode(value) {
        if (value === null) return { type:'null' };
        if (typeof value !== 'object') return { type:typeof value, value };
        if (seen.has(value)) return { type:Array.isArray(value) ? 'array' : 'object', internalId:seen.get(value) };
        const internalId = String(seen.size);
        seen.set(value, internalId);
        return Array.isArray(value) ? { type:'array', internalId, value:value.map(encode) }
          : { type:'object', internalId, value:Object.entries(value).map(([key, item]) => [key, encode(item)]) };
      }
      return encode(${expression});
    })()`);
    return decodeRemoteValue(remote);
  } };
  const h = await harvestControls(bidiClient, opts);
  const g = groupFor(h, 'multi_choice');
  assert.deepEqual(g.options.map(o => o.optionId), ['alpha', 'beta'], 'reference-only options must not lose their IDs');
  assert.equal(h.diagnostics.labelFallbackCount, 2);
  const hits = [];
  await page.exposeFunction('recordLabelHit', tag => hits.push(tag));
  await page.evaluate(() => document.addEventListener('click', event => {
    if (event.isTrusted) window.recordLabelHit(event.target.tagName);
  }, { once:true }));
  const result = await runner.executeTypedAnswer(bidiClient, g, { type:'set', optionIds:['alpha'] }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.equal(await page.isChecked('#alpha'), true);
  assert.deepEqual(hits, ['LABEL'], 'trusted pointer must land on the visible label, not the hidden input');
});

test('third-party redirect returning to dashboard is not a recovered questionnaire', async () => {
  await page.setContent('<main></main>');
  let attempts = 0;
  const logs = [];
  const delays = [];
  const redirectClient = { ...client, evaluate: async (expression, context) => {
    if (!expression.includes('visibleControls')) return client.evaluate(expression, context);
    const isDashboard = ++attempts >= 4;
    if (isDashboard) await page.setContent('<nav><a href="/surveys">Surveys</a></nav><button>Try This Survey</button>');
    return { ...await client.evaluate(expression, context), url: isDashboard
      ? 'https://www.swagbucks.com/surveys?return=private'
      : 'https://portal.prdgforward.com/r/fixture?callback=private' };
  } };
  const result = await runner.tryExecuteFastPath(0, { ...opts, bidi: redirectClient, allowSubmit: true,
    sleepFn: async ms => delays.push(ms), logFn: line => logs.push(line) });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'survey_returned_dashboard', 'dashboard navigation must not enter question answering');
  assert.equal(result.harvestAttempts, undefined);
  assert.deepEqual(delays, [250, 500, 1000], 'a terminal dashboard return must not consume another retry');
  assert.ok(logs.some(line => line.startsWith('[harvest] dashboard_return ')));
  assert.ok(!logs.some(line => line.startsWith('[harvest] recovered ')));
  assert.ok(logs.every(line => !line.includes('private')));
});

test('dashboard return during submit dwell cannot become a survey navigation click', async () => {
  runner.resetNextGuard();
  await page.setContent(`${checkboxPage}<button id="next" type="button">Next</button>`);
  let returned = false;
  let dashboardClicks = 0;
  const redirectClient = { ...client, evaluate: async (expression, context) => {
    const value = await client.evaluate(expression, context);
    return expression.includes('visibleControls') ? { ...value, url: returned
      ? 'https://www.swagbucks.com/surveys'
      : 'https://portal.prdgforward.com/r/fixture' } : value;
  } };
  const result = await runner.tryExecuteFastPath(0, { ...opts, bidi: redirectClient, allowSubmit: true,
    sleepFn: async ms => {
      if (ms !== 1500 || returned) return;
      returned = true;
      await page.setContent('<button id="continue" type="button">Continue</button>');
      await page.exposeFunction('recordDashboardClick', () => dashboardClicks++);
      await page.evaluate(() => document.querySelector('button').onclick = () => window.recordDashboardClick());
    },
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'next_not_advancing');
  assert.equal(result.questionsAnswered, 1);
  assert.equal(dashboardClicks, 1);
});

test('dashboard return after an answer is not reported as a verified survey page', async () => {
  await page.setContent(choicePage);
  let snapshots = 0;
  const redirectClient = { ...client, evaluate: async (expression, context) => {
    if (!expression.includes('visibleControls')) return client.evaluate(expression, context);
    const returned = ++snapshots >= 3; // initial, answer verification, post-answer refresh
    if (returned) await page.setContent('<a href="/surveys">Surveys</a>');
    return { ...await client.evaluate(expression, context), url: returned
      ? 'https://www.swagbucks.com/surveys'
      : 'https://portal.prdgforward.com/r/fixture' };
  } };
  const result = await runner.tryExecuteFastPath(0, { ...opts, bidi: redirectClient });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'survey_returned_dashboard');
  assert.equal(result.questionsAnswered, 1);
});

test('third-party host retries delayed native fields and can answer them without vision', async () => {
  await page.setContent('<main></main>');
  reads = 0;
  const delays = [];
  const portalClient = { ...client, evaluate: async (expression, context) => {
    const value = await client.evaluate(expression, context);
    return expression.includes('visibleControls')
      ? { ...value, url: 'https://portal.prdgforward.com/r/fixture?callback=private' } : value;
  } };
  const h = await harvestControls(portalClient, { ...opts, logFn: () => {}, sleepFn: async ms => {
    delays.push(ms);
    if (delays.length === 2) await page.setContent(choicePage);
  } });
  assert.equal(h.harvestReady, true);
  assert.equal(h.pageState, 'ready');
  assert.equal(h.harvestAttempts, 3);
  assert.equal(reads, 3);
  assert.deepEqual(delays, [250, 500]);
  assert.equal(h.questionGroups.length, 1);
  assert.equal(h.diagnostics.iframeCount, 0);
  const decision = evaluateControls(h.questionGroups[0]);
  const result = await runner.executeTypedAnswer(portalClient, h.questionGroups[0], decision.answer, opts);
  assert.equal(result.verified, true, result.reason);
});

test('persistently empty third-party host exhausts bounded retries without inventing controls', async () => {
  await page.setContent('<main></main>');
  const delays = [];
  const h = await harvestControls({ evaluate: async (expression, context) => ({
    ...await client.evaluate(expression, context), url: 'https://portal.prdgforward.com/r/fixture',
  }) }, { ...opts, logFn: () => {}, sleepFn: async ms => delays.push(ms) });
  assert.equal(h.harvestReady, false);
  assert.equal(h.pageState, 'unready');
  assert.equal(h.harvestAttempts, 5);
  assert.equal(h.totalCount, 0);
  assert.equal(h.questionGroups.length, 0);
  assert.equal(h.diagnostics.candidateCount, 0);
  assert.equal(h.diagnostics.iframeCount, 0);
  assert.deepEqual(delays, [250, 500, 1000, 2000]);
});

test('interstitial start page on third-party host advances via next button click', async () => {
  await page.setContent('<main><h1>Welcome</h1><a class="btn" href="#">Start!</a></main>');
  let clicked = false;
  const portalClient = {
    ...client,
    bidi: async (cmd, args) => {
      if (cmd === 'input.performActions') clicked = true;
      return client.bidi(cmd, args);
    },
    evaluate: async (expression, context) => {
      const val = await client.evaluate(expression, context);
      return expression.includes('visibleControls')
        ? { ...val, url: 'https://dkr1.ssisurveys.com/projects/rex?execution=e1s1' }
        : val;
    }
  };
  const result = await runner.tryExecuteFastPath(0, { ...opts, bidi: portalClient, sleepFn: async () => {} });
  assert.equal(result.handled, true);
  assert.equal(result.action, 'interstitial_advance');
  assert.equal(result.optionClicked, 'Start!');
  assert.equal(result.nextClicked, true);
  assert.equal(clicked, true);
});

test('generated harvester compiles', () => {assert.doesNotThrow(()=>new Function(getHarvestScript()));});

test('account layout and feedback ID allow Next while a challenge prevents input',async()=>{
  await page.setContent('<div class="account"><button id="feedback">Next</button></div>');
  const snapshot=await page.evaluate(getHarvestScript());
  assert.ok(snapshot.controls.find(c=>c.label==='Next').isSubmitOrNext);
  await page.setContent('<h1>Verify you are human</h1><button onclick="document.title=1">Next</button>');
  const blocked=await harvestControls(client,opts);
  assert.equal(blocked.harvestAttempts,1);
  assert.match(blocked.bodyText,/human/);
  assert.notEqual(await page.title(),'1');
});

test('required textarea and invalid field prevent navigation until valid',async()=>{
  await load('<textarea required id="essay"></textarea><button>Next</button>');
  const guard=()=>runner.guardNextClick(client,opts);
  assert.equal((await guard()).allow,false);
  const h=await harvestControls(client,opts);
  await runner.executeTypedAnswer(client,h.questionGroups[0],{type:'text',value:'Synthetic text'},opts);
  assert.equal(await page.inputValue('#essay'),'Synthetic text');
  await page.evaluate(()=>document.querySelector('textarea').setCustomValidity("Rejected"));
  assert.equal((await guard()).allow,false);
  await page.evaluate(()=>document.querySelector('textarea').setCustomValidity(""));
  assert.equal((await guard()).allow,true);
});

test("a named checkbox list outside a form stays one question with its own Next",async()=>{
  await page.setContent(`<div><p>Which colours? Select all that apply.</p><div>
    <label><input name="colours" type="checkbox">Blue</label>
    <label><input name="colours" type="checkbox">Green</label>
    </div></div><button disabled>Next</button>
    <button style="position:fixed;left:400px;top:10px">Start now</button>
    <div style="position:fixed;left:400px;top:10px;width:200px;height:90px"></div><button>Chat</button>`);
  const result=await harvestControls(client,opts);
  assert.equal(result.questionGroups.length,1);
  assert.equal(result.questionGroups[0].options.length,2);
  assert.match(result.questionGroups[0].title,/Which colours/);
  assert.equal(result.nextButton.label,"Next");
  assert.equal(result.nextButton.disabled,true);
});

test("carousel groups and decorative radio copies aren't extra answers",async()=>{
  await page.setContent(`<ul><li role="group"><a href="/survey-click/v2" class="survey-card-content_surveyCardLink__123">Survey Link</a><button></button></li></ul>
    <p>Choose a shape</p><div>
    <label><div><input type="radio" name="shape"><div role="radio"></div></div>Circle</label>
    <label><div><input type="radio" name="shape"><div role="radio"></div></div>Square</label></div>`);
  const result=await harvestControls(client,opts);
  assert.equal(result.questionGroups.length,1);
  assert.equal(result.questionGroups[0].options.length,2);
});

test("a radiogroup wraps a question without becoming an answer itself",async()=>{
  await page.setContent(`<div role="radiogroup" aria-label="Shape"><label><input type="radio" name="shape">Circle</label><label><input type="radio" name="shape">Square</label></div>`);
  const result=await harvestControls(client,opts);
  assert.equal(result.questionGroups.length,1);
  assert.equal(result.questionGroups[0].options.length,2);
});

test('unfamiliar controls retain row context and recheck viewport targets', async () => {
  const { interactionPoint } = await import('../scripts/adaptive_harvest.mjs');
  const row = (name, value) => `<section>${name}<div><input type="text" hidden value="${value}">
    <div><span>1</span><span>2</span></div></div></section>`;
  await page.setContent(`<style>span{display:inline-block;padding:20px;cursor:pointer}section{height:120vh}</style>
    ${row('First statement','2')}${row('Second statement','private-value')}`);
  assert.ok(!(await page.evaluate(getHarvestScript())).controls.some(c=>c.adaptive));
  const controls = (await page.evaluate(getHarvestScript({explore:true}))).controls.filter(c=>c.adaptive);
  assert.deepEqual(controls.map(c=>c.selected), [false,true,false,false]);
  assert.ok(!JSON.stringify(controls).includes('private-value'));
  assert.match(controls[1].context,/First statement/);
  const last = controls.at(-1);
  assert.match(last.context,/Second statement/);
  assert.equal(last.onScreen,false);
  const locate = () => page.evaluate(`(${interactionPoint})(${JSON.stringify(last.selector)}, "2")`);
  assert.ok(await locate());
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend','<aside style="position:fixed;inset:0"></aside>'));
  assert.equal(await locate(),null);
});

test('adaptive harvester detects visual-style-only selection outliers without false positives on varied styles', async () => {
  await page.setContent(`
    <style>
      .row { display:flex; gap:8px; margin:8px 0; }
      .opt { padding:10px 14px; cursor:pointer; background:rgb(240,240,240); color:rgb(17,17,17); border:1px solid rgb(204,204,204); }
      .opt.hit { background:rgb(17,34,51); color:rgb(255,255,255); border:2px solid rgb(0,85,170); }
      .rainbow { padding:10px; cursor:pointer; }
    </style>
    <div id="grid">
      <div><p>Row one statement</p><div class="row"><div class="opt">1</div><div class="opt">2</div><div class="opt">3</div><div class="opt hit">4</div></div></div>
      <div><p>Row two statement</p><div class="row"><div class="opt">1</div><div class="opt hit">2</div><div class="opt">3</div><div class="opt">4</div></div></div>
      <div><p>Row three statement</p><div class="row"><div class="opt">1</div><div class="opt">2</div><div class="opt">3</div><div class="opt">4</div></div></div>
    </div>
    <div class="row" id="rainbow">
      <div class="rainbow" style="background:rgb(200,40,40)">Red</div>
      <div class="rainbow" style="background:rgb(40,160,40)">Green</div>
      <div class="rainbow" style="background:rgb(40,40,200)">Blue</div>
      <div class="rainbow" style="background:rgb(200,180,40)">Yellow</div>
    </div>
  `);
  const controls = (await page.evaluate(getHarvestScript({ explore: true }))).controls.filter(c => c.adaptive);
  const grid = controls.slice(0, 12);
  assert.deepEqual(
    grid.map(c => c.selected),
    [false, false, false, true, false, true, false, false, false, false, false, false],
  );
  const rainbow = controls.slice(12);
  assert.deepEqual(rainbow.map(c => c.selected), [false, false, false, false]);
});

test('adaptive harvester collects >100 candidates, scroll state, and composite clickable boxes', async () => {
  const { interactionPoint } = await import('../scripts/adaptive_harvest.mjs');
  const rows = Array.from({ length: 26 }, (_, r) =>
    `<section>Row ${r + 1}<div style="display:flex;gap:4px">${Array.from({ length: 5 }, (_, c) => `<span style="cursor:pointer;padding:6px">${c + 1}</span>`).join('')}</div></section>`
  ).join('');
  await page.setContent(`
    <div id="scroller" style="height:200px;overflow-y:auto">${rows}</div>
    <div id="comp" style="cursor:pointer;display:inline-block;padding:12px"><span>Confirm Tile</span></div>
  `);
  await page.evaluate(() => { document.getElementById('scroller').scrollTop = 75; });
  const harvested = await page.evaluate(getHarvestScript({ explore: true }));
  const adaptive = harvested.controls.filter(c => c.adaptive);
  assert.ok(adaptive.length >= 131, `expected >=131 adaptive controls, got ${adaptive.length}`);
  const tile = adaptive.find(c => c.label === 'Confirm Tile');
  assert.ok(tile, 'expected composite container candidate');
  assert.ok(Array.isArray(harvested.scroll?.containers) && harvested.scroll.containers.some(s => s > 0));
  const locateTile = () => page.evaluate(`(${interactionPoint})(${JSON.stringify(tile.selector)}, "Confirm Tile")`);
  assert.ok(await locateTile());
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>'));
  assert.equal(await locateTile(), null);
});

test('numeric answers coerce finite numeric strings and still reject non-numeric values', () => {
  const group = { questionGroupId: 'g1', semanticType: 'numeric', validationConstraints: {} };
  const asString = { type: 'number', value: '4' };
  assert.equal(validateTypedAnswer(group, asString), null);
  assert.equal(asString.value, 4, 'string value must be coerced to a number');
  const asText = { type: 'text', value: '4' };
  assert.equal(validateTypedAnswer(group, asText), null);
  assert.equal(asText.type, 'number');
  assert.equal(asText.value, 4);
  const words = { type: 'number', value: 'four' };
  assert.equal(validateTypedAnswer(group, words), 'invalid_numeric_answer');
  const empty = { type: 'number', value: '  ' };
  assert.equal(validateTypedAnswer(group, empty), 'invalid_numeric_answer');
  const wrongType = { type: 'single', optionId: 'o1' };
  assert.equal(validateTypedAnswer(group, wrongType), 'invalid_numeric_answer');
});

test('harvester extracts container copy for stretched-link survey cards with empty anchors', async () => {
  const { findDashboardAction } = await import('../scripts/dashboard_launcher.mjs');
  await page.setContent(`
    <header style="height:80px">Surveys</header>
    <ul style="list-style:none">
      <li>
        <div style="position:relative;width:280px;height:90px">
          <div><p>12 min</p><p>85 SB</p></div>
          <a aria-label="Take survey" href="/survey-click/v2?projectid=99" style="position:absolute;inset:0;display:flex"></a>
        </div>
      </li>
      <li>
        <div style="position:relative;width:280px;height:90px">
          <div><p>1 min</p><p>2 SB Complete your profile</p></div>
          <a aria-label="Take survey" href="/survey-click/v2?projectid=1" style="position:absolute;inset:0;display:flex"></a>
        </div>
      </li>
    </ul>
  `);
  const harvested = await page.evaluate(getHarvestScript());
  const links = harvested.controls.filter(c => c.tag === 'a');
  assert.equal(links.length, 2);
  assert.equal(links[0].label, 'Take survey');
  assert.match(links[0].cardText, /12 min/);
  assert.match(links[0].cardText, /85 SB/);
  const chosen = findDashboardAction(harvested.controls);
  assert.equal(chosen?.type, 'survey_card');
  assert.match(chosen?.label || '', /85 SB/);
  assert.equal(chosen.target, links[0]);
  assert.equal(findDashboardAction([links[1]]), null);
});

test('typed binary choice measures an offscreen label child when the label has no box', async () => {
  const h = await load(`<fieldset><legend>Choose Yes or No</legend>
    <div><input hidden id="a:yes" name="pick" type="radio">
      <label for="a:yes" style="display:contents"><span style="display:block;width:120px;padding:12px">Yes</span></label></div>
    <div><input hidden id="no" name="pick" type="radio"><label for="no">No</label></div>
  </fieldset>`);
  const group = groupFor(h, 'single_choice');
  const yes = group.options.find(o => o.optionId === 'a:yes');
  Object.assign(yes, { selector:'#stale', x:null, y:null });
  await page.evaluate(() => {
    document.querySelector('fieldset').style.marginTop = '180vh';
    window.hits = [];
    document.onpointerdown = e => window.hits.push(e.target.textContent);
  });
  const result = await runner.executeTypedAnswer(client, group, { type:'single', optionId:yes.optionId }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.deepEqual(await page.evaluate(() => window.hits), ['Yes']);
  assert.equal(await page.isChecked('#no'), false);
});

test('a hidden choice cannot use stale coordinates over another visible label', async () => {
  const h = await load(choicePage);
  const group = groupFor(h, 'single_choice');
  const [first, second] = group.options;
  Object.assign(first, { x:second.x, y:second.y, selector:'#stale' });
  await page.evaluate(() => {
    document.querySelector('#male').closest('label').style.display = 'none';
    window.hits = [];
    document.onpointerdown = e => window.hits.push(e.target.id);
  });
  const result = await runner.executeTypedAnswer(client, group, { type:'single', optionId:first.optionId }, opts);
  assert.equal(result.verified, false);
  assert.equal(result.reason, 'option_target_not_visible');
  assert.deepEqual(await page.evaluate(() => window.hits), []);
});

test('a known hidden input can use a guarded point on its boxless label', async () => {
  const h = await load(`<style>label::before { content:"Yes"; display:block; width:120px; padding:12px; }</style>
    <fieldset><legend>Pick a value</legend><div>
      <input id="pick" type="checkbox" hidden><label for="pick" style="display:contents"></label>
    </div></fieldset>`);
  const group = groupFor(h, 'multi_choice');
  const labelPoint = await page.locator('fieldset div').boundingBox();
  Object.assign(group.options[0], { selector:'#gone', x:labelPoint.x + 15, y:labelPoint.y + 15 });
  const logs = [];
  const result = await runner.executeTypedAnswer(client, group, { type:'set', optionIds:['pick'] },
    { ...opts, logFn:line => logs.push(line) });
  assert.equal(result.verified, true, result.reason);
  assert.ok(logs.some(line => line.includes('coordinate_fallback') && line.includes('"idFound":true')));
});

test('stretched informational controls do not steal forward navigation from Next', async () => {
  for (const tag of ['button', 'a']) {
    const h = await load(`<main>
      <div style="position:relative;width:220px;height:80px">
        <p>Continue reading</p>
        <${tag} aria-label="More information" style="position:absolute;inset:0"></${tag}>
      </div>
      <button id="real">Next</button>
    </main>`);
    assert.equal(h.nextButton?.selector, '#real');
    const info = h.controls.find(c => c.label === 'More information');
    assert.ok(info);
    assert.equal(info.isSubmitOrNext, false);
  }
});

test('binary choice clicks the button around its hidden label instead of the HTML probe', async () => {
  const h = await load(`<fieldset><legend>Choose Yes or No</legend>
    <div><input type="radio" hidden name="pick" id="ans737.1.4">
      <button type="button" id="yesButton" style="width:160px;height:48px"
        onclick="document.getElementById('ans737.1.4').click()">Yes<span><label hidden for="ans737.1.4">Yes</label></span></button></div>
    <div><input type="radio" hidden name="pick" id="other">
      <button type="button" onclick="document.getElementById('other').click()">No<label hidden for="other">No</label></button></div>
  </fieldset>`);
  const group = groupFor(h, 'single_choice');
  const option = group.options.find(o => o.optionId === 'ans737.1.4');
  Object.assign(option, { selector:'#stale', x:1, y:1 });
  const probe = await page.evaluate(({ optionId, selector, x, y }) => {
    window.hits = [];
    document.onpointerdown = e => window.hits.push([e.target.id, e.clientX, e.clientY]);
    return {
      idFound: !!document.getElementById(optionId),
      selectorMatches: document.querySelectorAll(selector).length,
      labelMatches: document.querySelectorAll('label[for="' + optionId + '"]').length,
      coordinateHit: document.elementFromPoint(x, y)?.tagName,
      inFrame: window !== window.top, iframeCount: document.querySelectorAll('iframe').length,
    };
  }, option);
  assert.deepEqual(probe, { idFound:true, selectorMatches:0, labelMatches:1, coordinateHit:'HTML', inFrame:false, iframeCount:0 });
  const box = await page.locator('#yesButton').boundingBox();
  const result = await runner.executeTypedAnswer(client, group, { type:'single', optionId:option.optionId }, opts);
  assert.equal(result.verified, true, result.reason);
  assert.deepEqual(await page.evaluate(() => window.hits),
    [['yesButton', Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)]]);
  assert.equal(await page.isChecked('#other'), false);
});

test('label ancestor fallback refuses covered, disabled, shared and submit buttons', async () => {
  for (const variant of ['covered', 'disabled', 'shared', 'submit']) {
    const h = await load(`<form><fieldset><legend>Choose Yes or No</legend>
      <div style="position:relative">
        <input type="radio" hidden name="pick" id="yes">
        <button type="${variant === 'submit' ? 'submit' : 'button'}" ${variant === 'disabled' ? 'disabled' : ''}>
          Yes<label hidden for="yes">Yes</label>
          ${variant === 'shared' ? '<label hidden for="no">No</label>' : ''}
        </button>
        ${variant === 'covered' ? '<span style="position:absolute;inset:0">Overlay</span>' : ''}
      </div>
      <div><input type="radio" hidden name="pick" id="no"><label for="no">No</label></div>
    </fieldset></form>`);
    const group = groupFor(h, 'single_choice');
    await page.evaluate(() => {
      window.hits = [];
      document.onpointerdown = e => window.hits.push(e.target.tagName);
      document.onsubmit = e => e.preventDefault();
    });
    const result = await runner.executeTypedAnswer(client, group, {type:'single', optionId:'yes'}, { ...opts, logFn:() => {} });
    assert.equal(result.verified, false, variant);
    assert.deepEqual(await page.evaluate(() => window.hits), [], variant);
  }
});

test('scrolling a choice under a stationary pointer does not answer it', async () => {
  await page.setContent(`<style>body{margin:0;height:2200px}section{padding-top:200px}
    span{display:inline-block;width:100px;height:50px;cursor:pointer;background:white}
    span:hover,.chosen{background:blue}</style>
    <section><span>A</span><span>B</span><span>C</span></section>`);
  const selections = async () => (await page.evaluate(getHarvestScript({ explore:true })))
    .controls.filter(c => c.adaptive && c.selected).map(c => c.label);
  await page.mouse.move(140, 25);
  assert.deepEqual(await selections(), []);
  await page.evaluate(() => scrollTo(0, 200));
  await page.waitForSelector('span:nth-child(2):hover', { timeout:2000 });
  assert.deepEqual(await selections(), []);
  await page.mouse.move(510, 310);
  assert.deepEqual(await selections(), []);
  await page.locator('span').first().evaluate(el => el.classList.add('chosen'));
  assert.deepEqual(await selections(), ['A']);
});

test('a fading hover highlight is not selection evidence after pointer departure', async () => {
  await page.setContent(`<!doctype html><style>
    span { display:inline-block; padding:20px; cursor:pointer; background:white; transition:background-color 10s }
    span:hover { background:blue; transition:none }
    </style><section><span>A</span><span>B</span><span>C</span></section>`);
  await page.locator('span').first().hover();
  await page.mouse.move(500, 500);
  await page.waitForFunction(() => document.querySelector('span').getAnimations().length > 0, null, { timeout:2000 });
  const { controls } = await page.evaluate(getHarvestScript({ explore:true }));
  assert.deepEqual(controls.filter(c => c.adaptive && c.selected).map(c => c.label), []);
});
