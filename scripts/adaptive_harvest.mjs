// DOM-mutation-aware harvest readiness. Replaces fixed-delay retries.

export function getSettledScript() {
  return `(() => {
    if (window.__mutationObserver) window.__mutationObserver.disconnect();
    let lastMutation = Date.now();
    const observer = new MutationObserver(() => { lastMutation = Date.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    window.__mutationObserver = observer;
    window.__lastMutationTime = () => lastMutation;
    window.__settled = (thresholdMs) => (Date.now() - lastMutation) >= thresholdMs;
    window.__pageSettled = (thresholdMs) => (Date.now() - lastMutation) >= thresholdMs;
    return { installed: true };
  })()`;
}

export function isPageSettled({ lastMutationTime, thresholdMs = 1000 }) {
  const elapsed = Date.now() - lastMutationTime;
  if (elapsed >= thresholdMs) return { settled: true, waitMs: 0 };
  return { settled: false, waitMs: thresholdMs - elapsed };
}

export async function waitForSettlement({ evaluate, contextId, maxWaitMs = 8000 }) {
  const start = Date.now();
  try {
    await evaluate(getSettledScript(), { contextId });
    while (Date.now() - start < maxWaitMs) {
      let result;
      try {
        result = await evaluate("window.__pageSettled(1000)", { contextId });
      } catch {
        return { settled: false, reason: "context_lost", waitedMs: Date.now() - start };
      }
      if (result?.value === true || result === true) {
        return { settled: true, waitedMs: Date.now() - start };
      }
      const remaining = maxWaitMs - (Date.now() - start);
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, remaining)));
    }
  } catch {
    return { settled: false, reason: "context_lost", waitedMs: Date.now() - start };
  }
  return { settled: false, reason: "deadline_exhausted", waitedMs: Date.now() - start };
}

