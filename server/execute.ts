// Execution engine glue: turns a linearized choreography plan into either an
// AUDIT (dry-run: balance preflight + planned actions, no spend) or a LIVE
// on-chain run, reusing the proven launcher engine vendored in ./engine.
//
// SAFETY: audit never signs/sends. Live execution is only reached when the
// caller explicitly passes mode:"live"; the dev wallet & buyers must be funded.

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { CREATE_BUFFER_SOL, FEE_BUFFER_SOL } from "@/lib/fundNeeds";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { getSellSolAmountFromTokenAmount, OnlinePumpSdk, PUMP_SDK } from "@pump-fun/pump-sdk";
import BN from "bn.js";
import bs58 from "bs58";
import { launchToken, type CoinType, type RewardMode } from "./engine/launch";
import { buyPumpSolToken } from "./engine/buy";
import type { WalletRecord } from "./engine/session";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const secretsDir = path.join(root, ".secrets");
// shared with the client auto-fill + meter so funding always satisfies this audit

export type PlanAction = {
  kind: "buy" | "sell" | "rotate";
  walletId: string;
  toWalletId?: string;
  sol?: number;
  pct?: number;
  sellPct?: number;
};
export type PlanStep = { sendMode: "bundle" | "normal"; actions: PlanAction[]; label?: string };
export type LaunchCfg = {
  name: string;
  symbol: string;
  imageDataUrl?: string;
  coinType?: CoinType;
  devWalletId?: string;
  devBuySol?: number;
  slippage?: number;
  priorityFee?: number;
  useJito?: boolean;
  description?: string;
  website?: string;
  twitter?: string;
  telegram?: string;
  rewardMode?: RewardMode;
  rewardWallet?: string;
  rewardGithubUserId?: string;
  rewardCharityConfigId?: string;
  rewardSplit?: { wallet: string; pct: number }[];
};
export type PlanSell = { walletId: string; trigger: "now" | "pct" | "time"; value: number; pct: number };
export type ExecutePlan = { launch: LaunchCfg; steps: PlanStep[]; sells?: PlanSell[] };

type StoredWallet = { id: string; label: string; publicKey: string; secretKeyBase58: string };

async function rpcUrl(): Promise<string> {
  if (process.env.RPC_URL?.trim()) return process.env.RPC_URL.trim();
  const file = path.join(secretsDir, "rpc-url.txt");
  if (existsSync(file)) { const v = (await readFile(file, "utf8")).trim(); if (v) return v; }
  return "https://api.mainnet-beta.solana.com";
}
async function readOptional(name: string): Promise<string> {
  const file = path.join(secretsDir, name);
  if (!existsSync(file)) return "";
  return (await readFile(file, "utf8")).trim();
}
async function loadWallets(): Promise<Map<string, StoredWallet>> {
  const file = path.join(secretsDir, "wallets.json");
  if (!existsSync(file)) return new Map();
  const parsed = JSON.parse(await readFile(file, "utf8")) as { wallets?: StoredWallet[] };
  return new Map((parsed.wallets ?? []).map((w) => [w.id, w]));
}
function toRecord(w: StoredWallet): WalletRecord {
  return { id: w.id, name: w.label, secretKey: w.secretKeyBase58, publicKey: w.publicKey };
}
function keypair(w: StoredWallet): Keypair {
  return Keypair.fromSecretKey(bs58.decode(w.secretKeyBase58));
}

function dataUrlToFile(dataUrl: string): File {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl);
  if (!m) throw new Error("Launch image must be a base64 image data URL");
  const [, type, b64] = m;
  return new File([Buffer.from(b64, "base64")], `token.${type.split("/")[1] || "png"}`, { type });
}

/** Resolve the dev/deployer wallet (explicit, else first wallet referenced). */
function resolveDevWallet(plan: ExecutePlan, wallets: Map<string, StoredWallet>): StoredWallet | null {
  if (plan.launch.devWalletId && wallets.has(plan.launch.devWalletId)) return wallets.get(plan.launch.devWalletId)!;
  // else the first BUYER (not a rotate source), else the first wallet
  const firstBuy = plan.steps.flatMap((s) => s.actions).find((a) => a.kind === "buy")?.walletId;
  return (firstBuy && wallets.get(firstBuy)) || [...wallets.values()][0] || null;
}

