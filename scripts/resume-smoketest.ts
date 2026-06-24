// LIVE resume-from-checkpoint smoke test (tiny MAINNET spend — a few cents of SOL).
//
//   SMOKETEST_CONFIRM=1 npm run resume-smoketest
//
// pump.fun is mainnet-only (no devnet program), so this verifies resume on mainnet
// with minimal amounts. It does NOT kill the process — it reproduces the exact resume
// CODE PATH against the real chain:
//   Phase 1  launch + dev buy + buy wallet A          (stands in for "what completed before the crash")
//   Phase 2  executeLive(full plan, { resume: mint }) (the resume path)
// Then asserts on-chain: ONE coin, A NOT bought twice, B & C filled. A bug here = the
// double-spend resume exists to prevent, so this is the gate before trusting it with size.
import { readFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { executeLive, type ExecutePlan } from "../server/execute";
import { readWalletsFile } from "../server/keystore";

type Rec = { id: string; label: string; publicKey: string; secretKeyBase58: string };
const num = (k: string, d: number) => Number(process.env[k]) || d;

(async () => {
  if (process.env.SMOKETEST_CONFIRM !== "1") {
    console.log("This SPENDS real SOL on mainnet (~0.005◎ + fees). Re-run with SMOKETEST_CONFIRM=1 to proceed.");
    process.exit(0);
  }
  const rpc = readFileSync(".secrets/rpc-url.txt", "utf8").trim();
  const c = new Connection(rpc, "confirmed");
  const ws = await readWalletsFile<Rec>(".secrets/wallets.json");
  if (ws.length < 4) { console.error("Need ≥4 wallets (dev + A + B + C). Create/fund them first."); process.exit(1); }
  const [dev, A, B, C] = ws;

  const devBuySol = num("DEV_BUY", 0.002);
  const buySol = num("BUY", 0.001);
  const launch = {
    name: "ResumeSmoke", symbol: "RSMK", devWalletId: dev.id, devBuySol,
    slippage: 40, priorityFee: 0.00002, useJito: false, rewardMode: "creator" as const,
  };
  const tokenBal = async (mint: string, owner: string) => {
    const ata = getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, TOKEN_2022_PROGRAM_ID);
    return await c.getTokenAccountBalance(ata, "confirmed").then((b) => Number(b.value.amount)).catch(() => 0);
  };

  // Phase 1: launch + dev buy + buy A (the "completed-before-crash" slice).
  console.log("Phase 1 — launch + buy A …");
  const plan1: ExecutePlan = { launch, steps: [{ sendMode: "normal", actions: [{ kind: "buy", walletId: A.id, sol: buySol }] }], sells: [] };
  const r1 = await executeLive(plan1, (e) => { const k = (e as { kind?: string }).kind; if (k && k !== "buy-sent") process.stdout.write(`  ·${k}`); });
  process.stdout.write("\n");
  if (!r1.ok || !r1.mint) { console.error("Phase 1 launch failed:", r1.error); process.exit(1); }
  const mint = r1.mint;
  const aAfter1 = await tokenBal(mint, A.publicKey);
  console.log(`  mint ${mint}  · A holds ${aAfter1}`);
  if (aAfter1 <= 0) { console.error("Phase 1: wallet A did not receive tokens — aborting."); process.exit(1); }

  // Phase 2: RESUME the full plan (A already done) onto the SAME mint.
  console.log("Phase 2 — resume(full A+B+C) …");
  const plan2: ExecutePlan = { launch, steps: [{ sendMode: "normal", actions: [
    { kind: "buy", walletId: A.id, sol: buySol }, { kind: "buy", walletId: B.id, sol: buySol }, { kind: "buy", walletId: C.id, sol: buySol },
  ] }], sells: [] };
  const skipped: string[] = [];
  const r2 = await executeLive(plan2, (e) => {
    const ev = e as { kind?: string; reason?: string; wallet?: string };
    if (ev.kind === "buy-skipped") skipped.push(ev.wallet ?? "?");
    if (ev.kind && ev.kind !== "buy-sent") process.stdout.write(`  ·${ev.kind}`);
  }, { resume: { mint } });
  process.stdout.write("\n");

  // Assertions — the chain is the judge.
  const aAfter2 = await tokenBal(mint, A.publicKey);
  const bAfter2 = await tokenBal(mint, B.publicKey);
  const cAfter2 = await tokenBal(mint, C.publicKey);
  const mintAcct = await c.getAccountInfo(new PublicKey(mint), "confirmed");

  const checks: [string, boolean][] = [
    ["resume reused the same mint (no second coin)", r2.mint === mint && !!mintAcct],
    ["wallet A NOT bought twice (token balance unchanged)", aAfter2 === aAfter1],
    ["wallet A reported skipped on resume", skipped.includes(A.label)],
    ["wallet B filled by resume", bAfter2 > 0],
    ["wallet C filled by resume", cAfter2 > 0],
    ["resume run ok", r2.ok === true],
  ];
  console.log("\n=== RESULTS ===");
  let pass = true;
  for (const [name, ok] of checks) { console.log(`  ${ok ? "✓" : "✗"} ${name}`); if (!ok) pass = false; }
  console.log(`\n${pass ? "PASS — resume is safe (no double-create, no double-spend)" : "FAIL — DO NOT trust resume with size; investigate above"}`);
  console.log("Recover leftover SOL/tokens with:  npm run recover");
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error("smoketest crashed:", e); process.exit(1); });
