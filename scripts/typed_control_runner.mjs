import { harvestControls } from './harvest_controls.mjs';
import { calculateJitter, stealthClick } from './stealth_mouse.mjs';
import { browserActions } from './bidi_control.mjs';
import { answerMatchesState, validateTypedAnswer } from './control_answers.mjs';

/** Apply an ID/value answer through its widget, then verify fresh application state.
 * No transport ownership: uses only the caller's already-connected BiDi client.
 */
export async function executeTypedAnswer(client, group, answer, options = {}) {
  const error = validateTypedAnswer(group, answer);
  if (error) return { verified: false, reason: error };
  const actions = browserActions(client, options.context);
  let harvested;
  const find = unit => {
    if (!harvested) return unit;
    const root = harvested.questionGroups.find(g => g.questionGroupId === group.questionGroupId);
    return unit.rowId ? root?.rows?.find(row => row.rowId === unit.rowId) : root;
  };
  async function readBack() {
    // A separate evaluate after the action lets framework change handlers settle.
    await (options.sleepFn || (ms => new Promise(resolve => setTimeout(resolve, ms))))(options.settleMs ?? 50);
    harvested = await harvestControls(client, { context: options.context });
  }
  async function clickOption(unit, id, desired) {
    const current = find(unit);
    const control = current?.options.find(o => o.optionId === id);
    if (!control || control.disabled) throw new Error('option_missing_or_disabled');
    // optionId is the literal DOM ID, or a unique CSS path for ID-less controls
    // (see collectQuestionGroups). Resolve that identity in the selected context
    // now: cached selectors, labels and coordinates can point at another question.
    const resolved = await actions.evaluate(`(() => {
      const id = ${JSON.stringify(id)};
      let el = document.getElementById(id);
      if (!el) {
        try {
          const matches = document.querySelectorAll(id);
          if (matches.length === 1) el = matches[0];
        } catch {}
      }
      if (!el) return { ok:false, reason:'option_target_not_found' };
      if (el.disabled || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
        return { ok:false, reason:'option_missing_or_disabled' };
      }
      const checked = !!(el.checked || el.selected) || el.getAttribute('aria-checked') === 'true'
        || (typeof el.className === 'string' && ['answerClick', 'cf-selected', 'answer--click'].some(c => el.className.includes(c)));
      if (checked === ${JSON.stringify(desired)}) return { ok:true, checked };
      const visible = node => {
        const r = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return r.width > 0 && r.height > 0 && style.display !== 'none'
          && style.visibility !== 'hidden' && style.opacity !== '0';
      };
      let target = el;
      const initial = el.getBoundingClientRect();
      // Styled native choices may be offscreen, transparent, or 1px wide. Their
      // live label/container is the pointer target, not the hidden input's box.
      if (!visible(el) || initial.width <= 10 || initial.height <= 10 || initial.left < 0 || initial.top < 0) {
        const candidates = [...(el.labels || []), el.closest("label, .clickableCell, .fir-choice, [class*='option'], [class*='choice'], [class*='item'], [class*='card-outer']")];
        target = candidates.find(node => node && visible(node)) || el;
      }
      if (!visible(target)) return { ok:false, reason:'option_target_not_visible' };
      target.scrollIntoView({ behavior:'instant', block:'center', inline:'center' });
      if (!el.isConnected || !target.isConnected) return { ok:false, reason:'option_target_not_found' };
      const r = target.getBoundingClientRect();
      const left = Math.max(0, r.left), top = Math.max(0, r.top);
      const right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
      if (right <= left || bottom <= top) return { ok:false, reason:'option_target_not_visible' };
      return { ok:true, checked, box:{ x:left, y:top, w:right - left, h:bottom - top, isCenter:false } };
    })()`);
    if (!resolved?.ok) throw new Error(resolved?.reason || 'option_target_not_found');
    // Bare viewport points bypass stealthClick's fuzzy label/elementFromPoint
    // retargeting. Keep the trusted pointer path and verify framework state below.
    if (resolved.checked !== desired) {
      const target = calculateJitter(resolved.box, options.jitterFactor ?? 0.4);
      await stealthClick(client, target, options);
    }
    await readBack();
    const observed = find(unit)?.options.find(o => o.optionId === id);
    if (!observed || !!(observed.checked || observed.selected) !== desired) throw new Error('verification_failed:checked_state');
  }
  async function setNativeValue(unit, value, selectedValues = null) {
    const current = find(unit);
    const control = current?.control || current?.options[0];
    if (!control) throw new Error('missing_control');
    const result = await actions.evaluate(`(() => {
      const inp = document.querySelector(${JSON.stringify(control.selector || current.selector)});
      if (!inp || inp.disabled || inp.readOnly || inp.getAttribute('aria-disabled') === 'true') return { ok:false, reason:'missing_or_disabled_input' };
      const widget = ${JSON.stringify(current.widgetType)};
      const nativeSelect = inp instanceof HTMLSelectElement;
      const nativeInput = inp instanceof HTMLInputElement || inp instanceof HTMLTextAreaElement;
      if (widget === 'select' ? !nativeSelect : !nativeInput) return { ok:false, reason:'unsupported_custom_widget' };
      if (widget === 'slider' && inp.type !== 'range') return { ok:false, reason:'unsupported_custom_slider' };
      inp.focus();
      const values = ${JSON.stringify(selectedValues)};
      if (nativeSelect && values) {
        for (const opt of inp.options) opt.selected = values.includes(opt.value);
      } else {
        const prototype = nativeSelect ? HTMLSelectElement.prototype : inp instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(inp, ${JSON.stringify(value)});
        else inp.value = ${JSON.stringify(value)};
      }
      inp.dispatchEvent(new Event('input', { bubbles:true }));
      inp.dispatchEvent(new Event('change', { bubbles:true }));
      inp.blur();
      return { ok:true, valid:inp.checkValidity() };
    })()`);
    // Always re-harvest after an attempted action, even if the page rejects it.
    await readBack();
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
