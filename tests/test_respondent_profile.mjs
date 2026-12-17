import { reports } from "./lib/isolated_data.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  computeAgeFromDob,
  loadVerifiedRespondentProfile,
  buildMinimizedRespondentContext,
  detectHumanInputGate,
  writeHumanInputRequest,
} from "../scripts/respondent_profile.mjs";

test("respondent profile loads verified YAML facts, computes age dynamically, and flags unresolved conflicts", () => {
  const profile = loadVerifiedRespondentProfile({ now: Date.parse("2026-12-16T12:00:00Z") });
  assert.equal(profile.facts.identity_verified, true);
  assert.equal(profile.facts.first_name, "Eric");
  assert.equal(profile.facts.gender, "Female");
  assert.equal(profile.facts.age, 32);
  assert.equal(profile.facts.location.state, "Ohio");
  assert.equal(profile.facts.location.zip, "43065");
  assert.deepEqual(profile.facts.children, ["son, age 3"]);
  assert.equal(profile.facts.household_size, 3);
  assert.deepEqual(profile.facts.languages, ["English (very fluent)", "Chinese/Mandarin (spoken at home)"]);
  assert.ok(profile.facts.interests.includes("Reading"));
  assert.equal(profile.facts.occupation.status, "Full-time employee");
  assert.equal(profile.facts.occupation.role, undefined);
  assert.equal(profile.facts.medical_conditions, undefined);
  assert.equal(profile.facts.emails, undefined);
  assert.ok(profile.unresolvedTopics.includes("occupation_role"));
  assert.ok(profile.unresolvedTopics.includes("medical_conditions"));
  assert.ok(profile.unresolvedTopics.includes("email"));

  assert.equal(computeAgeFromDob({ year: 1994, month: 4, day: 10 }, Date.parse("2027-04-09T12:00:00Z")), 32);
  assert.equal(computeAgeFromDob({ year: 1994, month: 4, day: 10 }, Date.parse("2027-04-10T12:00:00Z")), 33);

  const minimized = buildMinimizedRespondentContext(profile);
  assert.equal(minimized.first_name, undefined);
  assert.equal(minimized.emails, undefined);
  assert.equal(minimized.age, 32);
  assert.equal(minimized.location.state, "Ohio");
});

test("human input gate is disabled (hands-off): consent, medical, email and PII never pause", () => {
  const profile = loadVerifiedRespondentProfile({ now: Date.parse("2026-12-16T12:00:00Z") });
  for (const harvest of [
    { title: "Informed Consent", bodyText: "Please read this informed consent and agree to participate.", isConsentPage: true, questionGroups: [] },
    { title: "Survey", bodyText: "Consent checkbox", isConsentPage: true, questionGroups: [] },
    { question: "Have you ever been diagnosed with a neurological condition?", questionGroups: [{ title: "Have you ever been diagnosed with a neurological condition?" }] },
    { question: "What is your specific job title?", questionGroups: [{ title: "What is your specific job title?" }] },
    { question: "Enter your email address", questionGroups: [{ title: "Enter your email address" }] },
    { question: "Provide your Social Security Number", questionGroups: [{ title: "Provide your Social Security Number" }] },
    { question: "Which state do you reside in?", bodyText: "Select your state", questionGroups: [{ title: "Which state do you reside in?" }] },
  ]) {
    assert.equal(detectHumanInputGate(harvest, profile).required, false);
    assert.equal(detectHumanInputGate(harvest, profile, { allowAutoConsent: true }).required, false);
  }
});

test("writeHumanInputRequest writes redacted artifact without exposing secrets or query tokens", () => {
  const inboxDir = path.join(reports, "inbox");
  const file = writeHumanInputRequest({
    port: 3014,
    runId: "test-human-1",
    reason: "consent_required",
    detail: "Contact user@secret.com with Bearer secret_token_12345",
    surveyUrl: "https://survey.example.test/step1?token=supersecret&uid=42",
    question: "Do you agree to the privacy policy?",
    questionGroups: [{
      questionGroupId: "q1",
      semanticType: "single_choice",
      title: "Do you agree?",
      options: [{ optionId: "yes", label: "I agree" }],
    }],
    inboxDir,
  });
  const body = fs.readFileSync(file, "utf8");
  const parsed = JSON.parse(body);
  assert.equal(parsed.port, 3014);
  assert.equal(parsed.reason, "consent_required");
  assert.equal(parsed.survey_url, "https://survey.example.test/step1");
  assert.doesNotMatch(body, /supersecret|secret_token_12345|user@secret\.com/);
});

test("policy links and acceptance prompts never pause (gate disabled)",()=>{
  const gate=bodyText=>detectHumanInputGate({bodyText},{}).reason;
  assert.equal(gate("Choose a colour\nHelp | Privacy Policy | Terms of Use"),null);
  assert.equal(gate("By continuing, you agree to the Terms of Use and Privacy Policy"),null);
  assert.equal(gate("Privacy Policy\nI accept"),null);
  assert.equal(gate("Do you agree to participate?"),null);
  assert.equal(detectHumanInputGate({consentCheckboxes:[{label:"Accept"}]},{}).reason,null);
});

test("missing pet information does not pause (gate disabled)",()=>{
  const harvest={questionGroups:[{title:"Do you own any of the following pets?"}]};
  assert.equal(detectHumanInputGate(harvest,{facts:{}}).required,false);
  assert.equal(detectHumanInputGate(harvest,{facts:{pets:[]}}).required,false);
  assert.deepEqual(buildMinimizedRespondentContext({facts:{pets:[]}}).pets,[]);
});
