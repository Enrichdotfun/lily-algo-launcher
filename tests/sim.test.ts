import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialPumpState, executePumpTradeIntent, rawToTokenUi, lamportsToSol } from "@/lib/pumpSimulationMath";
import { runGraph } from "@/lib/graph";
import type { FeeSchedule } from "@/lib/pumpFees";
import { W, E, G, LAUNCH_NODE_ID } from "./helpers";

const buy = (sol: number) => ({ side: "buy" as const, sol, buySolMode: "wallet-gross" as const, protocolFeeBps: 95, creatorFeeBps: 30 });

test("a buy mints tokens and reduces real token reserves", () => {
  const s0 = createInitialPumpState();
  const ex = executePumpTradeIntent(s0, buy(1));
  assert.ok(ex.tokenRaw > 0n);
  assert.ok(ex.next.realTokenRaw < s0.realTokenRaw);
});

test("higher fees → fewer tokens for the same SOL (fee wiring is real)", () => {
  const s0 = createInitialPumpState();
  const lo = executePumpTradeIntent(s0, { ...buy(1), protocolFeeBps: 95 });
  const hi = executePumpTradeIntent(s0, { ...buy(1), protocolFeeBps: 2000 });
  assert.ok(hi.tokenRaw < lo.tokenRaw);
});

test("a graduation-crossing buy is clamped: caps tokens + charges only actual SOL", () => {
  const s0 = createInitialPumpState();
  const ex = executePumpTradeIntent(s0, buy(1000)); // way past ~85 SOL graduation
  assert.ok(ex.tokenRaw <= s0.realTokenRaw, "cannot buy more than the real reserves");
  assert.equal(ex.next.complete, true);
  assert.ok(lamportsToSol(ex.walletSolLamports) < 100, "wallet charged ~graduation cost, not 1000 SOL");
});

test("buy then sell-all restores the curve's real token reserves exactly (reversible)", () => {
  const s0 = createInitialPumpState();
  const b = executePumpTradeIntent(s0, buy(1));
  const s1 = b.next;
  const sell = executePumpTradeIntent(s1, { side: "sell", tokenAmount: rawToTokenUi(b.tokenRaw), protocolFeeBps: 95, creatorFeeBps: 30 });
  assert.equal(sell.next.realTokenRaw, s0.realTokenRaw);
});

test("runGraph is deterministic (same input → identical candles)", () => {
  const g = G([W("dev"), W("a"), W("b")], [E("buy", LAUNCH_NODE_ID, "a", 0, { sol: 1 }), E("buy", "a", "b", 1, { sol: 1 })], 0.5, "dev");
  assert.deepEqual(runGraph(g).candles, runGraph(g).candles);
});

test("a fee schedule threads through runGraph (changes the curve path)", () => {
  const g = G([W("dev"), W("a"), W("b")], [E("buy", LAUNCH_NODE_ID, "a", 0, { sol: 1 }), E("buy", "a", "b", 1, { sol: 1 })], 0.5, "dev");
  const hi: FeeSchedule = { tiers: [{ thresholdSol: 0, protocolBps: 2000, creatorBps: 100 }], fallbackProtocolBps: 95, fallbackCreatorBps: 30 };
  assert.notDeepEqual(runGraph(g, null).candles, runGraph(g, hi).candles);
});