// ---------- AUDIT (dry-run) ----------
export async function audit(plan: ExecutePlan) {
  const wallets = await loadWallets();
  const connection = new Connection(await rpcUrl(), "confirmed");
  const errors: string[] = [];
  const warnings: string[] = [];

  const dev = resolveDevWallet(plan, wallets);
  if (!dev) errors.push("No dev/deployer wallet available — create wallets first.");
  if (!plan.launch.name?.trim()) errors.push("Launch needs a name.");
  if (!plan.launch.symbol?.trim()) errors.push("Launch needs a ticker.");
  if (!plan.launch.imageDataUrl) warnings.push("No image set — pump upload will be used at launch.");

  // ---- spend guardrails: hard caps so a malformed/fat-finger plan can't drain a wallet (override via env) ----
  const CAPS = {
    devBuy: Number(process.env.LILY_MAX_DEV_BUY) || 5,
    perBuy: Number(process.env.LILY_MAX_PER_BUY) || 5,
    totalSpend: Number(process.env.LILY_MAX_TOTAL_SPEND) || 20,
    slippage: Number(process.env.LILY_MAX_SLIPPAGE) || 50,
  };
  const num = (v: unknown) => Number(v) || 0;
  const devBuy = num(plan.launch.devBuySol);
  const allBuys = plan.steps.flatMap((s) => s.actions).filter((a) => a.kind === "buy");
  const totalSpend = devBuy + allBuys.reduce((t, a) => t + num(a.sol), 0);
  if (devBuy < 0 || allBuys.some((a) => num(a.sol) < 0)) errors.push("Negative amounts are not allowed.");
  if (devBuy > CAPS.devBuy) errors.push(`Dev buy ${devBuy}◎ exceeds cap ${CAPS.devBuy}◎.`);
  for (const a of allBuys) if (num(a.sol) > CAPS.perBuy) errors.push(`A buy of ${num(a.sol)}◎ exceeds the per-buy cap ${CAPS.perBuy}◎.`);
  if (totalSpend > CAPS.totalSpend) errors.push(`Total buy spend ${totalSpend.toFixed(3)}◎ exceeds cap ${CAPS.totalSpend}◎.`);
  if (num(plan.launch.slippage) > CAPS.slippage) errors.push(`Slippage ${num(plan.launch.slippage)}% exceeds cap ${CAPS.slippage}%.`);

  // SOL needed per wallet (buys + dev create/devbuy). Rotate-in buys are funded
  // by the preceding sell, so they don't add fresh funding need.
  const need = new Map<string, number>();
  const addNeed = (id: string, sol: number) => need.set(id, (need.get(id) ?? 0) + sol);
  if (dev) addNeed(dev.id, CREATE_BUFFER_SOL + (Number(plan.launch.devBuySol) || 0) + FEE_BUFFER_SOL);

  const annotated = plan.steps.map((step, i) => {
    const actions = step.actions.map((a) => {
      if (!wallets.has(a.walletId)) errors.push(`Step ${i + 1}: unknown wallet ${a.walletId.slice(0, 6)}`);
      if (a.kind === "rotate" && a.toWalletId && !wallets.has(a.toWalletId)) errors.push(`Step ${i + 1}: unknown rotate target`);
      if (a.kind === "buy") addNeed(a.walletId, (Number(a.sol) || 0) + FEE_BUFFER_SOL);
      if (a.kind === "sell" || a.kind === "rotate") addNeed(a.walletId, FEE_BUFFER_SOL);
      return { ...a, wallet: wallets.get(a.walletId)?.label ?? a.walletId };
    });
    // Honesty: only the opening bundle (first step, bundled, Jito on) actually
    // lands atomically in one slot. Every other "bundle" runs sequentially.
    const atomic = i === 0 && step.sendMode === "bundle" && Boolean(plan.launch.useJito);
    if (step.sendMode === "bundle" && !atomic) warnings.push(`Step ${i + 1}: bundle runs sequentially (atomic bundling only at launch)`);
    return { index: i + 1, sendMode: step.sendMode, label: step.label, atomic, actions };
  });

  const checks = await Promise.all(
    [...need.entries()].map(async ([id, needSol]) => {
      const w = wallets.get(id);
      const have = w ? await connection.getBalance(new PublicKey(w.publicKey), "confirmed").then((l) => l / LAMPORTS_PER_SOL).catch(() => 0) : 0;
      const ok = have + 1e-9 >= needSol;
      if (!ok) warnings.push(`${w?.label ?? id}: needs ${needSol.toFixed(3)}◎, has ${have.toFixed(3)}◎`);
      return { walletId: id, label: w?.label ?? id, publicKey: w?.publicKey, needSol, haveSol: have, ok };
    }),
  );

  const totalNeeded = [...need.values()].reduce((s, v) => s + v, 0);
  return {
    mode: "audit" as const,
    ok: errors.length === 0,
    devWallet: dev ? { id: dev.id, label: dev.label, publicKey: dev.publicKey } : null,
    steps: annotated,
    fundingChecks: checks,
    totalNeeded,
    fundingOk: checks.every((c) => c.ok),
    errors,
    warnings,
  };
}

