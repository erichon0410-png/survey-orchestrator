import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getHarvestScript, harvestMultiContext } from '../scripts/harvest_controls.mjs';

describe('harvestMultiContext', () => {
  it('merges controls from top document and iframe contexts with diagnostic counts', async () => {
    const calls = [];
    const contexts = [
      { contextId: 'root', url: 'https://host.com', type: 'tab' },
      { contextId: 'frame-1', url: 'https://provider.com/q', type: 'iframe' },
    ];
    const result = await harvestMultiContext({ contexts, evaluate: async (expr, contextId) => {
      assert.equal(expr, getHarvestScript());
      calls.push(contextId);
      return { url: contexts.find(c => c.contextId === contextId).url, question: contextId,
        controls: [{ id: 'q1', label: contextId }],
        diagnostics: { readyState: 'complete', candidateCount: 2, nativeFieldCount: 1, iframeCount: contextId === 'root' ? 1 : 0, visibleCount: 1 } };
    } });
    assert.deepEqual(calls, ['root', 'frame-1']);
    assert.deepEqual(result.controls.map(c => c.sourceContextId), calls);
    assert.equal(result.url, 'https://host.com');
    assert.equal(result.diagnostics.candidateCount, 4);
    assert.equal(result.diagnostics.nativeFieldCount, 2);
    assert.equal(result.diagnostics.iframeCount, 1);
    assert.equal(result.diagnostics.visibleCount, 2);
    assert.equal(result.diagnostics.contextCount, 2);
    assert.deepEqual(result.diagnostics.failedContexts, []);
  });

  it('returns empty controls when all contexts yield nothing and skips closed contexts', async () => {
    const contexts = [{ contextId: 'closed' }, { contextId: 'empty' }];
    const result = await harvestMultiContext({ contexts, evaluate: async (expr, id) => {
      if (id === 'closed') throw new Error('no such frame: browsing context closed');
      return { controls: [], diagnostics: { candidateCount: 0, readyState: 'interactive' } };
    } });
    assert.deepEqual(result.controls, []);
    assert.equal(result.diagnostics.contextCount, 2);
    assert.deepEqual(result.diagnostics.failedContexts, [{ contextId: 'closed', reason: 'context_closed' }]);
    assert.equal(result.diagnostics.readyState, 'interactive');
    assert.deepEqual((await harvestMultiContext({ contexts: [], evaluate: () => assert.fail('no contexts') })).controls, []);
  });

  it('tags controls and nested typed groups with sourceContextId for click routing', async () => {
    const option = { optionId: 'opt1', label: 'A' };
    const snapshot = { controls: [option], consentCheckboxes: [option],
      questionGroups: [{ questionGroupId: 'q1', options: [option], control: option,
        rows: [{ rowId: 'row1', options: [option] }] }], diagnostics: { candidateCount: 1 } };
    const result = await harvestMultiContext({ contexts: [{ contextId: 'root' }, { contextId: 'f1' }],
      evaluate: async () => snapshot });
    assert.deepEqual(result.controls.map(c => c.sourceContextId), ['root', 'f1']);
    for (const [index, id] of ['root', 'f1'].entries()) {
      const group = result.questionGroups[index];
      for (const control of [group, group.options[0], group.control, group.rows[0], group.rows[0].options[0], result.consentCheckboxes[index]]) {
        assert.equal(control.sourceContextId, id);
      }
    }
    assert.equal(option.sourceContextId, undefined, 'do not overwrite shared caller snapshots');
  });
});
