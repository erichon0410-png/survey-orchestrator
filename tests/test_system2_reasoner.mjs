import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasonPageAction, executePlan } from '../scripts/system2_reasoner.mjs';

test('reasonPageAction returns null if no apiKey provided', async () => {
  const plan = await reasonPageAction({
    screenshot: Buffer.from('fake-png'),
    apiKey: '',
  });
  assert.equal(plan, null);
});

test('reasonPageAction returns null if no screenshot provided', async () => {
  const plan = await reasonPageAction({
    screenshot: null,
    apiKey: 'mock-key',
  });
  assert.equal(plan, null);
});

test('reasonPageAction parses valid markdown-wrapped JSON response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          content: '```json\n{\n  "understanding": "Consent page",\n  "question_type": "consent",\n  "actions": [\n    { "action": "click", "target_id": "btn_agree", "target_description": "Agree button" }\n  ],\n  "should_advance": true\n}\n```'
        }
      }]
    })
  });

  try {
    const plan = await reasonPageAction({
      screenshot: Buffer.from('fake-png'),
      apiKey: 'mock-key',
      models: ['mock/model'],
    });
    assert.ok(plan);
    assert.equal(plan.understanding, 'Consent page');
    assert.equal(plan.question_type, 'consent');
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].action, 'click');
    assert.equal(plan.actions[0].target_id, 'btn_agree');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reasonPageAction tries next model on HTTP error', async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = async (url, opts) => {
    callCount++;
    if (callCount === 1) {
      return { ok: false, status: 429, text: async () => 'Rate limit' };
    }
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              understanding: 'Verification code',
              question_type: 'verification',
              actions: [{ action: 'type', target_id: 'code_box', value: '12345' }],
              should_advance: true
            })
          }
        }]
      })
    };
  };

  try {
    const plan = await reasonPageAction({
      screenshot: Buffer.from('fake-png'),
      apiKey: 'mock-key',
      models: ['model1', 'model2'],
    });
    assert.ok(plan);
    assert.equal(callCount, 2);
    assert.equal(plan.model, 'model2');
    assert.equal(plan.actions[0].value, '12345');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('executePlan returns empty_plan on invalid plan input', async () => {
  const res = await executePlan(null, null, null);
  assert.equal(res.success, false);
  assert.equal(res.reason, 'empty_plan');
});

test('executePlan dispatches click, type, and advance via bidi evaluation', async () => {
  const evaluations = [];
  const mockBidi = {
    evaluate: async (code) => {
      evaluations.push(code);
      if (code.includes('type')) return { found: true };
      if (code.includes('click')) return { found: true };
      return { clicked: true };
    }
  };

  const plan = {
    actions: [
      { action: 'type', target_id: 'input_field', value: 'Hello' },
      { action: 'click', target_id: 'radio_btn' }
    ],
    should_advance: true
  };

  const res = await executePlan(mockBidi, 'ctx-1', plan);
  assert.equal(res.success, true);
  assert.equal(res.executed.length, 2);
  assert.ok(evaluations.length >= 3);
});

test('executePlan falls back to native bidi pointer click when DOM element not found but coordinate provided', async () => {
  const pointerClicks = [];
  const mockBidi = {
    evaluate: async (code) => {
      if (code.includes('window.innerWidth')) return { w: 1000, h: 800 };
      if (code.includes('elementFromPoint')) return { found: false };
      return { clicked: true };
    },
    click: async (x, y) => {
      pointerClicks.push({ x, y });
    }
  };

  const plan = {
    actions: [
      { action: 'click', target_id: null, target_description: 'Rating card 5', coordinate: [0.5, 0.7] }
    ],
    should_advance: false
  };

  const res = await executePlan(mockBidi, 'ctx-1', plan);
  assert.equal(res.success, true);
  assert.equal(pointerClicks.length, 1);
  assert.equal(pointerClicks[0].x, 500);
  assert.equal(pointerClicks[0].y, 560);
});
