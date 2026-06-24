import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeSkipSets } from "../server/execute";

const base = { buyWalletIds: [] as string[], rotateTargets: [] as (string | undefined)[], done: new Set<string>(), heldIds: new Set<string>(), singleFill: new Set<string>() };

test("skips a buy recorded done in the checkpoint", () => {
  const r = resumeSkipSets({ ...base, buyWalletIds: ["a", "b"], done: new Set(["buy:a"]) });
  assert.deepEqual([...r.buysToSkip], ["a"]);
});

test("chain backstop skips a single-fill buy that already holds tokens (crash before checkpoint flush)", () => {
  const r = resumeSkipSets({ ...base, buyWalletIds: ["a", "b"], heldIds: new Set(["a"]), singleFill: new Set(["a", "b"]) });
  assert.deepEqual([...r.buysToSkip], ["a"]);
});

test("does NOT chain-skip a MULTI-fill wallet that holds tokens (dev launch-buy + follow buy)", () => {
  // dev holds tokens from the launch buy but is NOT single-fill → its follow buy must still run
  const r = resumeSkipSets({ ...base, buyWalletIds: ["dev"], heldIds: new Set(["dev"]), singleFill: new Set() });
  assert.equal(r.buysToSkip.size, 0);
});

test("does NOT chain-skip a spine-buyer that is also a rotation target", () => {
  // w holds tokens but has 2 fills (buy + rotation) → only `done` may skip it
  const r = resumeSkipSets({ ...base, buyWalletIds: ["w"], rotateTargets: ["w"], heldIds: new Set(["w"]), singleFill: new Set() });
  assert.equal(r.buysToSkip.size, 0);
  assert.equal(r.rotateIdxToSkip.size, 0);
});

test("skips a rotation recorded done, and a single-fill held target", () => {
  const r = resumeSkipSets({ ...base, rotateTargets: ["x", "y", "z"], done: new Set(["rotate:0"]), heldIds: new Set(["z"]), singleFill: new Set(["z"]) });
  assert.ok(r.rotateIdxToSkip.has(0)); // by checkpoint
  assert.ok(r.rotateIdxToSkip.has(2)); // by chain (single-fill)
  assert.ok(!r.rotateIdxToSkip.has(1));
});

test("nothing done / nothing held → nothing skipped (full plan re-runs)", () => {
  const r = resumeSkipSets({ ...base, buyWalletIds: ["a"], rotateTargets: ["b"] });
  assert.equal(r.buysToSkip.size, 0);
  assert.equal(r.rotateIdxToSkip.size, 0);
});
