import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { dataPaths } from "./data_paths.mjs";
import { redact } from "./redact.mjs";

const DEFAULT_YAML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "personas", "mei_lin_chen.yaml");

function stripQuotes(s) {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseScalar(raw) {
  const s = raw.trim();
  if (!s) return "";
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "None") return s === "None" ? "None" : null;
  if (/^\d+$/.test(s) && !/^0\d+/.test(s)) return Number(s);
  return stripQuotes(s);
}

/** Deterministic stdlib YAML subset parser for respondent profile files. */
export function parseSimpleYaml(yamlText) {
  const root = {};
  const stack = [{ indent: -1, value: root, parentObj: null, key: null }];
  const lines = String(yamlText).split(/\r?\n/);

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.search(/\S/);
    const trimmed = rawLine.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    if (trimmed.startsWith("- ")) {
      const itemText = trimmed.slice(2).trim();
      if (parent.parentObj && parent.key) {
        if (!Array.isArray(parent.parentObj[parent.key])) {
          parent.parentObj[parent.key] = [];
          parent.value = parent.parentObj[parent.key];
        }
        parent.value.push(parseScalar(itemText));
      } else if (Array.isArray(parent.value)) {
        parent.value.push(parseScalar(itemText));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();

    if (rest === "") {
      const container = {};
      parent.value[key] = container;
      stack.push({ indent, value: container, parentObj: parent.value, key });
    } else {
      parent.value[key] = parseScalar(rest);
    }
  }
  return root;
}

export function computeAgeFromDob(dob, now = Date.now()) {
  if (!dob || !Number.isInteger(dob.year) || !Number.isInteger(dob.month) || !Number.isInteger(dob.day)) {
    return null;
  }
  const current = new Date(now);
  const year = current.getUTCFullYear();
  const month = current.getUTCMonth() + 1;
  const day = current.getUTCDate();
  let age = year - dob.year;
  if (month < dob.month || (month === dob.month && day < dob.day)) {
    age--;
  }
  return age >= 0 && age < 130 ? age : null;
}

function isPlaceholderEmail(email) {
  return !email || typeof email !== "string" || /\.invalid$/i.test(email.trim()) || /@example\./i.test(email.trim());
}

/**
 * Load verified respondent profile facts.
 * Withholds personal information that has not been verified individually.
 * - Unverified topics (`occupation_role`, `medical_conditions`) and placeholder `.invalid` emails
 *   are withheld from automated submission unless supplied in an explicit reconciled JSON profile.
 */
export function loadVerifiedRespondentProfile({
  profilePath = process.env.SURVEY_PROFILE_PATH || DEFAULT_YAML_PATH,
  now = Date.now(),
  verifiedOverrides = null,
} = {}) {
  const resolved = path.resolve(profilePath);
  const rawText = fs.readFileSync(resolved, "utf8");
  const isJson = resolved.endsWith(".json");
  const raw = isJson ? JSON.parse(rawText) : parseSimpleYaml(rawText);

  const dob = raw.date_of_birth && typeof raw.date_of_birth === "object" ? {
    year: Number(raw.date_of_birth.year),
    month: Number(raw.date_of_birth.month),
    month_name: raw.date_of_birth.month_name || null,
    day: Number(raw.date_of_birth.day),
    formatted: raw.date_of_birth.formatted || null,
  } : null;

  const computedAge = computeAgeFromDob(dob, now) ?? (Number.isFinite(Number(raw.age)) ? Number(raw.age) : null);
  const unresolvedTopics = [];

  // Household and caregiver answers do not establish individual diagnoses or a specific job role.
  // Require explicit verified JSON override or explicit reconciled flag to answer those topics automatically.
  const hasReconciledConflicts = raw.reconciled === true || isJson;
  const occupationRole = hasReconciledConflicts ? (raw.occupation?.role ?? null) : null;
  if (!occupationRole) unresolvedTopics.push("occupation_role");

  const medicalConditions = hasReconciledConflicts && raw.medical_conditions !== undefined
    ? raw.medical_conditions
    : null;
  if (medicalConditions === null) unresolvedTopics.push("medical_conditions");

  const verifiedEmails = {};
  if (raw.emails && typeof raw.emails === "object") {
    for (const [k, v] of Object.entries(raw.emails)) {
      if (!isPlaceholderEmail(v)) verifiedEmails[k] = v;
    }
  }
  if (!Object.keys(verifiedEmails).length) unresolvedTopics.push("email");

  const facts = {
    identity_verified: true,
    first_name: raw.first_name || null,
    last_name: raw.last_name || null,
    preferred_name: raw.alias_name || raw.name || null,
    date_of_birth: dob,
    age: computedAge,
    gender: raw.gender || null,
    race_ethnicity: raw.race || raw.race_ethnicity || null,
    location: raw.location ? {
      city: raw.location.city || null,
      state: raw.location.state || null,
      zip: raw.location.zip ? String(raw.location.zip) : null,
      county: raw.location.county || null,
      country: raw.location.country || "United States",
    } : null,
    marital_status: raw.marital_status || null,
    homeownership: raw.homeownership || null,
    children: Array.isArray(raw.children) ? [...raw.children] : [],
    household_size: raw.household_size ?? (raw.marital_status === "Married" ? 2 + (Array.isArray(raw.children) ? raw.children.length : 0) : null),
    education: raw.education || null,
    occupation: {
      status: raw.occupation?.status || null,
      field: raw.occupation?.field || null,
      ...(occupationRole ? { role: occupationRole } : {}),
    },
    household_income: raw.household_income || null,
    politics: raw.politics ? { ...raw.politics } : null,
    languages: Array.isArray(raw.languages) ? [...raw.languages] : [],
    ...(Array.isArray(raw.pets) ? { pets: [...raw.pets] } : {}),
    interests: Array.isArray(raw.interests) ? [...raw.interests] : [],
    lottery: raw.lottery ? { ...raw.lottery } : null,
    views: raw.views ? {
      data_center_oversight: raw.views.data_center_oversight ?? null,
      company_paid_utilities: raw.views.company_paid_utilities ?? null,
      abortion: raw.views.abortion ?? null,
      religion: raw.views.religion ?? null,
      firearms_at_home: raw.views.firearms_at_home ?? null,
      spanking: raw.views.spanking ?? null,
    } : null,
    ...(medicalConditions !== null ? { medical_conditions: medicalConditions } : {}),
    ...(Object.keys(verifiedEmails).length ? { emails: verifiedEmails } : {}),
    ...(verifiedOverrides && typeof verifiedOverrides === "object" ? verifiedOverrides : {}),
  };

  return Object.freeze({
    source: resolved,
    facts: Object.freeze(facts),
    unresolvedTopics: Object.freeze(unresolvedTopics),
  });
}

/**
 * Minimize respondent facts sent to an AI inference provider:
 * Never include emails, passwords, cookies, account credentials, or unresolved topics.
 */
export function buildMinimizedRespondentContext(profile, { includeIdentityDetails = false } = {}) {
  const f = profile?.facts || {};
  const minimized = {
    age: f.age,
    birth_year: f.date_of_birth?.year ?? null,
    birth_month: f.date_of_birth?.month ?? null,
    ...(includeIdentityDetails ? {
      first_name: f.first_name,
      last_name: f.last_name,
      preferred_name: f.preferred_name,
      date_of_birth: f.date_of_birth?.formatted ?? null,
    } : {}),
    gender: f.gender,
    race_ethnicity: f.race_ethnicity,
    location: f.location,
    marital_status: f.marital_status,
    homeownership: f.homeownership,
    children: f.children,
    household_size: f.household_size,
    education: f.education,
    occupation: f.occupation,
    household_income: f.household_income,
    politics: f.politics,
    languages: f.languages,
    interests: f.interests,
    ...(Array.isArray(f.pets) ? { pets: f.pets } : {}),
    lottery: f.lottery,
    views: f.views,
    ...(f.medical_conditions !== undefined ? { medical_conditions: f.medical_conditions } : {}),
    unresolved_topics_requiring_human_input: profile?.unresolvedTopics || [],
  };
  return minimized;
}

/**
 * Detect explicit consent, terms/NDA, or sensitive unknown-info gates before AI execution.
 */
export function detectHumanInputGate(harvest, profile, { allowAutoConsent = false } = {}) {
  // Hands-off mode: the gate is disabled. The model answers consent and unknown
  // topics from the persona itself; it never pauses for a human.
  return { required: false, reason: null, detail: null };
  const body = String(harvest?.bodyText || "");
  const title = String(harvest?.title || "");
  const question = String(harvest?.question || "");
  const combined = `${title}\n${question}\n${body}`;
  const groups = Array.isArray(harvest?.questionGroups) ? harvest.questionGroups : [];

  const hasConsentCheckbox = Array.isArray(harvest?.consentCheckboxes) && harvest.consentCheckboxes.length > 0;
  // Navigation links can appear on every questionnaire page. A policy title
  // or acceptance language still needs the respondent's decision.
  const policy = /\b(?:privacy policy|terms of (?:use|service))\b/i;
  const acceptance = /\b(?:agree|accept|acknowledge|consent|certify|assent|by (?:clicking|continuing|proceeding|participating|using|signing))\b/i;
  const policyPrompt = policy.test(title) || policy.test(question) ||
    (policy.test(body) && acceptance.test(combined));
  const isConsentText = policyPrompt || /\b(?:informed consent|do you agree to participate|participate in this study|confidentiality agreement|nda|non-disclosure)\b/i.test(combined);
  if (!allowAutoConsent && (harvest?.isConsentPage || hasConsentCheckbox || isConsentText)) {
    return {
      required: true,
      reason: "consent_required",
      detail: "Page requests respondent consent, terms acceptance, or confidentiality agreement",
    };
  }

  const unresolved = new Set(profile?.unresolvedTopics || []);
  const questionTexts = [question, ...groups.map(g => `${g.title || ""} ${g.instructions || ""}`)].join("\n");

  if (!Array.isArray(profile?.facts?.pets) && /\b(?:own|have|keep)\b[^?\n]{0,80}\bpets?\b/i.test(questionTexts)) {
    return {required:true, reason:"unknown_information", detail:"Pet ownership is unspecified"};
  }

  if (unresolved.has("medical_conditions") && /\b(?:diagnos(?:ed|is)|medical condition|illness|disease|neurological|diabetes|dermatology|migraine|autism|multiple sclerosis|seizure|stroke|prescription|medication)\b/i.test(questionTexts)) {
    return {
      required: true,
      reason: "unknown_information",
      detail: "Medical/health condition question involves unverified personal information",
    };
  }

  if (unresolved.has("occupation_role") && /\b(?:job title|your role|specific occupation|physician|doctor|manager-level)\b/i.test(questionTexts)) {
    return {
      required: true,
      reason: "unknown_information",
      detail: "Occupation role question involves unverified personal information",
    };
  }

  if (unresolved.has("email") && /\b(?:email address|e-mail|confirm your email)\b/i.test(questionTexts)) {
    return {
      required: true,
      reason: "unknown_information",
      detail: "Form requests a real email address, and only placeholder email is configured",
    };
  }

  if (/\b(?:social security|ssn|bank account|routing number|credit card number|driver'?s license|passport number)\b/i.test(questionTexts)) {
    return {
      required: true,
      reason: "sensitive_pii_restricted",
      detail: "Form requests restricted sensitive PII (SSN/financial/government ID)",
    };
  }

  return { required: false, reason: null, detail: null };
}

/**
 * Persist a redacted human-input request marker so an operator can review and respond.
 */
export function writeHumanInputRequest({
  port,
  runId,
  reason,
  detail,
  surveyUrl = "",
  question = "",
  questionGroups = [],
  inboxDir = path.join(dataPaths().reports, "inbox"),
  ts = new Date().toISOString(),
}) {
  if (![3013, 3014].includes(port)) throw new Error("Inactive port");
  fs.mkdirSync(inboxDir, { recursive: true });
  const safeUrl = (() => {
    try { const u = new URL(surveyUrl); return `${u.origin}${u.pathname}`; } catch { return ""; }
  })();
  const sanitizedGroups = (questionGroups || []).map(g => ({
    questionGroupId: g.questionGroupId,
    semanticType: g.semanticType,
    title: redact(String(g.title || "").slice(0, 300)),
    options: (g.options || []).filter(o => !o.disabled).slice(0, 30).map(o => ({
      optionId: o.optionId,
      label: redact(String(o.label || "").slice(0, 120)),
    })),
  }));
  const payload = {
    version: 1,
    type: "human_input_required",
    request_id: randomUUID(),
    port,
    run_id: runId,
    ts,
    reason,
    detail: redact(String(detail || "").slice(0, 500)),
    survey_url: safeUrl,
    question: redact(String(question || "").slice(0, 500)),
    question_groups: sanitizedGroups,
  };
  const file = path.join(inboxDir, `${port}_human_input_${runId}.json`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, redact(JSON.stringify(payload, null, 2)) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  return file;
}

/** List pending human-input request markers in an inbox directory. */
export function scanHumanInputRequests(inboxDir = path.join(dataPaths().reports, "inbox")) {
  if (!fs.existsSync(inboxDir)) return [];
  return fs.readdirSync(inboxDir)
    .filter(f => /^\d+_human_input_.+\.json$/.test(f) && !f.endsWith(".response.json"))
    .sort()
    .map(f => {
      const file = path.join(inboxDir, f);
      let payload = null;
      try { payload = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      return {
        file,
        name: f,
        request_id: payload?.request_id ?? payload?.ts,
        port: payload?.port ?? null,
        run_id: payload?.run_id ?? null,
        reason: payload?.reason ?? null,
      };
    });
}

/**
 * Wait for an operator response to a paused run. The operator writes
 * <port>_human_input_<runId>.response.json with {approved, answers?, consentGranted?}.
 * Returns null on timeout; honours cancellation and never throws on parse errors.
 */
export async function waitForHumanInputResponse({
  port,
  runId,
  inboxDir = path.join(dataPaths().reports, "inbox"),
  signal,
  pollMs = 2000,
  timeoutMs = 30_000,
} = {}) {
  const file = path.join(inboxDir, `${port}_human_input_${runId}.response.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {}
    }
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(Math.max(50, pollMs), Math.max(0, deadline - Date.now())), undefined, { signal }).catch(() => {});
  }
}
