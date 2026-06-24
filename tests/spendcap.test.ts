import { test } from "node:test";
import assert from "node:assert/strict";
import { planSpendEstimate } from "../server/execute";

test("sums dev buy + all follow buys", () => {
  assert.equal(planSpendEstimate(1, [{ walletId: "a", sol: 0.5 }, { walletId: "b", sol: 0.5 }], []), 2);
});

test("counts rotation re-buys as an upper bound (so the cap can't be bypassed via relays)", () => {
  // a buys 1, then rotates 100% → +1 upper-bound spend through the curve
  assert.equal(planSpendEstimate(0, [{ walletId: "a", sol: 1 }], [{ walletId: "a", sellPct: 100 }]), 2);
});

test("partial rotation scales the estimate by sellPct", () => {
  assert.equal(planSpendEstimate(0, [{ walletId: "a", sol: 1 }], [{ walletId: "a", sellPct: 50 }]), 1.5);
});

test("defaults sellPct to 100 and coerces junk to 0", () => {
  assert.equal(planSpendEstimate("x", [{ walletId: "a", sol: 2 }], [{ walletId: "a" }]), 4);
});