// ---------- LIVE on-chain ----------
// Confirm a tx, but treat blockhash-expiry as success if the signature actually
// landed (confirmTransaction throws TransactionExpiredBlockheightExceededError
// even for txns that confirmed) — prevents false failures that strand a rotate.
async function confirmSig(connection: Connection, signature: string, blockhash: string, lastValidBlockHeight: number) {
  try {
    const c = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    if (c.value.err) throw new Error(`tx failed: ${JSON.stringify(c.value.err)}`);
    return;
  } catch (err) {
    const st = await connection.getSignatureStatus(signature, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v && !v.err && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return;
    throw err;
  }
}

const COMPUTE_UNITS = 230_000;

// One blockhash, reused across all txns in a run (valid ~60-90s) — saves a
// getLatestBlockhash round-trip on every buy/sell/transfer. Refreshes if stale.
let bhCache: { v: { blockhash: string; lastValidBlockHeight: number }; at: number } | null = null;
async function sharedBlockhash(connection: Connection) {
  if (bhCache && Date.now() - bhCache.at < 30_000) return bhCache.v;
  const v = await connection.getLatestBlockhash("confirmed");
  bhCache = { v, at: Date.now() };
  return v;
}
function priorityIxs(priorityFeeSol: number) {
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS })];
  if (Number.isFinite(priorityFeeSol) && priorityFeeSol > 0) {
    const micro = Math.floor((priorityFeeSol * LAMPORTS_PER_SOL * 1_000_000) / COMPUTE_UNITS);
    ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }));
  }
  return ixs;
}