// Serialized into the page. Collect evidence of interaction, leaving the meaning
// of the controls and the order in which to operate them to the model.
export function discoverInteractions(dialogs) {
  const clean = text => (text || '').replaceAll('\u200b', '').replace(/\s+/g, ' ').trim();
  const path = el => {
    const parts = [];
    for (let node = el; node && node !== document.body && node.parentElement; node = node.parentElement) {
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
      parts.unshift(':nth-child(' + (Array.prototype.indexOf.call(node.parentElement.children, node) + 1) + ')');
    }
    if (!parts[0]?.startsWith('#')) parts.unshift('body');
    return parts.join(' > ');
  };
  const styleSignature = (style) => [
    style.backgroundColor, style.color,
    style.borderTopColor, style.borderRightColor, style.borderBottomColor, style.borderLeftColor,
    style.outlineColor, style.outlineStyle, style.boxShadow,
    style.fontWeight, style.opacity, style.textDecorationLine,
  ].join('|');
  const candidates = [];
  const rawMeta = [];
  const scope = dialogs.length ? dialogs : [document.body];
  const seen = new Set();
  const accepted = new Set();
  const interactiveSelector = 'button,a,label,input,select,textarea,[role="button"],[role="radio"],[role="checkbox"],[role="link"],[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"],[contenteditable],header,nav,footer,[role="navigation"]';
  for (const root of scope) {
    if (!root) continue;
    for (const el of root.querySelectorAll('*')) {
      if (candidates.length >= 500) break;
      if (seen.has(el) || el.closest(interactiveSelector)) continue;
      seen.add(el);
      let insideAccepted = false;
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (accepted.has(p)) { insideAccepted = true; break; }
      }
      if (insideAccepted) continue;
      const style = getComputedStyle(el);
      if (style.cursor !== 'pointer' && !el.onclick && el.tabIndex < 0) continue;
      if (style.pointerEvents === 'none' || !el.checkVisibility?.({checkOpacity:true, checkVisibilityCSS:true})) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (el.children.length > 0) {
        if (style.cursor !== 'pointer' && el.tabIndex < 0) continue;
        if (r.width > 700 || r.height > 320 || el.querySelector(interactiveSelector)) continue;
        const descendants = Array.from(el.querySelectorAll('*'));
        const textLeafCount = descendants.filter(d => !d.children.length && clean(d.innerText || d.textContent)).length;
        const hasOwnInteractiveChild = descendants.some(d => d.onclick || d.tabIndex >= 0);
        if (hasOwnInteractiveChild || textLeafCount > 1) continue;
      }
      const label = clean(el.getAttribute('aria-label') || el.innerText || el.title);
      if (!label || label.length > 160) continue;
      const x = Math.round(r.x + r.width/2), y = Math.round(r.y + r.height/2);
      const hitEl = document.elementFromPoint(x, y);
      const onScreen = !!hitEl && (hitEl === el || el.contains(hitEl));

      // Find nearby explanatory text beyond the immediate set of choices.
      const parent = el.parentElement;
      let context = '', selected = el.matches('[aria-selected=true],[aria-checked=true],[aria-pressed=true],[data-selected=true]');
      for (let node = parent, depth = 0; node && node !== document.body && depth < 7; node = node.parentElement, depth++) {
        const siblings = Array.from(node.children).filter(child => !child.contains(el));
        // Only compare against visible labels. Never serialize backing field values.
        if (node !== parent && siblings.some(s => s.matches('input[type=text]') &&
            !s.getClientRects().length && clean(s.value) === label)) selected = true;
        const text = clean(node.innerText).replace(clean(parent.innerText), '').trim();
        if (text) context = text.slice(0, 320);
        if (context && node.parentElement?.children.length > 1 &&
            Array.from(node.parentElement.children).some(s=>s !== node && s.tagName === node.tagName &&
              s.childElementCount === node.childElementCount && s.getElementsByTagName(el.localName).length === node.getElementsByTagName(el.localName).length)) break;
      }
      const styleKey = styleSignature(style);
      const clsKey = typeof el.className === 'string' ? el.className.trim().split(/\s+/).sort().join(' ') : '';
      // Hover can change both the clicked choice and the next row after a scroll.
      // Keep semantic evidence, but don't learn a selection from that style.
      // Quirks-mode documents require a type selector for :hover.
      const hovered = el.matches(CSS.escape(el.localName) + ':hover');
      const transitioning = el.getAnimations().some(a => a.transitionProperty && a.playState === 'running');
      const visualKey = hovered || transitioning ? null : styleKey + '::' + clsKey;
      const idx = candidates.length;
      const indexInParent = parent ? Array.prototype.indexOf.call(parent.children, el) : -1;
      accepted.add(el);
      candidates.push({role:'button', tag:el.localName, selector:path(el), label, context,
        adaptive:true, selected, onScreen, inDialog:!!dialogs.length, hovered, visualKey, x,y, w:r.width,h:r.height,isCenter:true});
      if (!visualKey) continue;
      rawMeta.push({
        idx,
        parent,
        gridAncestor: parent?.parentElement?.parentElement || parent?.parentElement || null,
        parentCls: typeof parent?.className === 'string' ? parent.className.trim() : '',
        tag: el.localName,
        styleKey,
        indexInParent,
        siblingCount: parent ? parent.children.length : 0,
        parentTag: parent?.tagName || '',
      });
    }
  }

  // Generic visual-style outlier detection across peer controls whose only
  // selection feedback is computed styling (no ARIA or hidden input).
  const markOutliers = (groups) => {
    for (const items of groups.values()) {
      if (items.length < 3) continue;
      const counts = new Map();
      for (const item of items) counts.set(item.styleKey, (counts.get(item.styleKey) || 0) + 1);
      if (counts.size < 2) continue;
      let dominantStyle = null, dominantCount = 0;
      for (const [sk, cnt] of counts.entries()) {
        if (cnt > dominantCount) { dominantCount = cnt; dominantStyle = sk; }
      }
      if (dominantCount >= Math.max(2, Math.ceil(items.length * 0.6))) {
        for (const item of items) {
          if (item.styleKey !== dominantStyle && counts.get(item.styleKey) < dominantCount) {
            candidates[item.idx].selected = true;
          }
        }
      }
    }
  };
  const byParent = new Map();
  const bySlot = new Map();
  for (const m of rawMeta) {
    if (!m.parent) continue;
    if (!byParent.has(m.parent)) byParent.set(m.parent, []);
    byParent.get(m.parent).push(m);
    if (m.gridAncestor) {
      let slotMap = bySlot.get(m.gridAncestor);
      if (!slotMap) { slotMap = new Map(); bySlot.set(m.gridAncestor, slotMap); }
      const slotKey = m.parentTag + '|' + m.parentCls + '|' + m.siblingCount + '|' + m.tag + '|' + m.indexInParent;
      if (!slotMap.has(slotKey)) slotMap.set(slotKey, []);
      slotMap.get(slotKey).push(m);
    }
  }
  markOutliers(byParent);
  for (const slotMap of bySlot.values()) markOutliers(slotMap);

  return candidates;
}

// Serialized into the survey tab. Avoid moving onto another choice or frame.
export function neutralPointerPoint() {
  for (const [x, y] of [[1, 1], [1, innerHeight - 2], [innerWidth - 2, 1], [innerWidth - 2, innerHeight - 2]]) {
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit.closest('iframe, a, button, input, select, textarea, label, [role], [onclick], [tabindex]')) continue;
    if (getComputedStyle(hit).cursor !== 'pointer') return { x, y };
  }
  return null;
}

// Resolve only the current element, never a different choice with the same label.
export function interactionPoint(selector, label) {
  const matches = document.querySelectorAll(selector);
  if (matches.length !== 1) return null;
  const el = matches[0];
  const text = el.getAttribute('aria-label') || el.innerText || el.title || '';
  if (text.replaceAll('\u200b', '').replace(/\s+/g, ' ').trim() !== label) return null;
  const hit = () => {
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    const hitEl = document.elementFromPoint(x, y);
    return hitEl && (hitEl === el || el.contains(hitEl)) ? { x, y } : null;
  };
  const point = hit();
  if (point) return point;
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  return hit();
}
