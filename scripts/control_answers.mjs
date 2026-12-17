// Shared typed-answer contract. No DOM access or browser transport dependencies.
export function validateTypedAnswer(group, answer) {
  if (!group || !answer) return 'missing_typed_answer';
  const constraints = group.validationConstraints || {};
  const options = group.options || [];
  const option = id => options.find(o => o.optionId === id && !o.disabled);
  const setLike = group.semanticType === 'multi_choice' || group.multiple;
  if (group.semanticType === 'matrix') {
    if (answer.type !== 'rowMapping' || !answer.rows || typeof answer.rows !== 'object') return 'invalid_row_mapping';
    const rows = group.rows || [];
    // The model may key rows by rowId, by zero-based index, or by row label;
    // normalize to rowId before validating so a valid mapping isn't rejected.
    const toRowId = k => {
      if (rows.some(r => r.rowId === k)) return k;
      if (/^\d+$/.test(k) && rows[Number(k)]) return rows[Number(k)].rowId;
      const byLabel = rows.find(r => String(r.label ?? r.title ?? '').trim() === String(k).trim());
      return byLabel ? byLabel.rowId : null;
    };
    const norm = {};
    for (const [k, v] of Object.entries(answer.rows)) { const rid = toRowId(k); if (rid) norm[rid] = v; }
    answer.rows = norm; // applier reads rows by rowId; keep it normalized
    if (Object.keys(norm).length !== rows.length || Object.keys(norm).some(id => !rows.some(r => r.rowId === id))) return 'invalid_matrix_rows';
    for (const row of rows) {
      const error = validateTypedAnswer(row, norm[row.rowId]);
      if (error) return error;
    }
    return null;
  }
  if (setLike) {
    if (answer.type !== 'set' || !Array.isArray(answer.optionIds)) return 'invalid_selection_set';
    const ids = answer.optionIds;
    if (new Set(ids).size !== ids.length || ids.some(id => !option(id))) return 'invalid_option_id';
    const min = constraints.minSelections ?? (constraints.required ? 1 : 0);
    const max = constraints.maxSelections ?? Infinity;
    if (ids.length < min || ids.length > max) return 'selection_constraints';
    if (ids.length > 1 && ids.some(id => option(id).exclusive)) return 'exclusive_selection_constraints';
    return null;
  }
  if (['single_choice', 'dropdown'].includes(group.semanticType)) {
    return answer.type === 'single' && option(answer.optionId) ? null : 'invalid_option_id';
  }
  if (['numeric', 'rating', 'slider'].includes(group.semanticType)) {
    // Models sometimes return a numeric field's value as a string ("4", or a text
    // answer holding digits). Coerce a finite numeric string instead of rejecting.
    if (typeof answer.value === 'string' && answer.value.trim() !== '' && Number.isFinite(Number(answer.value))
        && (answer.type === 'number' || answer.type === 'text')) {
      answer.value = Number(answer.value);
      answer.type = 'number';
    }
    if (answer.type !== 'number' || typeof answer.value !== 'number' || !Number.isFinite(answer.value)) return 'invalid_numeric_answer';
    const v = answer.value;
    if ((constraints.min != null && v < constraints.min) || (constraints.max != null && v > constraints.max)) return 'numeric_constraints';
    if (group.semanticType === 'rating' && !options.some(o => !o.disabled && o.numericValue === v)) return 'invalid_rating_level';
    const step = constraints.step ?? (group.semanticType === 'slider' || group.semanticType === 'numeric' ? 1 : null);
    if (step !== 'any' && step > 0 && Math.abs((v - (constraints.min ?? 0)) / step - Math.round((v - (constraints.min ?? 0)) / step)) > 1e-7) return 'numeric_step_constraints';
    return null;
  }
  if (['text', 'date'].includes(group.semanticType)) {
    if (answer.type !== 'text' || typeof answer.value !== 'string') return 'invalid_text_answer';
    const v = answer.value;
    if ((constraints.required && !v) || (constraints.minLength != null && v.length < constraints.minLength) || (constraints.maxLength != null && v.length > constraints.maxLength)) return 'text_constraints';
    if (constraints.pattern) { try { if (!new RegExp('^(?:' + constraints.pattern + ')$').test(v)) return 'text_pattern_constraints'; } catch { return 'unsupported_text_pattern'; } }
    if (group.semanticType === 'date' && ((constraints.min && v < constraints.min) || (constraints.max && v > constraints.max))) return 'date_constraints';
    return null;
  }
  return 'unsupported_semantic_type:' + group.semanticType;
}

export function typedDecision(group, answer, confidence = 0.9, reason = 'typed_answer') {
  const error = validateTypedAnswer(group, answer);
  return error ? { canHandle: false, reason: error } : {
    canHandle: true, questionGroupId: group.questionGroupId,
    type: answer.type, answer, confidence, reason,
  };
}

export function singleTypedGroup(harvested) {
  if (harvested?.semanticType && Array.isArray(harvested.options)) return harvested;
  const groups = harvested?.questionGroups?.filter(g => g.isVisible !== false) || [];
  return groups.length === 1 && groups[0].semanticType ? groups[0] : null;
}

export function answerMatchesState(group, answer) {
  if (!group || validateTypedAnswer(group, answer)) return false;
  if (answer.type === 'rowMapping') return (group.rows || []).every(row => answerMatchesState(row, answer.rows[row.rowId]));
  if (answer.type === 'single') return group.options.some(o => o.optionId === answer.optionId && (o.checked || o.selected));
  if (answer.type === 'set') {
    const selected = group.options.filter(o => o.checked || o.selected).map(o => o.optionId);
    return selected.length === answer.optionIds.length && selected.every(id => answer.optionIds.includes(id));
  }
  if (answer.type === 'number' && group.semanticType === 'rating') return group.options.some(o => o.numericValue === answer.value && (o.checked || o.selected));
  return group.currentState?.value === answer.value;
}
