import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { BidiClient } from '../scripts/bidi_control.mjs';
import { remoteValue } from './bidi_transport_fixture.mjs';
import { tryExecuteFastPath, resetNextGuard } from '../scripts/system1_runner.mjs';

describe('runner multi-context wiring', () => {
  it('passes sourceContextId to click resolution, actions, verification and fresh submission', async () => {
    const { resolveTarget } = await import('../scripts/typed_control_runner.mjs');
    const control = { id: 'opt1', label: 'A', sourceContextId: 'frame-1', x: 100, y: 200 };
    assert.equal((await resolveTarget(control, { contextId: 'root' })).contextId, 'frame-1');
    assert.equal((await resolveTarget({ id: 'legacy' }, { contextId: 'root' })).contextId, 'root');

    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const choice = '<fieldset id="same-question"><legend>Choose a constellation</legend><label><input id="same-option" type="checkbox" name="same">Orion</label></fieldset>';
      await context.route('https://**/*', route => {
        const host = new URL(route.request().url()).hostname;
        const body = host === 'host.test' ? '<iframe src="https://one.test/q" style="width:700px;height:150px"></iframe><iframe src="https://two.test/q" style="width:700px;height:380px"></iframe>'
          : host === 'one.test' ? choice
          : host === 'two.test' ? `${choice}<label>Gender<select id="gender"><option value="">Choose</option><option value="f">Female</option><option value="m">Male</option></select></label><iframe src="https://nested.test/q" style="width:650px;height:110px"></iframe><button id="next" onclick="window.submitted=true; document.body.innerHTML='<h1>Completed questionnaire</h1>'">Next</button>`
          : host === 'nested.test' ? '<label>Age<input id="age" type="number" min="18" max="100"></label>'
          : choice;
        return route.fulfill({ contentType: 'text/html', body });
      });
      const page = await context.newPage();
      await page.goto('https://host.test/survey');
      const other = await context.newPage();
      await other.goto('https://unrelated.test/q');
      const frames = { root: page.mainFrame(), 'frame-1': page.frames().find(f => f.url().includes('one.test')),
        'frame-2': page.frames().find(f => f.url().includes('two.test')),
        nested: page.frames().find(f => f.url().includes('nested.test')), unrelated: other.mainFrame() };
      const commands = [];
      const bidi = new BidiClient();
      // Use the real getTree/evaluate/pointer encoder and RemoteValue decoder,
      // dispatching only into isolated offline fixture documents, never the fleet.
      bidi.bidi = async (method, params) => {
        commands.push({ method, params });
        if (method === 'browsingContext.getTree') return { result: { contexts: [
          // The runner enumerates from the selected tab's top-level root.
          // Keep the unrelated tab visible to verify it is never harvested.
          { context: 'root', url: page.url(), children: [
            { context: 'frame-1', url: frames['frame-1'].url(), children: [] },
            { context: 'frame-2', url: frames['frame-2'].url(), children: [
              { context: 'nested', url: frames.nested.url(), children: [] },
            ] },
          ] },
          { context: 'unrelated', url: other.url(), children: [] },
        ] } };
        const id = params.target?.context ?? params.context;
        assert.equal(typeof id, 'string', 'native BiDi target context must be a string');
        assert.notEqual(id, 'unrelated', 'never inspect or act in another tab');
        const frame = frames[id];
        assert.ok(frame, `unknown fixture context ${id}`);
        if (method === 'script.evaluate') {
          const value = await frame.evaluate(params.expression);
          return { result: { type: 'success', result: remoteValue(value) } };
        }
        if (method === 'browsingContext.activate') return { result: {} };
        assert.equal(method, 'input.performActions');
        for (const source of params.actions) for (const action of source.actions) {
          if (action.type === 'pointerMove') {
            const box = frame === page.mainFrame() ? { x: 0, y: 0 } : await (await frame.frameElement()).boundingBox();
            await page.mouse.move(box.x + action.x, box.y + action.y);
          } else if (action.type === 'pointerDown') await page.mouse.down();
          else if (action.type === 'pointerUp') await page.mouse.up();
          else assert.fail(`unexpected action ${action.type}`);
        }
        return { result: {} };
      };
      resetNextGuard();
      const result = await tryExecuteFastPath(0, { bidi, context: 'root', allowSubmit: true,
        useNeuralLaya: false, sleepFn: async () => {}, stepDelayMs: 0, dwellMs: 0,
        holdMs: 0, settleMs: 0, jitterFactor: 0, logFn: () => {} });
      assert.equal(result.handled, true, JSON.stringify(result));
      assert.equal(result.questionsAnswered, 4, 'both same-ID groups, select and nested numeric input must be answered');
      assert.equal(result.nextAdvanced, true, 'verify submission in the Next button source frame');
      assert.equal(await frames['frame-1'].evaluate(() => document.querySelector('input').checked), true);
      assert.equal(await frames['frame-2'].evaluate(() => window.submitted), true);
      assert.equal(await other.evaluate(() => document.querySelector('input').checked), false);
      const harvestIds = new Set(commands.filter(c => c.params.expression?.includes('visibleControls')).map(c => c.params.target.context));
      assert.deepEqual([...harvestIds].sort(), ['frame-1', 'frame-2', 'nested', 'root']);
      const clicks = commands.filter(c => c.method === 'input.performActions' && c.params.actions.some(s => s.actions.some(a => a.type === 'pointerDown')));
      assert.deepEqual(clicks.map(c => c.params.context), ['frame-1', 'frame-2', 'frame-2']);
      const scans = commands.filter(c => c.params.expression?.includes('const errSel'));
      assert.ok(scans.length >= 2);
      assert.ok(scans.every(c => c.params.target.context === 'frame-2'));
    } finally {
      await browser.close();
    }
  });
});
