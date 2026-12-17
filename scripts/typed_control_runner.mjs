import { harvestControls } from './harvest_controls.mjs';
import { calculateJitter, sampleClickOffset, stealthClick } from './stealth_mouse.mjs';
import { browserActions } from './bidi_control.mjs';
import { answerMatchesState, validateTypedAnswer } from './control_answers.mjs';

/** Resolve routing independently of DOM identity/coordinates. The harvested
 * source wins over the selected root; legacy single-context callers still work.
 */
export function resolveTarget(control, { contextId, context } = {}) {
  return { ...control, contextId: control?.sourceContextId ?? contextId
    ?? (typeof context === 'object' ? context?.contextId : context) };
}

/** Apply an ID/value answer through its widget, then verify fresh application state.
 * No transport ownership: uses only the caller's already-connected BiDi client.
 */
export async function executeTypedAnswer(client, group, answer, options = {}) {
  const error = validateTypedAnswer(group, answer);
  if (error) return { verified: false, reason: error };
  const source = group.sourceContextId ? group : (group.control || group.options?.[0] || group);
  options = { ...options, context: resolveTarget(source, options).contextId };
  let harvested;
  const find = unit => {
    if (!harvested) return unit;
    const root = harvested.questionGroups.find(g => g.questionGroupId === group.questionGroupId);
    return unit.rowId ? root?.rows?.find(row => row.rowId === unit.rowId) : root;
  };
  async function readBack(context = options.context) {
    // A separate evaluate after the action lets framework change handlers settle.
    await (options.sleepFn || (ms => new Promise(resolve => setTimeout(resolve, ms))))(options.settleMs ?? 50);
    harvested = await harvestControls(client, { context });
  }
  async function clickOption(unit, id, desired) {
    const current = find(unit);
    const control = current?.options.find(o => o.optionId === id);
    if (!control || control.disabled) throw new Error('option_missing_or_disabled');
    const context = resolveTarget(control, options).contextId;
    const actions = browserActions(client, context);
    // optionId is the literal DOM ID, or a unique CSS path for ID-less controls
    // (see collectQuestionGroups). Resolve that identity in the selected context
    // now: cached selectors, labels and coordinates can point at another question.
    const resolved = await actions.evaluate(`(() => {
      const id = ${JSON.stringify(id)};
      const offset = ${JSON.stringify(sampleClickOffset(options.jitterFactor ?? 0.4))};
      const cached = ${JSON.stringify({ id:control.id, selector:control.selector, x:control.x, y:control.y })};
      const diagnostics = { idFound:false, selectorMatches:0, labelMatches:0, coordinateHit:null,
        inFrame:window !== window.top, iframeCount:document.querySelectorAll('iframe').length };
      const fail = reason => ({ ok:false, reason, diagnostics });
      if (typeof id !== 'string' || !id) return fail('option_target_not_found');
      const sameIdentity = node => {
        if (!node) return false;
        if (node.id === id || (cached.id && node.id === cached.id)) return true;
        try { return node.matches(id); } catch { return false; }
      };
      let el = document.getElementById(id);
      diagnostics.idFound = !!el;
      if (!el) {
        for (const selector of new Set([id, cached.selector].filter(Boolean))) {
          try {
            const matches = document.querySelectorAll(selector);
            diagnostics.selectorMatches += matches.length;
            if (matches.length === 1 && sameIdentity(matches[0])) { el = matches[0]; break; }
          } catch {}
        }
      }
      // Query explicit labels as well as the input, including IDs containing CSS
      // punctuation. htmlFor equality avoids selector escaping/quoting mistakes.
      const labels = Array.from(document.querySelectorAll('label[for]')).filter(label =>
        label.htmlFor === id || (cached.id && label.htmlFor === cached.id));
      diagnostics.labelMatches = labels.length;
      if (!el) el = labels.map(label => label.control).find(sameIdentity);
      const cachedHit = () => {
        const { x, y } = cached;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
        const hit = document.elementFromPoint(x, y);
        diagnostics.coordinateHit = hit?.tagName || null;
        return hit;
      };
      const coordinateFallback = !el;
      if (coordinateFallback) {
        const hit = cachedHit();
        const choice = hit?.closest('input, [role="checkbox"], [role="radio"]');
        const label = hit?.closest('label');
        el = [hit, choice, label?.control].find(sameIdentity);
      }
      if (!el) return fail('option_target_not_found');
      if (el.disabled || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
        return fail('option_missing_or_disabled');
      }
      const checked = !!(el.checked || el.selected) || el.getAttribute('aria-checked') === 'true'
        || (typeof el.className === 'string' && ['answerClick', 'cf-selected', 'answer--click'].some(c => el.className.includes(c)));
      if (checked === ${JSON.stringify(desired)}) return { ok:true, checked, coordinateFallback, diagnostics };
      // Never click stale coordinates blindly: the hit must still resolve to the
      // canonical choice and pass live disabled/checked checks above.
      const point = (x, y, fallback = false) => ({ ok:true, checked, coordinateFallback:fallback, diagnostics,
        target:{ x, y } });
      const associated = new Set([...(el.labels || []), ...labels, el.closest('label')].filter(
        label => label && (!label.control || label.control === el)));
      const wrapper = el.closest(".clickableCell, .fir-choice, [class*='option'], [class*='choice'], [class*='item'], [class*='card-outer']");
      const singleWrapper = wrapper && wrapper.querySelectorAll('input, [role="radio"], [role="checkbox"]').length === 1 ? wrapper : null;
      const ownsHit = hit => {
        if (!hit || !el.isConnected) return false;
        if (hit === el || el.contains(hit)) return true;
        if (hit.closest('button, a, input, select, textarea')) return false;
        const label = hit.closest('label');
        return label ? associated.has(label) && (!label.control || label.control === el) : singleWrapper?.contains(hit);
      };
      const visible = node => {
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      };
      const scroll = node => node.scrollIntoView({ behavior:'instant', block:'center', inline:'center' });
      const measure = rect => {
        const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
        const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
        if (right <= left || bottom <= top) return null;
        const cx = (left + right) / 2, cy = (top + bottom) / 2;
        const x = Math.round(cx + offset.x * (right - left));
        const y = Math.round(cy + offset.y * (bottom - top));
        if (ownsHit(document.elementFromPoint(x, y))) return point(x, y);
        const centerX = Math.round(cx), centerY = Math.round(cy);
        return ownsHit(document.elementFromPoint(centerX, centerY)) ? point(centerX, centerY) : null;
      };
      const initial = el.getBoundingClientRect();
      const styled = !visible(el) || initial.width <= 10 || initial.height <= 10 || initial.left < 0 || initial.top < 0;
      // A hidden label may sit inside the real button, separate from its
      // radio input. Only follow that association to an unambiguous choice.
      const choiceSelector = 'button, label, [role="button"], [role="radio"], [role="checkbox"], [onclick]';
      for (const label of associated) {
        if (!styled && ownsHit(document.elementFromPoint(initial.left + initial.width / 2, initial.top + initial.height / 2))) break;
        for (let node = label.parentElement; node && node !== document.body; node = node.parentElement) {
          if (node.matches('a, form, fieldset')) break;
          if (!node.matches(choiceSelector)) continue;
          if (node.closest(':disabled, [disabled], [aria-disabled="true"], [inert]')) return fail('option_missing_or_disabled');
          if (node.tagName === 'BUTTON' && node.form && node.type !== 'button') break;
          if (!visible(node) || !node.getClientRects().length) continue;
          const choices = node.querySelectorAll('label, input, button, a, select, textarea, [role="button"], [role="radio"], [role="checkbox"]');
          if (Array.from(choices).some(c => c !== el && !associated.has(c))) break;
          scroll(node);
          if (!el.isConnected || !node.contains(label)) return fail('option_target_not_found');
          const rect = node.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const x = Math.round(rect.left + rect.width / 2);
          const y = Math.round(rect.top + rect.height / 2);
          const hit = document.elementFromPoint(x, y);
          if (!hit || !node.contains(hit)) break;
          const action = hit.closest(choiceSelector + ', a, input, select, textarea');
          if (action === node || action === label || action === el) return point(x, y);
          break;
        }
      }
      if (coordinateFallback && ownsHit(cachedHit())) return point(cached.x, cached.y, true);
      const targets = styled ? [...associated, el] : [el, ...associated];
      if (singleWrapper && singleWrapper !== el) targets.push(singleWrapper);
      for (const target of targets) {
        if (!visible(target)) continue;
        scroll(target);
        if (!el.isConnected || !target.isConnected) return fail('option_target_not_found');
        const measured = measure(target.getBoundingClientRect());
        if (measured) return measured;
        if (!associated.has(target)) continue;
        // A display:contents or zero-sized label can paint its text/children
        // without a box. Measure the rendered fragments after scrolling.
        for (const child of target.children) {
          if (child === el || !visible(child)) continue;
          scroll(child);
          const fragment = measure(child.getBoundingClientRect());
          if (fragment) return fragment;
        }
        const range = document.createRange();
        range.selectNodeContents(target);
        for (const rect of range.getClientRects()) {
          const fragment = measure(rect);
          if (fragment) return fragment;
        }
      }
      if (ownsHit(cachedHit())) return point(cached.x, cached.y, true);
      return fail('option_target_not_visible');
    })()`);
    if (!resolved?.ok || resolved.coordinateFallback) {
      (options.logFn || console.log)(`[typed-controls] ${resolved?.coordinateFallback ? 'coordinate_fallback' : 'resolution_failed'} ${JSON.stringify({
        context:context ?? null, optionId:id ?? null, selector:control.selector ?? null,
        reason:resolved?.reason ?? null, diagnostics:resolved?.diagnostics ?? null,
      })}`);
    }
    if (!resolved?.ok) throw new Error(resolved?.reason || 'option_target_not_found');
    // Bare viewport points bypass stealthClick's fuzzy label/elementFromPoint
    // retargeting. Keep the trusted pointer path and verify framework state below.
    if (resolved.checked !== desired) {
      await stealthClick(client, resolved.target, { ...options, context });
    }
    await readBack(context);
    const observed = find(unit)?.options.find(o => o.optionId === id);
    if (!observed || !!(observed.checked || observed.selected) !== desired) throw new Error('verification_failed:checked_state');
  }
  async function setNativeValue(unit, value, selectedValues = null) {
    const current = find(unit);
    const control = current?.control || current?.options[0];
    if (!control) throw new Error('missing_control');
    const context = resolveTarget(control, options).contextId;
    const actions = browserActions(client, context);

    // Real BiDi keyboard typing for text/numeric inputs when preferKeyboardTyping is enabled.
    const canTypeViaBidi = options.preferKeyboardTyping === true && typeof client?.type === 'function' &&
      current.widgetType === 'input' && !['date', 'datetime-local', 'month', 'week', 'time', 'range'].includes(control.type);
    if (canTypeViaBidi) {
      const prep = await actions.evaluate(`(() => {
        let inp = document.querySelector(${JSON.stringify(control.selector || current.selector)});
        if (!inp) return { ok:false, reason:'missing_or_disabled_input' };
        if (!(inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement)) {
          inp = inp.querySelector('input, textarea') || inp;
        }
        if (!(inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement)) {
          return { ok:false, reason:'fallback_native' };
        }
        if (inp.disabled || inp.readOnly || inp.getAttribute('aria-disabled') === 'true') {
          return { ok:false, reason:'missing_or_disabled_input' };
        }
        inp.scrollIntoView({ behavior:'instant', block:'center', inline:'center' });
        const r = inp.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return { ok:false, reason:'missing_or_disabled_input' };
        const prev = inp.value || '';
        if (prev) {
          const prototype = inp instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
          if (setter) setter.call(inp, '');
          else inp.value = '';
          inp.dispatchEvent(new Event('input', { bubbles:true }));
        }
        return { ok:true, box:{ x:Math.max(0, r.left), y:Math.max(0, r.top), w:Math.min(innerWidth, r.right) - Math.max(0, r.left), h:Math.min(innerHeight, r.bottom) - Math.max(0, r.top), isCenter:false } };
      })()`);
      if (prep?.ok && prep.box && prep.box.w > 0 && prep.box.h > 0) {
        const focusPt = calculateJitter(prep.box, options.jitterFactor ?? 0.3);
        await stealthClick(client, focusPt, { ...options, context });
        await actions.evaluate(`(() => {
          let inp = document.querySelector(${JSON.stringify(control.selector || current.selector)});
          if (inp && !(inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement)) inp = inp.querySelector('input, textarea') || inp;
          inp?.focus?.();
          return true;
        })()`);
        await client.type(String(value ?? ''), context);
        const typedCheck = await actions.evaluate(`(() => {
          let inp = document.querySelector(${JSON.stringify(control.selector || current.selector)});
          if (inp && !(inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement)) inp = inp.querySelector('input, textarea') || inp;
          if (!inp) return { ok:false };
          const matches = String(inp.value) === ${JSON.stringify(String(value ?? ''))};
          if (matches) {
            inp.dispatchEvent(new Event('change', { bubbles:true }));
            inp.blur();
          }
          return { ok:matches, valid:inp.checkValidity() };
        })()`);
        if (typedCheck?.ok) {
          await readBack(context);
          if (typedCheck.valid === false) throw new Error('verification_failed:browser_validation');
          return;
        }
      } else if (prep && prep.reason === 'missing_or_disabled_input') {
        await readBack(context);
        throw new Error('missing_or_disabled_input');
      }
    }

    const result = await actions.evaluate(`(() => {
      let inp = document.querySelector(${JSON.stringify(control.selector || current.selector)});
      if (!inp) return { ok:false, reason:'missing_or_disabled_input' };
      if (!(inp instanceof HTMLSelectElement || inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement)) {
        inp = inp.querySelector('select, input, textarea') || inp;
      }
      if (inp.disabled || inp.readOnly || inp.getAttribute('aria-disabled') === 'true') return { ok:false, reason:'missing_or_disabled_input' };
      const widget = ${JSON.stringify(current.widgetType)};
      const nativeSelect = inp instanceof HTMLSelectElement;
      const nativeInput = inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement;
      if (!nativeSelect && !nativeInput) return { ok:false, reason:'unsupported_custom_widget' };
      if (widget === 'slider' && inp.type !== 'range') return { ok:false, reason:'unsupported_custom_slider' };
      inp.focus();
      const targetVal = ${JSON.stringify(value)};
      const targetVals = ${JSON.stringify(selectedValues)} || (targetVal !== null && targetVal !== undefined && targetVal !== '' ? [targetVal] : []);
      if (nativeSelect) {
        let matched = false;
        for (const opt of inp.options) {
          const match = targetVals.includes(opt.value) || targetVals.includes((opt.text || '').trim());
          opt.selected = match;
          if (match) matched = true;
        }
        if (!matched && targetVal) {
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, targetVal);
          else inp.value = targetVal;
        }
      } else {
        const prototype = inp instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(inp, targetVal);
        else inp.value = targetVal;
      }
      inp.dispatchEvent(new Event('input', { bubbles:true }));
      inp.dispatchEvent(new Event('change', { bubbles:true }));
      inp.blur();
      return { ok:true, valid:inp.checkValidity() };
    })()`);
    // Always re-harvest after an attempted action, even if the page rejects it.
    await readBack(context);
    if (!result?.ok) throw new Error(result?.reason || 'widget_action_failed');
    if (result.valid === false) throw new Error('verification_failed:browser_validation');
  }
  async function apply(unit, value) {
    const current = find(unit);
    if (!current) throw new Error('verification_failed:question_disappeared');
    if (value.type === 'rowMapping') {
      for (const row of current.rows) await apply(row, value.rows[row.rowId]);
      return;
    }
    const widget = current.widgetType;
    if (['radio', 'checkbox', 'button'].includes(widget)) {
      if (value.type === 'set') {
        // Deselect stale choices before adding new ones: avoids transient max/exclusive violations.
        const unwanted = current.options.filter(o => (o.checked || o.selected) && !value.optionIds.includes(o.optionId));
        for (const opt of unwanted) await clickOption(unit, opt.optionId, false);
        for (const id of value.optionIds) await clickOption(unit, id, true);
      } else {
        const id = value.type === 'number' ? current.options.find(o => o.numericValue === value.value && !o.disabled)?.optionId : value.optionId;
        await clickOption(unit, id, true);
      }
    } else if (widget === 'select') {
      const ids = value.type === 'set' ? value.optionIds : [value.optionId];
      const values = ids.map(id => current.options.find(o => o.optionId === id)?.value);
      await setNativeValue(unit, values[0] ?? '', value.type === 'set' ? values : null);
    } else if (widget === 'input' || widget === 'slider') {
      await setNativeValue(unit, value.value);
    } else throw new Error('unsupported_widget_type:' + widget);
    // Even a no-op already-selected answer must be checked against fresh state.
    if (!harvested) await readBack();
    if (!answerMatchesState(find(unit), value)) throw new Error('verification_failed:answer_state');
  }
  try {
    await apply(group, answer);
    if (!harvested) await readBack();
    const observed = harvested.questionGroups.find(g => g.questionGroupId === group.questionGroupId);
    if (!answerMatchesState(observed, answer)) return { verified: false, harvested, reason: 'verification_failed:answer_state' };
    return { verified: true, harvested, state: observed.currentState };
  } catch (error) {
    return { verified: false, harvested, reason: error.message || String(error) };
  }
}