async function sellByPercent(opts: {
  connection: Connection; sdk: OnlinePumpSdk; mint: PublicKey; seller: Keypair; pct: number;
  slippage: number; priorityFee: number; global: Awaited<ReturnType<OnlinePumpSdk["fetchGlobal"]>>;
  feeConfig: Awaited<ReturnType<OnlinePumpSdk["fetchFeeConfig"]>>;
}): Promise<{ signature?: string; skipped?: string; solOut: number }> {
  const { connection, sdk, mint, seller, pct, slippage, priorityFee, global, feeConfig } = opts;
  const ata = getAssociatedTokenAddressSync(mint, seller.publicKey, true, TOKEN_2022_PROGRAM_ID);
  // A rotate source may have JUST bought — its ATA/balance can lag the RPC for a
  // few seconds. Retry while zero before concluding it's genuinely empty, else a
  // a valid rotation can be wrongly skipped if the source's just-bought balance hasn't propagated.
  let total = new BN(0);
  for (let i = 0; i < 7; i++) {
    const bal = await connection.getTokenAccountBalance(ata, "confirmed").catch(() => null);
    total = new BN(bal?.value.amount || "0");
    if (!total.isZero()) break;
    if (i < 6) await new Promise((r) => setTimeout(r, 1200));
  }
  if (total.isZero()) return { skipped: "empty", solOut: 0 };
  const amount = total.muln(Math.max(1, Math.min(100, Math.round(pct)))).divn(100);
  if (amount.isZero()) return { skipped: "too-small", solOut: 0 };
  const state = await sdk.fetchSellState(mint, seller.publicKey, TOKEN_2022_PROGRAM_ID);
  const quoteAmount = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount });
  const ixs = await PUMP_SDK.sellV2Instructions({ global, ...state, mint, user: seller.publicKey, amount, quoteAmount, slippage, tokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram: TOKEN_PROGRAM_ID });
  const { blockhash, lastValidBlockHeight } = await sharedBlockhash(connection);
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: seller.publicKey, recentBlockhash: blockhash,
    instructions: [...priorityIxs(priorityFee), ...ixs],
  }).compileToV0Message());
  tx.sign([seller]);
  const signature = bs58.encode(tx.signatures[0]);
  await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  await confirmSig(connection, signature, blockhash, lastValidBlockHeight);
  return { signature, solOut: quoteAmount.toNumber() / LAMPORTS_PER_SOL };
}

async function transferSol(connection: Connection, from: Keypair, to: PublicKey, sol: number) {
  const lamports = Math.floor(sol * LAMPORTS_PER_SOL);
  if (lamports <= 0) return;
  const { blockhash, lastValidBlockHeight } = await sharedBlockhash(connection);
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: from.publicKey, recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })],
  }).compileToV0Message());
  tx.sign([from]);
  const signature = bs58.encode(tx.signatures[0]);
  await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  await confirmSig(connection, signature, blockhash, lastValidBlockHeight);
  return signature;
}

