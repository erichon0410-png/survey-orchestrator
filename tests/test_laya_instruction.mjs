// tests/test_laya_instruction.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tryExecuteFastPath } from "../scripts/system1_runner.mjs";

describe("Laya instruction extraction", () => {
  it("tryExecuteFastPath is exported and callable", () => {
    assert.equal(typeof tryExecuteFastPath, "function");
  });
});
