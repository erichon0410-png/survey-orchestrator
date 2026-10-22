// scripts/harvest_controls.mjs — System 1 Fast Control Harvester
//
// In-page atomic control harvesting inspired by jev-ultrafast/snapshot.js.
// Extracts visible, actionable controls (<1,200 tokens) via a single BiDi script.evaluate
// call instead of serializing the full 25k-token accessibility tree.

import { browserActions } from "./bidi_control.mjs";

/**
 * Returns a standalone JavaScript snippet that extracts actionable visible controls
 * directly in the browser context.
 */
export function getHarvestScript() {
  return `(() => {
  const elements = Array.from(document.querySelectorAll("a, button, input, select, textarea, [role]"));
  const visibleControls = [];

  function getLabel(el) {
    if (el.getAttribute("aria-label")) return el.getAttribute("aria-label").trim();
    if (el.getAttribute("aria-labelledby")) {
      const labelledBy = document.getElementById(el.getAttribute("aria-labelledby"));
      if (labelledBy) return (labelledBy.innerText || labelledBy.textContent || "").trim();
    }
    if (el.labels && el.labels.length > 0) {
      const texts = Array.from(el.labels).map(l => (l.innerText || l.textContent || "").trim()).filter(Boolean);
      if (texts.length > 0) return texts.join(" ");
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const txt = (parentLabel.innerText || parentLabel.textContent || "").trim();
      if (txt) return txt;
    }
    if (el.id) {
      try {
        const siblingLabel = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (siblingLabel) {
          const txt = (siblingLabel.innerText || siblingLabel.textContent || "").trim();
          if (txt) return txt;
        }
      } catch {}
    }
    const container = el.closest(".clickableCell, .fir-choice, label, [class*='card-outer'], [class*='option'], [class*='choice'], [class*='item']") || (el.type === "radio" || el.type === "checkbox" ? el.parentElement : null);
    if (container) {
      const txt = (container.innerText || container.textContent || "").trim();
      if (txt) return txt.slice(0, 100);
    }
    if (el.placeholder) return el.placeholder.trim();
    if (el.value && (el.type === "submit" || el.type === "button")) return el.value.trim();
    if (el.innerText && el.innerText.trim()) return el.innerText.trim().slice(0, 100);
    if (el.title) return el.title.trim();
    return "";
  }

  function getRole(el) {
    const roleAttr = el.getAttribute("role");
    if (roleAttr) return roleAttr.toLowerCase();
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a") return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      if (type === "hidden") return "hidden";
      if (type === "radio") return "radio";
      if (type === "checkbox") return "checkbox";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return tag;
  }

  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    const type = (el.type || "").toLowerCase();
    if (type === "hidden") continue;

    const style = window.getComputedStyle(el);
    const cssVisible = style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    let isVisible = cssVisible;
    if (typeof el.checkVisibility === "function") {
      isVisible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || cssVisible;
    }

    let rect = el.getBoundingClientRect();
    // Fallback for custom checkboxes / radio buttons styled off-screen (e.g. left: -9999px) or zero/micro-sized (e.g. 1x1px)
    if (!isVisible || rect.width <= 10 || rect.height <= 10 || rect.left < 0 || rect.top < 0) {
      const lbl = el.id ? (document.querySelector('label[for="' + CSS.escape(el.id) + '"]') || document.querySelector('label[for="' + el.id + '"]')) : null;
      const parent = lbl || el.closest("label, [class*='option'], [class*='choice'], [class*='item'], .fir-choice, .clickableCell, [class*='card-outer']") || (el.parentElement && (el.role === "radio" || type === "radio" || type === "checkbox") ? el.parentElement : null);
      if (parent) {
        const pRect = parent.getBoundingClientRect();
        if (pRect.width > 0 && pRect.height > 0 && pRect.left >= 0 && pRect.top >= 0) {
          rect = pRect;
          isVisible = true;
        }
      }
    }
    if (!isVisible) continue;
    if (rect.width <= 0 || rect.height <= 0 || rect.left < 0) continue;

    const role = getRole(el);
    if (role === "hidden") continue;

    const label = getLabel(el);
    const checked = !!el.checked || el.getAttribute("aria-checked") === "true" || (typeof el.className === "string" && (el.className.includes("answerClick") || el.className.includes("cf-selected") || el.className.includes("answer--click")));
    const value = el.value || "";
    const disabled = el.disabled || el.getAttribute("aria-disabled") === "true";
    const clsStr = typeof el.className === "string" ? el.className.trim() : (typeof el.className?.baseVal === "string" ? el.className.baseVal.trim() : "");
    const isBack = /\\b(back|prev|previous)\\b/i.test(label) || /\\b(back|prev)\\b/i.test(clsStr) || label === "<" || /back/i.test(el.id || "");
    const headerEl = el.closest("header, nav, #header, #sbHeader, [role='navigation'], .sb-header, .site-header, .main-nav");
    const isInHeaderOrNav = !!headerEl && !['BODY', 'HTML', 'MAIN'].includes(headerEl.tagName) && !headerEl.className?.includes?.('without-');
    const isButtonLike = role === "button" || tag === "button" || (tag === "input" && (type === "submit" || type === "button")) || role === "link" || tag === "a";
    const isNotOptionOrInput = role !== "radio" && type !== "radio" && role !== "checkbox" && type !== "checkbox" && role !== "textbox" && tag !== "textarea";
    const authAncestors = [];
    let authAncestor = el.parentElement;
    while (authAncestor) {
      authAncestors.push(authAncestor);
      authAncestor = authAncestor.parentElement;
    }
    const isAuthSocialLogin = /\bcontinue with (google|facebook|apple|twitter)\b/i.test(label) ||
      authAncestors.some(ancestor => /\b(login|signin|auth|oauth|account)\b/i.test(
        (ancestor.id || "") + " " + (typeof ancestor.className === "string" ? ancestor.className : "")
      ));
    const isSubmitOrNext = isButtonLike && isNotOptionOrInput && !isBack && !isInHeaderOrNav && !isAuthSocialLogin && (
      (label.length <= 40 && /\\b(next|continue|submit|proceed|forward|done|finish|agree|accept)\\b/i.test(label)) ||
      /^[➔→>»▶\\s]+$/.test(label) ||
      /\\b(next|continue|arrow|submit|forward|agree|accept)\\b/i.test(clsStr) ||
      /\\b(next|continue|submit|forward|agree|accept)\\b/i.test(el.id || "") ||
      (type === "submit" && !/^(shop|search|earn|menu|cancel|close|help|support|faq|more)$/i.test(label.trim()))
    );

    const safeId = el.id ? (window.CSS && CSS.escape ? "#" + CSS.escape(el.id) : '[id="' + el.id.replace(/"/g, '\\"') + '"]') : "";
    const safeName = el.name ? tag + '[name="' + el.name.replace(/"/g, '\\"') + '"]' : "";
    const safeCls = clsStr ? "." + clsStr.trim().split(/\\s+/).filter(c => c && !c.includes(":") && !c.includes("[") && !c.includes("]")).join(".") : "";
    const elSelector = safeId || safeName || safeCls;

    if (disabled) {
      if (isSubmitOrNext) {
        visibleControls.push({
          role: "button",
          label: label || "Continue",
          tag,
          type,
          id: el.id || "",
          name: el.name || "",
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          isCenter: true,
          checked,
          value,
          disabled: true,
          selector: elSelector,
          isSubmitOrNext: true,
        });
      }
      continue;
    }

    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);

    visibleControls.push({
      role,
      label,
      tag,
      type,
      id: el.id || "",
      name: el.name || "",
      x,
      y,
      left: Math.round(rect.left),
      top: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      isCenter: true,
      checked,
      value,
      selector: elSelector,
      isSubmitOrNext,
    });
  }

  function extractQuestion() {
    const headings = Array.from(document.querySelectorAll("h1, h2, h3, [role='heading'], legend, .question-text, [class*='question'], [class*='prompt'], [class*='title']"));
    for (const h of headings) {
      const text = (h.innerText || h.textContent || "").trim();
      if (text && text.length > 5 && !/^(answer|play|shop|surveys|swagbucks|welcome)/i.test(text)) {
        return text;
      }
    }
    return "";
  }

  // Extract visible question groups (e.g. SurveyGizmo, Qualtrics, Decipher, HTML radio groups)
  const questionGroups = [];
  const radioMap = new Map();
  const allRadios = Array.from(document.querySelectorAll('input[type=radio], [role="radio"]'));
  for (const r of allRadios) {
    const isAria = r.getAttribute("role") === "radio";
    const gridRow = r.closest("tr, [role='row'], .cf-grid__row, .cf-desktop-grid__answer, [class*='grid__answer'], [class*='grid-row'], [class*='table-layout__row']");
    const container = gridRow || r.closest("fieldset, .sg-question, .QuestionOuter, .cf-question, [class*='question-container'], [class*='question-wrapper']") || r.closest("[role='radiogroup']") || r.closest("form > div");
    const name = r.name || (gridRow && r.id ? r.id.replace(/_[0-9]+_control$/, "").replace(/~[0-9]+$/, "") : (container && container.id ? container.id : (isAria ? (r.id ? r.id.replace(/_[0-9]+_control$/, "").replace(/~[0-9]+$/, "") : "aria_radiogroup") : "unnamed")));
    if (!radioMap.has(name)) {
      const isVis = container ? (window.getComputedStyle(container).display !== "none" && window.getComputedStyle(container).visibility !== "hidden" && container.getBoundingClientRect().height > 10) : true;
      let title = "";
      if (gridRow) {
        const rowTitleEl = gridRow.querySelector('.cf-table-layout__row-header, .cf-grid__row-text, td:first-child, th, [class*="row-header"], [class*="row-text"]') || gridRow;
        title = (rowTitleEl ? (rowTitleEl.innerText || rowTitleEl.textContent || "") : "").split('\\n')[0].replace(/Please select an answer\\.?/gi, "").trim().replace(/\\s+/g, " ");
      }
      if (!title) {
        const titleEl = container ? (container.querySelector("legend, .sg-question-title, .cf-question__text, .cf-question__title, [class*='question-title'], [class*='question-text'], h1, h2, h3, h4") || container.closest(".cf-question, fieldset, form > div")?.querySelector("legend, .sg-question-title, .cf-question__text, .cf-question__title, [class*='question-title'], [class*='question-text'], h1, h2, h3, h4")) : null;
        title = (titleEl ? (titleEl.innerText || titleEl.textContent || "") : "").replace(/This question is required\\.?/gi, "").trim().replace(/\\s+/g, " ");
      }
      radioMap.set(name, {
        name,
        title,
        isVisible: isVis,
        hasChecked: false,
        options: []
      });
    }
    const grp = radioMap.get(name);
    const checked = !!r.checked || r.getAttribute("aria-checked") === "true";
    if (checked) grp.hasChecked = true;
    const lbl = (r.id ? document.querySelector('label[for="' + CSS.escape(r.id) + '"]') : null) || r.labels?.[0] || r.closest('label, .cf-list__item, li') || r;
    let labelTxt = getLabel(r) || (r.closest(".cf-list__item, li, label, .cf-radio-wrapper")?.innerText || lbl?.innerText || lbl?.textContent || r.value || "").trim();
    if (gridRow && grp.title && r.getAttribute("aria-label")) {
      const stripped = r.getAttribute("aria-label").replace(grp.title, "").trim();
      if (stripped && stripped.length < labelTxt.length) {
        labelTxt = stripped;
      }
    }
    const sel = r.id ? "#" + CSS.escape(r.id) : (lbl && lbl.getAttribute && lbl.getAttribute('for') ? 'label[for="' + CSS.escape(r.id) + '"]' : (r.name ? 'input[name="' + CSS.escape(r.name) + '"][value="' + CSS.escape(r.value) + '"]' : ""));
    let rect = r.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || rect.left < 0) {
      const parent = lbl || r.parentElement;
      if (parent) rect = parent.getBoundingClientRect();
    }
    grp.options.push({
      role: "radio",
      type: "radio",
      id: r.id,
      name: r.name || name,
      value: r.value || "",
      checked,
      label: labelTxt,
      selector: sel,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      isCenter: true,
      isSubmitOrNext: false,
    });
  }

  for (const grp of radioMap.values()) {
    if (grp.isVisible && grp.options.length > 0) {
      questionGroups.push(grp);
    }
  }

  // Include standalone visible text inputs (e.g. Age, Zip code, DOB)
  const allTextInputs = Array.from(document.querySelectorAll("input[type=text], input[type=number], input[type=tel], input:not([type])")).filter(inp => {
    const s = window.getComputedStyle(inp);
    if (s.display === "none" || s.visibility === "hidden" || inp.disabled) return false;
    if (inp.name && inp.name.includes("other")) return false;
    return true;
  });

  for (const inp of allTextInputs) {
    const container = inp.closest("fieldset, .sg-question, .QuestionOuter, .cf-question, [class*='question-container'], [class*='question-wrapper']") || inp.closest("form > div");
    const isVis = container ? (window.getComputedStyle(container).display !== "none" && window.getComputedStyle(container).visibility !== "hidden" && container.getBoundingClientRect().height > 10) : true;
    if (!isVis) continue;
    const titleEl = container ? container.querySelector("legend, .sg-question-title, .cf-question__text, .cf-question__title, [class*='question-title'], [class*='question-text'], h1, h2, h3, h4, label") : null;
    let title = (titleEl ? (titleEl.innerText || titleEl.textContent || "") : "").replace(/This question is required\\.?/gi, "").trim().replace(/\\s+/g, " ");
    let rect = inp.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      const parent = inp.parentElement;
      if (parent) rect = parent.getBoundingClientRect();
    }
    const sel = inp.id ? "#" + CSS.escape(inp.id) : (inp.name ? 'input[name="' + CSS.escape(inp.name) + '"]' : "");
    questionGroups.push({
      name: inp.name || inp.id || "text_input",
      title: title || extractQuestion(),
      isVisible: true,
      hasChecked: !!inp.value,
      type: "text",
      options: [{
        role: "textbox",
        tag: "input",
        type: "text",
        id: inp.id,
        name: inp.name,
        value: inp.value || "",
        label: getLabel(inp) || title || "Text input",
        selector: sel,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        isCenter: true,
        isSubmitOrNext: false,
      }],
    });
  }

  // Include visible select dropdowns (e.g. Age, State, Gender, Education)
  const allSelects = Array.from(document.querySelectorAll("select")).filter(sel => {
    const s = window.getComputedStyle(sel);
    if (s.display === "none" || s.visibility === "hidden" || sel.disabled) return false;
    return true;
  });

  for (const sel of allSelects) {
    const container = sel.closest("fieldset, .sg-question, .QuestionOuter, [class*='question-container'], [class*='question-wrapper']") || sel.closest("form > div");
    const isVis = container ? (window.getComputedStyle(container).display !== "none" && window.getComputedStyle(container).visibility !== "hidden" && container.getBoundingClientRect().height > 10) : true;
    if (!isVis) continue;
    const titleEl = container ? container.querySelector("legend, .sg-question-title, [class*='question-title'], h1, h2, h3, h4, label") : null;
    let title = (titleEl ? (titleEl.innerText || titleEl.textContent || "") : (sel.getAttribute("aria-label") || "")).replace(/This question is required\.?/gi, "").trim().replace(/\\s+/g, " ");
    let rect = sel.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      const parent = sel.parentElement;
      if (parent) rect = parent.getBoundingClientRect();
    }
    const selCss = sel.id ? "#" + CSS.escape(sel.id) : (sel.name ? "select[name='" + CSS.escape(sel.name) + "']" : "select");
    const optList = Array.from(sel.options).filter(o => o.value !== "" && o.value !== "-1" && !o.disabled).map(o => ({
      role: "option",
      type: "option",
      tag: "option",
      value: o.value,
      label: (o.text || o.innerText || o.value).trim(),
      selected: o.selected,
      selector: selCss,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      isCenter: true,
      isSubmitOrNext: false,
    }));

    if (optList.length > 0) {
      questionGroups.push({
        name: sel.name || sel.id || "select_dropdown",
        title: title || extractQuestion(),
        isVisible: true,
        hasChecked: !!sel.value && sel.value !== "" && sel.value !== "-1",
        type: "select",
        selector: selCss,
        options: optList,
      });

      for (const opt of optList) {
        visibleControls.push(opt);
      }
    }
  }

  const consentCheckboxes = [];
  const allCheckboxes = Array.from(document.querySelectorAll('input[type="checkbox"]'));
  for (const cb of allCheckboxes) {
    const parent = cb.closest("label, div, p");
    const parentText = (parent ? (parent.innerText || parent.textContent || "") : (cb.name || cb.id || "")).trim();
    if (/consent|terms|privacy|agree|certify|confirm/i.test(parentText)) {
      const lbl = (cb.id ? document.querySelector('label[for="' + CSS.escape(cb.id) + '"]') : null) || cb.labels?.[0] || parent;
      let rect = cb.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        if (lbl) rect = lbl.getBoundingClientRect();
      }
      consentCheckboxes.push({
        role: "checkbox",
        type: "checkbox",
        id: cb.id,
        name: cb.name,
        checked: cb.checked,
        label: parentText.slice(0, 120),
        selector: cb.id ? "#" + CSS.escape(cb.id) : (cb.name ? 'input[name="' + CSS.escape(cb.name) + '"]' : ""),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        isCenter: true,
        isSubmitOrNext: false,
      });
    }
  }

  return {
    url: location.href,
    isConsentPage: /[/]consent[/]/i.test(location.href),
    question: extractQuestion(),
    controls: visibleControls,
    questionGroups,
    consentCheckboxes
  };
})()`;
}

