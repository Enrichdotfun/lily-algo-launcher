import { test } from "node:test";
import assert from "node:assert/strict";
import { feeBpsForMarketCapSol, GENESIS_FEE, type FeeSchedule } from "@/lib/pumpFees";

const sched: FeeSchedule = {
  tiers: [
    { thresholdSol: 0, protocolBps: 95, creatorBps: 5 },
    { thresholdSol: 30, protocolBps: 90, creatorBps: 5 },
    { thresholdSol: 60, protocolBps: 60, creatorBps: 5 },
  ],
  fallbackProtocolBps: 95,
  fallbackCreatorBps: 30,
};

test("null schedule falls back to the verified genesis tier", () => {
  assert.deepEqual(feeBpsForMarketCapSol(null, 50), { ...GENESIS_FEE });
});

test("empty tiers use the schedule fallback bps", () => {
  assert.deepEqual(
    feeBpsForMarketCapSol({ tiers: [], fallbackProtocolBps: 95, fallbackCreatorBps: 30 }, 50),
    { protocolBps: 95, creatorBps: 30 },
  );
});

test("below the first threshold uses the first tier", () => {
  assert.deepEqual(feeBpsForMarketCapSol(sched, 5), { protocolBps: 95, creatorBps: 5 });
});

test("picks the last tier whose threshold ≤ market cap", () => {
  assert.deepEqual(feeBpsForMarketCapSol(sched, 15), { protocolBps: 95, creatorBps: 5 });
  assert.deepEqual(feeBpsForMarketCapSol(sched, 30), { protocolBps: 90, creatorBps: 5 });
  assert.deepEqual(feeBpsForMarketCapSol(sched, 45), { protocolBps: 90, creatorBps: 5 });
  assert.deepEqual(feeBpsForMarketCapSol(sched, 60), { protocolBps: 60, creatorBps: 5 });
  assert.deepEqual(feeBpsForMarketCapSol(sched, 999), { protocolBps: 60, creatorBps: 5 });
});
