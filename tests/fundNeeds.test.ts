import { test } from "node:test";
import assert from "node:assert/strict";
import { walletFundNeeds, totalFundNeed, resolveDevId, CREATE_BUFFER_SOL, FEE_BUFFER_SOL } from "@/lib/fundNeeds";
import { W, E, G, LAUNCH_NODE_ID } from "./helpers";

test("buy need provisions the slippage-MAX (sol*(1+slip)) + fee + priority; dev too", () => {
  const g = G([W("dev"), W("a")], [E("buy", LAUNCH_NODE_ID, "a", 0, { sol: 1 })], 0.1, "dev");
  const pri = g.launch.priorityFee; // need mirrors the audit, incl. per-tx priority fee
  const slip = g.launch.slippage / 100; // a buy can spend up to sol*(1+slippage)
  const needs = walletFundNeeds(g);
  assert.ok(Math.abs((needs.get("dev") ?? 0) - (CREATE_BUFFER_SOL + 0.1 * (1 + slip) + FEE_BUFFER_SOL + pri)) < 1e-9);
  assert.ok(Math.abs((needs.get("a") ?? 0) - (1 * (1 + slip) + FEE_BUFFER_SOL + pri)) < 1e-9);
});

test("rotate source AND target each get a fee buffer + priority; total sums all wallets", () => {
  const g = G(
    [W("dev"), W("a"), W("b")],
    [E("buy", LAUNCH_NODE_ID, "a", 0, { sol: 1 }), E("rotate", "a", "b", 1, { sellPct: 100 })],
    0, "dev",
  );
  const pri = g.launch.priorityFee;
  const slip = g.launch.slippage / 100;
  const needs = walletFundNeeds(g);
  // a buys (1*(1+slip)+FEE+pri) AND is a rotate source (+FEE+pri)
  assert.ok(Math.abs((needs.get("a") ?? 0) - (1 * (1 + slip) + 2 * FEE_BUFFER_SOL + 2 * pri)) < 1e-9);
  // b is the rotate target — pre-funded a rent/fee buffer for its re-buy
  assert.ok(Math.abs((needs.get("b") ?? 0) - (FEE_BUFFER_SOL + pri)) < 1e-9);
  const total = totalFundNeed(g);
  assert.ok(Math.abs(total - [...needs.values()].reduce((s, v) => s + v, 0)) < 1e-9);
});

test("resolveDevId prefers explicit devWalletId, else first wallet", () => {
  assert.equal(resolveDevId(G([W("x"), W("y")], [], 0, "y")), "y");
  assert.equal(resolveDevId(G([W("x"), W("y")], [])), "x");
});
