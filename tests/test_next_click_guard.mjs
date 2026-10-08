import assert from "node:assert/strict";
import { guardNextClick, resetNextGuard, MAX_BLIND_NEXT } from "../scripts/system1_runner.mjs";

console.log("Testing blind Next-click guard...");

const mk = (scan) => async () => ({ result: { value: scan } });
const clean = { sig: "u|a,b|", errors: [], textHit: null, unansweredRadio: [], emptyRequired: [] };

// Same page, nothing flagged: allow MAX_BLIND_NEXT clicks, deny the next one.
resetNextGuard();
for (let i = 0; i < MAX_BLIND_NEXT; i++) {
  assert.equal((await guardNextClick(mk(clean))).allow, true, `click ${i + 1} allowed`);
}
const third = await guardNextClick(mk(clean));
assert.equal(third.allow, false);
assert.equal(third.reason, "next_not_advancing");

// Page changes (new signature): counter resets.
assert.equal((await guardNextClick(mk({ ...clean, sig: "u2|c|" }))).allow, true);

// Validation error shown after first click on the same page: refuse the second click.
resetNextGuard();
assert.equal((await guardNextClick(mk(clean))).allow, true);
const flagged = await guardNextClick(mk({ ...clean, errors: ["Please answer this question"], unansweredRadio: ["q2"] }));
assert.equal(flagged.allow, false);
assert.equal(flagged.reason, "validation_unanswered");
assert.deepEqual(flagged.scan.unansweredRadio, ["q2"]);

// Strict (interstitial) mode refuses immediately when a visible group is unanswered.
resetNextGuard();
const strict = await guardNextClick(mk({ ...clean, unansweredRadio: ["q1"] }), { strict: true });
assert.equal(strict.allow, false);

// Scan failure must never block.
resetNextGuard();
assert.equal((await guardNextClick(async () => { throw new Error("cdp down"); })).allow, true);

console.log("PASS test_next_click_guard");
