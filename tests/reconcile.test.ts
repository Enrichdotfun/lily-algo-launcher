import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeReconciliation } from "../server/execute";

test("computes per-wallet SOL deltas + token aggregates from on-chain snapshots", () => {
  const opening = new Map([["a", 1.0], ["b", 2.0], ["c", 0.5]]);
  const closing = [
    { id: "a", label: "A", sol: 0.5, tokens: 1000 }, // spent 0.5, holds tokens
    { id: "b", label: "B", sol: 2.0, tokens: 0 },    // untouched
    { id: "c", label: "C", sol: 0.9, tokens: 500 },  // received 0.4 (rotation target), holds tokens
  ];
  const r = summarizeReconciliation(opening, closing);
  assert.equal(r.wallets.find((w) => w.label === "A")!.solDelta, -0.5);
  assert.equal(r.wallets.find((w) => w.label === "C")!.solDelta, 0.4);
  assert.equal(r.netSolDelta, -0.1); // -0.5 + 0 + 0.4
  assert.equal(r.walletsWithTokens, 2);
  assert.equal(r.totalTokens, 1500);
});

test("missing opening balance for a wallet → zero delta (no false P&L)", () => {
  const r = summarizeReconciliation(new Map(), [{ id: "x", label: "X", sol: 1.23, tokens: 0 }]);
  assert.equal(r.wallets[0].solDelta, 0);
  assert.equal(r.netSolDelta, 0);
});
