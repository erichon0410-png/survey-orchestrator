import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { enumerateContexts } from '../scripts/frame_traversal.mjs';

describe('frame_traversal', () => {
  it('returns root context when no iframes exist', async () => {
    const targets = [{ contextId: 'root-1', url: 'https://example.com/survey', type: 'tab' }];
    assert.deepEqual(await enumerateContexts({ targets, rootContextId: 'root-1' }), targets);
  });

  it('returns nested iframe contexts, root first, without harvesting another tab', async () => {
    const root = { contextId: 'root-1', url: 'https://host.com/survey', type: 'tab' };
    const frame = { contextId: 'frame-2', url: 'https://provider.com/q', type: 'iframe' };
    const nested = { contextId: 'frame-3', url: 'https://other-provider.com/q', type: 'out_of_process' };
    const targets = [frame, root, nested, { contextId: 'other-tab', url: 'https://other.com', type: 'tab' }];
    assert.deepEqual(await enumerateContexts({ targets, rootContextId: 'root-1' }), [root, frame, nested]);
    // Native BidiClient.targets() returns getTree nodes, not flat contextId records.
    const tree = [
      { context: 'other-tab', url: 'https://other.com', children: [{ context: 'other-frame', url: 'https://other.com/q' }] },
      { context: 'root-1', url: root.url, children: [
        { context: 'frame-2', url: frame.url, children: [{ context: 'frame-3', url: nested.url, children: [] }] },
      ] },
    ];
    assert.deepEqual(await enumerateContexts({ targets: tree, rootContextId: 'root-1' }), [root, frame, { ...nested, type: 'iframe' }]);
  });

  it('filters about:blank, chrome://, moz-extension:// and data: contexts', async () => {
    const root = { contextId: 'root-1', url: 'https://host.com/survey', type: 'tab' };
    const targets = [root, ...['about:blank', 'chrome://extensions/', 'moz-extension://abc/', 'data:text/html,question'].map((url, i) => ({ contextId: `skip-${i}`, url, type: 'iframe' }))];
    assert.deepEqual(await enumerateContexts({ targets, rootContextId: 'root-1' }), [root]);
    const blankRoot = { contextId: 'new-tab', url: 'about:blank', type: 'tab' };
    assert.deepEqual(await enumerateContexts({ targets: [blankRoot], rootContextId: 'new-tab' }), [blankRoot], 'retain the selected root during transient navigation, as required by the plan');
  });
});
