// Standalone in-page function: serialized by getHarvestScript(), never run in Node.
export function collectQuestionGroups(controlElements, visibleControls, getLabel, extractQuestion) {
  const text = el => (el?.innerText || el?.textContent || '').trim().replace(/\s+/g, ' ');
  const references = (el, attr) => (el?.getAttribute(attr) || '').split(/\s+/).filter(Boolean).map(id => text(document.getElementById(id))).filter(Boolean).join(' ');
  const questionSelector = "fieldset, .sg-question, .QuestionOuter, .cf-question, [data-question-id], [class*='question-container'], [class*='question-wrapper'], [role='radiogroup'], [role='group'], [role='listbox']";
  function selector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.id) { parts.unshift('#' + CSS.escape(n.id)); break; }
      const tag = n.tagName.toLowerCase();
      const siblings = n.parentElement ? Array.from(n.parentElement.children).filter(s => s.tagName === n.tagName) : [n];
      parts.unshift(tag + ':nth-of-type(' + (siblings.indexOf(n) + 1) + ')');
    }
    return parts.join(' > ');
  }
  function constraints(el, container, semantic) {
    const attr = (...names) => {
      for (const n of names) for (const e of [el, container]) {
        const v = e?.getAttribute(n);
        if (v != null && v !== '') return v;
      }
      return null;
    };
    const number = (...names) => { const v = attr(...names); return v !== null && Number.isFinite(Number(v)) ? Number(v) : null; };
    const date = semantic === 'date';
    return {
      min: date ? attr('min') : number('min', 'aria-valuemin'),
      max: date ? attr('max') : number('max', 'aria-valuemax'),
      step: attr('step') === 'any' ? 'any' : number('step', 'data-step'),
      required: !!el.required || attr('aria-required') === 'true' || container?.hasAttribute('required') === true,
      minSelections: number('data-min-selections', 'data-min-choices'),
      maxSelections: number('data-max-selections', 'data-max-choices'),
      minLength: number('minlength'), maxLength: number('maxlength'), pattern: attr('pattern'),
    };
  }
  function widget(el, control) {
    const role = el.getAttribute('role') || control.role;
    if (role === 'radio' || control.type === 'radio') return 'radio';
    if (role === 'checkbox' || role === 'switch' || control.type === 'checkbox') return 'checkbox';
    if (role === 'slider' || control.type === 'range') return 'slider';
    if (el.tagName === 'SELECT' || ['combobox', 'listbox'].includes(role)) return 'select';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || ['textbox', 'spinbutton'].includes(role)) return 'input';
    if (el.draggable) return 'drag';
    return 'button';
  }
  function semantic(el, w, container) {
    // A group is a container, not a selectable answer. Skip unnamed
    // carousel buttons and redundant role mirrors of native radio inputs.
    if (['group','radiogroup'].includes(el.getAttribute('role')) || (w === 'button' && !getLabel(el) && !el.value)) return null;
    if (w === 'radio' && el.tagName !== 'INPUT' && el.closest('label')?.querySelector('input[type="radio"]')) return null;
    const explicit = el.getAttribute('data-semantic-type') || container?.getAttribute('data-semantic-type');
    if (explicit) return explicit;
    if (w === 'checkbox') return 'multi_choice';
    if (w === 'slider') return 'slider';
    if (w === 'select') return 'dropdown';
    if (w === 'input') {
      if (el.type === 'number' || el.getAttribute('role') === 'spinbutton') return 'numeric';
      if (['date', 'datetime-local', 'month', 'week', 'time'].includes(el.type)) return 'date';
      return 'text';
    }
    if (w === 'drag') return 'ranking';
    if (w === 'radio' || (w === 'button' && container && !controlIsNavigation(el))) {
      const title = text(container?.querySelector('legend, .question-text, .cf-question__text, h1, h2, h3')) || references(container, 'aria-labelledby');
      return /\b(rate|rating|satisfied|satisfaction|scale|likely|agree|disagree)\b/i.test(title) ? 'rating' : 'single_choice';
    }
    return null;
  }
  function controlIsNavigation(el) { return el.tagName === 'A' || ['submit', 'reset'].includes(el.type); }
  const groups = new Map();
  const matrixInfo = new Map();
  const controls = [...visibleControls];
  for (const control of controls) {
    const el = controlElements.get(control);
    if (!el) continue;
    const w = widget(el, control);
    const explicitContainer = el.closest(questionSelector);
    // CSS-module SPAs may put same-name choices directly under main, with the
    // question heading in a sibling div. A per-label fallback splits every option
    // into its own question; use the semantic main/form scope in that case.
    const list = !explicitContainer && el.name && ['radio','checkbox'].includes(w)
      ? el.closest('label')?.parentElement : null;
    const choiceList = list && list.children.length > 1 && Array.from(list.children).every(child =>
      child.tagName === 'LABEL' && child.querySelector('input')?.name === el.name
    ) ? list : null;
    const namedChoiceScope = !explicitContainer && el.name && ['radio', 'checkbox'].includes(w)
      ? choiceList || el.closest('main, form') : null;
    const container = explicitContainer || namedChoiceScope;
    const s = control.isSubmitOrNext || controlIsNavigation(el) ? null : semantic(el, w, container);
    // Controls retain all legacy fields; unique selectors now also work without IDs.
    control.selector = selector(el);
    control.widgetType = w;
    control.semanticType = s;
    control.questionGroupId = null;
    control.optionId = el.id || selector(el);
    control.validationConstraints = constraints(el, container, s);
    const rawValue = el.value ?? el.getAttribute('aria-valuenow') ?? '';
    control.currentState = { checked: !!control.checked, value: ['numeric', 'slider'].includes(s) && rawValue !== '' ? Number(rawValue) : rawValue };
    if (!s) continue;
    if (el.matches('[role="option"]') && el.closest('select, [role="listbox"]')) continue;
    const row = el.closest("tr, [role='row'], .cf-grid__row, .cf-desktop-grid__answer, [class*='grid__answer'], [class*='grid-row']");
    const matrix = row?.closest("table, [role='grid'], .cf-grid, .cf-desktop-grid, [data-semantic-type='matrix']");
    const isMatrix = !!matrix && Array.from(matrix.querySelectorAll("tr, [role='row'], .cf-grid__row, .cf-desktop-grid__answer, [class*='grid__answer'], [class*='grid-row']")).filter(r => r.querySelector('input, select, textarea, [role="radio"], [role="checkbox"]')).length > 1;
    const scope = container || el.form || el.parentElement;
    const scopeId = scope ? selector(scope) : 'page';
    const grouped = ['radio', 'checkbox', 'button', 'drag'].includes(w);
    const groupKey = namedChoiceScope ? w + ':' + el.name : w === 'radio' && el.name ? el.name : w;
    const groupId = isMatrix ? 'matrix:' + selector(matrix) : 'question:' + scopeId + ':' + (grouped ? groupKey : selector(el));
    if (!groups.has(groupId)) {
      const titleEl = container?.querySelector('legend, .sg-question-title, .cf-question__text, .cf-question__title, .question-text, [class*="question-title"], [class*="question-text"], h1, h2, h3, h4');
      const prompt = choiceList?.previousElementSibling;
      const title = (prompt && !prompt.querySelector('input, select, textarea') && text(prompt).slice(0,400)) || text(titleEl) || references(container, 'aria-labelledby') || container?.getAttribute('aria-label') || getLabel(el) || extractQuestion();
      groups.set(groupId, {
        questionGroupId: groupId, name: el.name || el.id || groupId, title,
        semanticType: isMatrix ? 'matrix' : s, widgetType: w,
        type: w === 'select' ? 'select' : w === 'input' ? 'text' : w,
        selector: selector(el), isVisible: true, hasChecked: false,
        validationConstraints: { ...control.validationConstraints },
        instructions: references(el, 'aria-describedby') || references(container, 'aria-describedby') || text(container?.querySelector('.instructions, .question-instructions, [class*="instruction"]')),
        options: [],
      });
    }
    const group = groups.get(groupId);
    control.questionGroupId = groupId;
    control.semanticType = group.semanticType;
    group.validationConstraints.required ||= control.validationConstraints.required;
    if (isMatrix) {
      if (!matrixInfo.has(groupId)) matrixInfo.set(groupId, { matrix, rows: new Map() });
      const info = matrixInfo.get(groupId);
      const rowId = 'row:' + selector(row);
      const header = row.querySelector('th[scope="row"], [role="rowheader"], .cf-table-layout__row-header, .cf-grid__row-text, th, td:first-child');
      if (!info.rows.has(rowId)) info.rows.set(rowId, { rowId, name: el.name || rowId, title: text(header), semanticType: s === 'rating' ? 'single_choice' : s, widgetType: w, isVisible: true, options: [], validationConstraints: { ...control.validationConstraints } });
      control.rowId = rowId;
      const cell = el.closest('td, th, [role="gridcell"]');
      const index = cell ? Array.from(row.children).indexOf(cell) : -1;
      const column = matrix.querySelector('tr, [role="row"]')?.children[index];
      if (column) {
        control.columnId = 'column:' + selector(column);
        // Unlabelled matrix inputs inherit their column header, not their stored value.
        control.label = references(el, 'aria-labelledby') || el.getAttribute('aria-label') || text(el.labels?.[0]) || text(column) || control.label;
      }
      info.rows.get(rowId).validationConstraints.required ||= control.validationConstraints.required;
      info.rows.get(rowId).options.push(control);
    }
    if (w === 'select' && el.tagName === 'SELECT') {
      group.multiple = el.multiple;
      group.control = control;
      for (const opt of Array.from(el.options)) {
        if (opt.value === '' || opt.value === '-1') continue;
        const option = { ...control, role: 'option', type: 'option', tag: 'option',
          optionId: opt.id || control.optionId + ':option:' + opt.value + ':' + Array.from(el.options).filter(o => o.value === opt.value).indexOf(opt),
          value: opt.value, label: text(opt), selected: opt.selected, checked: opt.selected,
          disabled: !!el.disabled || !!opt.disabled || opt.parentElement?.disabled === true,
          currentState: { selected: opt.selected, value: opt.value },
        };
        group.options.push(option);
        visibleControls.push(option);
      }
    } else group.options.push(control);
  }
  function finish(group) {
    const c = group.validationConstraints;
    const isSet = group.semanticType === 'multi_choice' || group.multiple;
    if (isSet || ['single_choice', 'rating', 'dropdown'].includes(group.semanticType)) {
      const selected = group.options.filter(o => o.checked || o.selected).map(o => o.optionId);
      group.currentState = isSet ? { optionIds: selected } : { optionId: selected[0] ?? null };
      group.hasChecked = selected.length > 0;
      const min = c.minSelections ?? (isSet ? (c.required ? 1 : 0) : 1);
      const max = c.maxSelections ?? (isSet ? Infinity : 1);
      group.isComplete = selected.length >= min && selected.length <= max;
      // An optional empty multi-choice question still needs a decision unless explicitly skipped.
      if (!selected.length) group.isComplete = false;
    } else {
      const opt = group.options[0];
      group.currentState = { value: opt?.currentState.value ?? '' };
      group.hasChecked = group.currentState.value !== '';
      group.isComplete = group.hasChecked;
      if (['numeric', 'slider'].includes(group.semanticType)) {
        const v = group.currentState.value;
        group.isComplete = group.hasChecked && Number.isFinite(v) && (c.min == null || v >= c.min) && (c.max == null || v <= c.max);
      }
      // A range has a browser default even before the respondent touches it.
      if (group.semanticType === 'slider') group.hasChecked = group.isComplete = false;
    }
    for (const opt of group.options) {
      opt.exclusive = opt.exclusive || /^(none( of (the )?above)?|not applicable)$/i.test(opt.label || '');
      if (group.semanticType === 'rating') {
        const value = Number(opt.value);
        opt.numericValue = opt.value !== '' && Number.isFinite(value) ? value : group.options.indexOf(opt) + 1;
      }
    }
  }
  for (const group of groups.values()) {
    if (group.semanticType === 'matrix') {
      const info = matrixInfo.get(group.questionGroupId);
      group.rows = Array.from(info.rows.values());
      group.columns = Array.from(info.matrix.querySelectorAll('tr:first-child > th, [role="columnheader"]')).map(el => ({ columnId: 'column:' + selector(el), label: text(el) }));
      for (const row of group.rows) finish(row);
      group.currentState = { rows: Object.fromEntries(group.rows.map(r => [r.rowId, r.currentState])) };
      group.hasChecked = group.isComplete = group.rows.every(r => r.isComplete);
    } else finish(group);
  }
  return Array.from(groups.values());
}
