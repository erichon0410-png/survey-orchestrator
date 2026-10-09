import assert from "node:assert/strict";
import test from "node:test";
import * as mouse from "../scripts/stealth_mouse.mjs";
import { generateBezierTrajectory, calculateJitter, getVirtualCursorScript } from "../scripts/stealth_mouse.mjs";

console.log("[test] 1. generateBezierTrajectory generates realistic curve waypoints");
{
  const p0 = { x: 100, y: 100 };
  const p1 = { x: 800, y: 600 };
  const trajectory = generateBezierTrajectory(p0, p1, { minSteps: 8, maxSteps: 14 });

  assert.ok(Array.isArray(trajectory), "trajectory must be an array");
  assert.ok(trajectory.length >= 8 && trajectory.length <= 14, `step count ${trajectory.length} out of bounds [8, 14]`);

  const defaultTrajectory = generateBezierTrajectory(p0, p1);
  assert.ok(defaultTrajectory.length >= 8 && defaultTrajectory.length <= 14, `default step count ${defaultTrajectory.length} out of bounds [8, 14]`);

  // Start and end points
  assert.equal(trajectory[0].x, 100);
  assert.equal(trajectory[0].y, 100);
  assert.equal(trajectory[trajectory.length - 1].x, 800);
  assert.equal(trajectory[trajectory.length - 1].y, 600);

  // Intermediate points have delays
  for (let i = 1; i < trajectory.length; i++) {
    assert.ok(typeof trajectory[i].delayMs === "number" && trajectory[i].delayMs >= 5, "delayMs must be >= 5ms");
    assert.ok(Number.isFinite(trajectory[i].x) && Number.isFinite(trajectory[i].y), "coords must be finite");
  }

  // Non-linear trajectory: check that mid-flight speed is higher than endpoints (ease-in-out)
  const firstInterval = Math.hypot(trajectory[2].x - trajectory[1].x, trajectory[2].y - trajectory[1].y);
  const midIdx = Math.floor(trajectory.length / 2);
  const midInterval = Math.hypot(trajectory[midIdx].x - trajectory[midIdx - 1].x, trajectory[midIdx].y - trajectory[midIdx - 1].y);
  assert.ok(midInterval > firstInterval * 0.8, "mid-flight step distance should exhibit acceleration");
}

console.log("[test] 2. calculateJitter disperses within inner bounds");
{
  const box = { x: 200, y: 300, w: 100, h: 50 };
  for (let i = 0; i < 50; i++) {
    const pt = calculateJitter(box, 0.4);
    // 0.4 jitter factor on center means offset is within ±20% of width and height from center
    // Center is (250, 325). Width 100 -> ±20 px [230, 270]. Height 50 -> ±10 px [315, 335]
    assert.ok(pt.x >= 225 && pt.x <= 275, `pt.x ${pt.x} out of inner box bounds`);
    assert.ok(pt.y >= 310 && pt.y <= 340, `pt.y ${pt.y} out of inner box bounds`);
  }
}

console.log("[test] 3. getVirtualCursorScript provides valid injection script");
{
  const script = getVirtualCursorScript();
  assert.ok(typeof script === "string" && script.length > 200, "script must be non-empty");
  assert.ok(script.includes("codex-virtual-cursor"), "must define #codex-virtual-cursor element");
  assert.ok(script.includes("pointer-events: none"), "must disable pointer events on overlay");
  assert.ok(script.includes("mousemove"), "must listen or hook mouse movement");
}

console.log("PASS: test_stealth_mouse");

test("BiDi dispatch preserves the extension's smoothstep curve and jitter, then clicks once", async t => {
  assert.equal(typeof mouse.stealthBezierDispatchBidi, "function");
  t.mock.method(Math, "random", () => 0.75);
  const context = "tab-03";
  for (const target of [{ x: 150, y: 120 }, { x: 600, y: 400 }, { x: 1400, y: 900 }]) {
    const initial = mouse.currentCursorPos;
    const calls = [];
    const bidi = {
      async pointerMove(x, y, ctx) {
        assert.strictEqual(mouse.currentCursorPos, initial, "state must not advance during movement");
        calls.push({ type: "move", x, y, context: ctx });
      },
      async click(x, y, ctx) {
        assert.strictEqual(mouse.currentCursorPos, initial, "state must not advance before click succeeds");
        calls.push({ type: "click", x, y, context: ctx });
      },
    };
    await mouse.stealthBezierDispatchBidi(bidi, context, target);
    const dx = target.x - initial.x;
    const dy = target.y - initial.y;
    const steps = Math.max(8, Math.min(14, Math.round(Math.hypot(dx, dy) / 45)));
    assert.equal(calls.length, steps + 1);
    for (let i = 1; i <= steps; i++) {
      const s = i / steps;
      const eased = s * s * (3 - 2 * s);
      assert.deepEqual(calls[i - 1], {
        type: "move",
        x: Math.round(initial.x + dx * eased + 0.25),
        y: Math.round(initial.y + dy * eased + 0.25),
        context,
      });
    }
    assert.deepEqual(calls.at(-1), { type: "click", ...target, context });
    assert.deepEqual(mouse.currentCursorPos, target);
    assert.notStrictEqual(mouse.currentCursorPos, initial);
  }
});

test("BiDi pointerMove rejection propagates unchanged and preserves cursor state", async () => {
  assert.equal(typeof mouse.stealthBezierDispatchBidi, "function");
  const initial = mouse.currentCursorPos;
  const original = { ...initial };
  const failure = new Error("BiDi pointerMove failed");
  let moves = 0;
  let clicks = 0;
  await assert.rejects(mouse.stealthBezierDispatchBidi({
    async pointerMove() { if (++moves === 3) throw failure; },
    async click() { clicks++; },
  }, "tab-03", { x: 200, y: 300 }), error => error === failure);
  assert.equal(moves, 3, "abort at the failed step");
  assert.equal(clicks, 0, "never click after failed movement");
  assert.strictEqual(mouse.currentCursorPos, initial);
  assert.deepEqual(mouse.currentCursorPos, original);
});

test("BiDi synchronous movement failure propagates without advancing state or clicking", async () => {
  assert.equal(typeof mouse.stealthBezierDispatchBidi, "function");
  const initial = mouse.currentCursorPos;
  const failure = new Error("Not connected");
  let clicks = 0;
  await assert.rejects(mouse.stealthBezierDispatchBidi({
    pointerMove() { throw failure; },
    click() { clicks++; },
  }, "tab-03", { x: 100, y: 200 }), error => error === failure);
  assert.equal(clicks, 0);
  assert.strictEqual(mouse.currentCursorPos, initial);
});

test("BiDi final click failure propagates unchanged and leaves cursor state untouched", async () => {
  assert.equal(typeof mouse.stealthBezierDispatchBidi, "function");
  const initial = mouse.currentCursorPos;
  const original = { ...initial };
  const failure = new Error("BiDi click failed");
  let moves = 0;
  let clicks = 0;
  await assert.rejects(mouse.stealthBezierDispatchBidi({
    async pointerMove() { moves++; },
    async click() { clicks++; throw failure; },
  }, "tab-04", { x: 250, y: 150 }), error => error === failure);
  assert.ok(moves >= 8 && moves <= 14);
  assert.equal(clicks, 1);
  assert.strictEqual(mouse.currentCursorPos, initial);
  assert.deepEqual(mouse.currentCursorPos, original);
});
