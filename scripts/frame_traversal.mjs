// Universal browsing-context enumeration. Accept native BiDi getTree nodes and
// normalized flat targets without changing the transport's public contract.
const SKIP_URLS = /^(about:blank|chrome:|moz-extension:|data:)/i;
const CONTENT_TYPES = new Set(['tab', 'page', 'iframe', 'out_of_process']);

/** Return the active root first, followed by its content frames in tree order.
 * Flat targets without parent metadata are assumed to belong to the active tab.
 * @param {{targets: Array, rootContextId: string}} options
 * @returns {Promise<Array<{contextId: string, url: string, type: string}>>}
 */
export async function enumerateContexts({ targets, rootContextId }) {
  const flat = [];
  const flatten = (nodes, parent) => {
    for (const node of nodes || []) {
      const contextId = node.contextId ?? node.context;
      const parentId = node.parent ?? parent;
      flat.push({ contextId, url: node.url,
        type: node.type === 'page' ? 'tab' : (node.type || (parentId != null ? 'iframe' : 'tab')),
        parentId });
      flatten(node.children, contextId);
    }
  };
  flatten(targets, undefined);
  const root = flat.find(node => node.contextId === rootContextId);
  if (!root) return [];
  const byId = new Map(flat.map(node => [node.contextId, node]));
  const belongsToRoot = node => {
    const seen = new Set();
    while (node && !seen.has(node.contextId)) {
      if (node.contextId === rootContextId) return true;
      seen.add(node.contextId);
      if (node.parentId == null) return node.type === 'iframe' || node.type === 'out_of_process';
      node = byId.get(node.parentId);
    }
    return false;
  };
  const seen = new Set();
  return [root, ...flat.filter(node => node !== root)]
    // Keep the explicitly selected root even during an about:blank redirect;
    // URL/type filtering applies to descendants, not the caller's active root.
    .filter(node => (node === root || (node.contextId && node.url && !SKIP_URLS.test(node.url)
      && CONTENT_TYPES.has(node.type) && belongsToRoot(node)))
      && !seen.has(node.contextId) && seen.add(node.contextId))
    .map(({ contextId, url, type }) => ({ contextId, url, type }));
}