export async function executeLive(plan: ExecutePlan, onLog: (entry: unknown) => void) {
  const pre = await audit(plan);
  if (!pre.ok) throw new Error(`Audit failed: ${pre.errors.join("; ")}`);
  const wallets = await loadWallets();
  const dev = resolveDevWallet(plan, wallets)!;
  const rpc = await rpcUrl();
  const connection = new Connection(rpc, "confirmed");
  const sdk = new OnlinePumpSdk(connection);
  const log: unknown[] = [];
  const push = (e: unknown) => { log.push(e); onLog(e); };

  // 1) Launch: create + dev buy, bundling the first step's buys when useJito.
  const firstStep = plan.steps[0];
  const firstBundleBuys = firstStep && firstStep.sendMode === "bundle"
    ? firstStep.actions.filter((a) => a.kind === "buy" && a.walletId !== dev.id)
    : [];
  const followBuyers = firstBundleBuys.map((a) => ({ wallet: toRecord(wallets.get(a.walletId)!), amount: Number(a.sol) || 0 }));

  push({ kind: "launch-start", name: plan.launch.name, symbol: plan.launch.symbol, devBuy: plan.launch.devBuySol, bundledBuys: followBuyers.length });
  // Launch is the first + largest spend — keep it inside the {ok,error} contract
  // so a partial failure returns cleanly instead of throwing a bare 500.
  let result: Awaited<ReturnType<typeof launchToken>>;
  try {
    result = await launchToken({
      deployerWallet: toRecord(dev), devWallet: toRecord(dev), followBuyers,
      rpcUrl: rpc, jitoUuid: plan.launch.useJito ? await readOptional("jito-uuid.txt") : "",
      jitoTipSol: Number(await readOptional("jito-tip-sol.txt")) || 0.00001, pinataJwt: await readOptional("pinata-jwt.txt"),
      donateApiKey: "", coinType: plan.launch.coinType ?? "pump-sol",
      rewardMode: plan.launch.rewardMode ?? "creator",
      rewardWallet: plan.launch.rewardWallet ?? "", rewardGithubUserId: plan.launch.rewardGithubUserId ?? "",
      rewardCharityConfigId: plan.launch.rewardCharityConfigId ?? "", rewardCharities: [],
      rewardShareholders: (plan.launch.rewardSplit ?? []).filter((s) => s.wallet && s.pct > 0).map((s) => ({ kind: "wallet" as const, value: s.wallet, shareBps: Math.round(s.pct * 100) })),
      name: plan.launch.name, symbol: plan.launch.symbol, description: plan.launch.description ?? "",
      imageFile: plan.launch.imageDataUrl ? dataUrlToFile(plan.launch.imageDataUrl) : null,
      website: plan.launch.website ?? "", twitter: plan.launch.twitter ?? "", telegram: plan.launch.telegram ?? "",
      devBuySol: Number(plan.launch.devBuySol) || 0, slippage: Number(plan.launch.slippage) || 15,
      priorityFee: Number(plan.launch.priorityFee) || 0, fastMode: false,
      jitoBundle: Boolean(plan.launch.useJito && followBuyers.length), agentBuybackBps: 0,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "launch failed";
    push({ kind: "error", action: "launch", message: msg });
    return { mode: "live" as const, ok: false, error: msg, mint: "", launchSignature: "", log };
  }
  const mint = new PublicKey(result.mint);
  push({ kind: "launch-done", mint: result.mint, signature: result.signature, solscan: `https://solscan.io/tx/${result.signature}`, rewardSignature: result.rewardSignature, agentSignature: result.agentSignature, bundleId: result.bundleId, devBuySignatures: result.buySignatures });

  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  const slippage = Number(plan.launch.slippage) || 15;
  const priorityFee = Number(plan.launch.priorityFee) || 0.00001;
  const launchedBuyers = new Set(firstBundleBuys.map((a) => a.walletId));

  // 2) Remaining actions in order. ABORT on the first failure — never keep
  // executing once an invariant breaks (a failed sell must not let a later
  // rotate/buy run on phantom state).
  let aborted = false;
  let errorMsg = "";
  let buyFailures = 0;

  // Split the plan: independent buys vs the dependent rotation relay.
  const buyJobs: { walletId: string; sol: number }[] = [];
  const rotateQueue: PlanAction[] = [];
  for (let i = 0; i < plan.steps.length; i += 1) {
    for (const a of plan.steps[i].actions) {
      if (a.kind === "buy") {
        if (i === 0 && launchedBuyers.has(a.walletId)) continue; // already bought in the launch bundle
        buyJobs.push({ walletId: a.walletId, sol: Number(a.sol) || 0 });
      } else if (a.kind === "rotate") {
        rotateQueue.push(a);
      }
    }
  }

  // FAST BUY PHASE — every buy spends its own funded SOL, so they're independent:
  // fire them ALL concurrently on one shared connection (cached global/feeConfig,
  // skipPreflight). N sequential confirms → one parallel batch.
  if (buyJobs.length) {
    const bh = await sharedBlockhash(connection);
    const results = await Promise.allSettled(buyJobs.map((b) =>
      buyPumpSolToken({ rpcUrl: rpc, mint: result.mint, buyer: toRecord(wallets.get(b.walletId)!), solAmount: b.sol, slippage, priorityFee, connection, global, feeConfig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight, fast: true })));
    results.forEach((res, idx) => {
      const b = buyJobs[idx];
      if (res.status === "fulfilled") push({ kind: "buy", wallet: wallets.get(b.walletId)?.label, sol: b.sol, signature: res.value.signature });
      else { buyFailures += 1; push({ kind: "error", action: "buy", wallet: wallets.get(b.walletId)?.label, message: res.reason instanceof Error ? res.reason.message : "buy failed" }); }
    });
  }

  // ROTATION RELAY — each rotation sells, sweeps proceeds, and the target buys, so
  // the next can only run after the prior funds it. Sequential by necessity; abort
  // on failure so a later rotate never runs on phantom state.
  for (const a of rotateQueue) {
    if (aborted) break;
    try {
      const from = keypair(wallets.get(a.walletId)!);
      const to = wallets.get(a.toWalletId!)!;
      const sell = await sellByPercent({ connection, sdk, mint, seller: from, pct: Number(a.sellPct) || 100, slippage, priorityFee, global, feeConfig });
      if (sell.skipped || !sell.signature) {
        push({ kind: "rotate-skipped", from: wallets.get(a.walletId)?.label, to: to.label, reason: sell.skipped ?? "sell-failed" });
      } else {
        // sweep the wallet's full available SOL (funded headroom + sell proceeds),
        // leaving a rent/fee buffer — the balance read is load-bearing: it keeps the
        // relay funded each hop (sell.solOut alone decays to ~0 by hop 3).
        const balLamports = await connection.getBalance(from.publicKey, "confirmed");
        const avail = balLamports / LAMPORTS_PER_SOL - 0.003;
        const sweep = Math.max(0, Math.min(sell.solOut, avail));
        let buySig: string | undefined;
        if (sweep > 0.001) {
          await transferSol(connection, from, new PublicKey(to.publicKey), sweep);
          const r = await buyPumpSolToken({ rpcUrl: rpc, mint: result.mint, buyer: toRecord(to), solAmount: sweep, slippage, priorityFee, connection, global, feeConfig, fast: true });
          buySig = r.signature;
        }
        push({ kind: "rotate", from: wallets.get(a.walletId)?.label, to: to.label, sellPct: a.sellPct, sweepSol: Number(sweep.toFixed(4)), sellSig: sell.signature, buySig });
      }
    } catch (error) {
      const m = error instanceof Error ? error.message : "failed";
      push({ kind: "error", action: "rotate", wallet: wallets.get(a.walletId)?.label, message: m });
      errorMsg = m;
      aborted = true;
    }
  }

  // 3) In-session monitor: fire timed / immediate sells. "now" fires right after
  //    the buy phase; "time" fires `value` seconds after the buy phase completes.
  //    "pct" (price targets) need real volume to move the curve — skipped here.
  let sellFailures = 0;
  const pending = (plan.sells ?? [])
    .filter((s) => s.pct > 0 && wallets.has(s.walletId))
    .map((s) => ({ ...s, fired: false }));
  if (pending.length && !aborted) {
    for (const s of pending) {
      if (s.trigger === "pct") { push({ kind: "sell-skipped", wallet: wallets.get(s.walletId)?.label, reason: "price-trigger needs volume — not run" }); s.fired = true; }
    }
    const t0 = Date.now();
    const MAX_MON_MS = 6 * 60 * 1000;
    push({ kind: "monitor-start", sells: pending.filter((s) => !s.fired).length });
    while (pending.some((s) => !s.fired)) {
      // every sell due at this tick fires CONCURRENTLY (e.g. 3 wallets selling at
      // 10s all go at once, not one-after-another).
      const due = pending.filter((s) => !s.fired && (s.trigger === "now" || (s.trigger === "time" && Date.now() - t0 >= s.value * 1000)));
      if (due.length) {
        const atMs = Date.now() - t0;
        const results = await Promise.allSettled(due.map((s) =>
          sellByPercent({ connection, sdk, mint, seller: keypair(wallets.get(s.walletId)!), pct: Number(s.pct) || 0, slippage, priorityFee, global, feeConfig })));
        results.forEach((res, i) => {
          const s = due[i]; s.fired = true;
          if (res.status === "fulfilled") push({ kind: "timed-sell", wallet: wallets.get(s.walletId)?.label, trigger: s.trigger, value: s.value, pct: s.pct, atMs, ...res.value });
          else { sellFailures += 1; push({ kind: "error", action: "timed-sell", wallet: wallets.get(s.walletId)?.label, message: res.reason instanceof Error ? res.reason.message : "failed" }); }
        });
      }
      if (pending.every((s) => s.fired)) break;
      if (Date.now() - t0 > MAX_MON_MS) { push({ kind: "monitor-timeout" }); break; }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  const ok = !aborted;
  push({ kind: ok ? "done" : "halted", mint: result.mint, ok, buyFailures, sellFailures });
  return { mode: "live" as const, ok, error: ok ? undefined : errorMsg, buyFailures, sellFailures, mint: result.mint, launchSignature: result.signature, log };
}