/**
 * Formats an array of harvested controls into a compact, human/LLM-readable table.
 */
export function formatControlsTable(controls) {
  if (!controls || controls.length === 0) return "No actionable controls found.";
  return controls
    .map(
      (c, i) =>
        `[${i + 1}] role=${c.role} label="${c.label}" pos=(${c.x},${c.y}) size=${c.w}x${c.h}${
          c.checked ? " checked" : ""
        }${c.isSubmitOrNext ? " [NEXT/SUBMIT]" : ""}`
    )
    .join("\n");
}

/**
 * Harvests visible, actionable controls in the selected browsing context.
 *
 * @param {Object|Function} client - BidiClient or legacy injected send function
 * @param {Object} options - BiDi context binding
 * @returns {Promise<{
 *   question: string,
 *   controls: Array,
 *   nextButton: Object|null,
 *   radios: Array,
 *   checkboxes: Array,
 *   inputs: Array,
 *   totalCount: number,
 *   table: string
 * }>}
 */
export async function harvestControls(client, options = {}) {
  let raw;
  try {
    raw = await browserActions(client, options.context).evaluate(getHarvestScript());
  } catch (error) {
    if (typeof client !== "function") throw error;
    throw new Error(`harvestControls evaluation failed: ${error.message || error}`);
  }
  const controls = Array.isArray(raw) ? raw : (raw?.controls || []);
  const question = typeof raw?.question === "string" ? raw.question : "";
  const url = typeof raw?.url === "string" ? raw.url : "";
  const isRealButton = (c) => c && (c.role === "button" || c.tag === "button" || (c.tag === "input" && (c.type === "submit" || c.type === "button")));
  const nextButton = controls.find((c) => c.isSubmitOrNext && !c.disabled && isRealButton(c)) ||
                     controls.find((c) => c.isSubmitOrNext && isRealButton(c)) || null;
  const radios = controls.filter((c) => c.role === "radio");
  const checkboxes = controls.filter((c) => c.role === "checkbox");
  const inputs = controls.filter((c) => c.role === "textbox");
  const questionGroups = Array.isArray(raw?.questionGroups) ? raw.questionGroups : [];
  const consentCheckboxes = Array.isArray(raw?.consentCheckboxes) ? raw.consentCheckboxes : [];
  const table = formatControlsTable(controls);

  return {
    question,
    url,
    isConsentPage: raw?.isConsentPage === true,
    controls,
    nextButton,
    radios,
    checkboxes,
    inputs,
    questionGroups,
    consentCheckboxes,
    totalCount: controls.length,
    table,
  };
}
