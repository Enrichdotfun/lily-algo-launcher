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
import { readWalletsFile } from "./keystore";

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

// Pure: merge env (RPC_URLS comma-sep or RPC_URL) + rpc-url.txt (one URL per line),
// dedupe, default to public mainnet. Multiple URLs enable failover at run start.
export function parseRpcUrls(envCsv: string, fileText: string): string[] {
  const out = [...envCsv.split(","), ...fileText.split(/\r?\n/)].map((s) => s.trim()).filter(Boolean);
  return out.length ? [...new Set(out)] : ["https://api.mainnet-beta.solana.com"];
}
async function rpcUrls(): Promise<string[]> {
  const file = path.join(secretsDir, "rpc-url.txt");
  const fileText = existsSync(file) ? await readFile(file, "utf8") : "";
  return parseRpcUrls(process.env.RPC_URLS || process.env.RPC_URL || "", fileText);
}
async function rpcUrl(): Promise<string> { return (await rpcUrls())[0]; }
async function readOptional(name: string): Promise<string> {
  const file = path.join(secretsDir, name);
  if (!existsSync(file)) return "";
  return (await readFile(file, "utf8")).trim();
}
async function loadWallets(): Promise<Map<string, StoredWallet>> {
  const file = path.join(secretsDir, "wallets.json");
  const wallets = await readWalletsFile<StoredWallet>(file); // transparent plaintext/encrypted
  return new Map(wallets.map((w) => [w.id, w]));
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

// Spend guardrails — hard caps so a malformed/fat-finger plan can't drain a wallet
// (override via env). Shared by the dry-run audit AND the live runtime guard so a
// rotation relay can't move more than the cap at execution time.
function execCaps() {
  return {
    devBuy: Number(process.env.LILY_MAX_DEV_BUY) || 5,
    perBuy: Number(process.env.LILY_MAX_PER_BUY) || 5,
    totalSpend: Number(process.env.LILY_MAX_TOTAL_SPEND) || 20,
    slippage: Number(process.env.LILY_MAX_SLIPPAGE) || 50,
    priorityFee: Number(process.env.LILY_MAX_PRIORITY_FEE) || 0.01,
  };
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
  const CAPS = execCaps();
  const num = (v: unknown) => Number(v) || 0;
  const devBuy = num(plan.launch.devBuySol);
  const allBuys = plan.steps.flatMap((s) => s.actions).filter((a) => a.kind === "buy");
  const rotateBuys = plan.steps.flatMap((s) => s.actions).filter((a) => a.kind === "rotate");
  // rotations re-buy with swept proceeds — counted as an UPPER BOUND so the cap can't be
  // bypassed via relays (see planSpendEstimate).
  const totalSpend = planSpendEstimate(plan.launch.devBuySol, allBuys, rotateBuys);
  if (devBuy < 0 || allBuys.some((a) => num(a.sol) < 0)) errors.push("Negative amounts are not allowed.");
  if (devBuy > CAPS.devBuy) errors.push(`Dev buy ${devBuy}◎ exceeds cap ${CAPS.devBuy}◎.`);
  for (const a of allBuys) if (num(a.sol) > CAPS.perBuy) errors.push(`A buy of ${num(a.sol)}◎ exceeds the per-buy cap ${CAPS.perBuy}◎.`);
  if (totalSpend > CAPS.totalSpend) errors.push(`Total spend ${totalSpend.toFixed(3)}◎ (incl. rotation re-buys) exceeds cap ${CAPS.totalSpend}◎.`);
  if (num(plan.launch.slippage) > CAPS.slippage) errors.push(`Slippage ${num(plan.launch.slippage)}% exceeds cap ${CAPS.slippage}%.`);
  if (num(plan.launch.priorityFee) > CAPS.priorityFee) errors.push(`Priority fee ${num(plan.launch.priorityFee)}◎ exceeds cap ${CAPS.priorityFee}◎.`);

  // SOL needed per wallet (buys + dev create/devbuy). Rotate-in buys are funded
  // by the preceding sell, so they don't add fresh funding need.
  const pri = Math.max(0, Number(plan.launch.priorityFee) || 0); // every tx pays this on top of the fee buffer
  // MUST match walletFundNeeds (src/lib/fundNeeds.ts): a buy can spend up to sol*(1+slippage),
  // so provision the slippage-max or buys fail "insufficient lamports" after the bundle moves price.
  const slip = Math.max(0, Number(plan.launch.slippage) || 0) / 100;
  const buyCost = (sol: unknown) => (Number(sol) || 0) * (1 + slip) + FEE_BUFFER_SOL + pri;
  const need = new Map<string, number>();
  const addNeed = (id: string, sol: number) => need.set(id, (need.get(id) ?? 0) + sol);
  if (dev) addNeed(dev.id, CREATE_BUFFER_SOL + buyCost(Number(plan.launch.devBuySol) || 0));

  const annotated = plan.steps.map((step, i) => {
    const actions = step.actions.map((a) => {
      if (!wallets.has(a.walletId)) errors.push(`Step ${i + 1}: unknown wallet ${a.walletId.slice(0, 6)}`);
      if (a.kind === "rotate" && a.toWalletId && !wallets.has(a.toWalletId)) errors.push(`Step ${i + 1}: unknown rotate target`);
      if (a.kind === "buy") addNeed(a.walletId, buyCost(a.sol));
      if (a.kind === "sell") addNeed(a.walletId, FEE_BUFFER_SOL + pri);
      if (a.kind === "rotate") { addNeed(a.walletId, FEE_BUFFER_SOL + pri); if (a.toWalletId) addNeed(a.toWalletId, FEE_BUFFER_SOL + pri); } // source sells, target re-buys (rent+fee buffer)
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
      const ok = have + 0.001 >= needSol; // rounding-safe: "funded to the displayed need" must not read as short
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
const RPC_TIMEOUT_MS = 20_000;       // cap any single RPC await so a hung socket can't wedge the run
const BUY_TIMEOUT_MS = 60_000;       // cap a whole buy (build+send+confirm) — bounds the buy path
const MAX_RUN_MS = 8 * 60 * 1000;    // overall live-run wall-clock deadline

/** Reject if a promise (e.g. a hung RPC call) doesn't settle in `ms`. Without this
 *  a single stuck getBalance/getTokenAccountBalance call hangs executeLive forever,
 *  the single-flight lock never releases, and the launcher is bricked (audit HIGH). */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${what} (${ms}ms)`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Failover at run start: probe each RPC (cheap getLatestBlockhash) and use the first
 *  healthy one for the whole run, so a dead/rate-limited primary doesn't fail a launch.
 *  Falls back to the first URL if none respond (best effort — the run will surface it). */
async function pickHealthyConnection(urls: string[]): Promise<{ connection: Connection; url: string }> {
  for (const url of urls) {
    try {
      const c = new Connection(url, "confirmed");
      await withTimeout(c.getLatestBlockhash("confirmed"), 8_000, "rpc-probe");
      return { connection: c, url };
    } catch { /* try next endpoint */ }
  }
  return { connection: new Connection(urls[0], "confirmed"), url: urls[0] };
}

/** Bounded-concurrency map, results in input order, allSettled semantics (never
 *  rejects). Firing all N buys at once on one curve cascades slippage and 429s the
 *  RPC into silent under-fills at scale (audit HIGH) — cap how many are in flight and
 *  jitter their starts so 60 wallets land smoothly instead of stampeding one slot. */
export async function mapLimit<T, R>(
  items: T[], limit: number, staggerMs: number, fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      if (staggerMs > 0 && i >= limit) await new Promise((r) => setTimeout(r, Math.random() * staggerMs));
      try { results[i] = { status: "fulfilled", value: await fn(items[i], i) }; }
      catch (reason) { results[i] = { status: "rejected", reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, worker));
  return results;
}

// ---- on-chain P&L reconciliation ----
// Honor the rule: report the CHAIN, not the logs. After a run we read each involved
// wallet's real SOL + token balance and diff against the opening snapshot, so the
// operator sees what actually happened on-chain (not what the optimistic log claims).
type CloseRow = { id: string; label: string; sol: number; tokens: number };

/** Pure: turn opening SOL + closing rows into a per-wallet + aggregate P&L report. */
export function summarizeReconciliation(opening: Map<string, number>, closing: CloseRow[]) {
  const wallets = closing.map((c) => ({
    label: c.label,
    solDelta: Number((c.sol - (opening.get(c.id) ?? c.sol)).toFixed(6)),
    tokens: c.tokens,
  }));
  const withTokens = wallets.filter((w) => w.tokens > 0);
  return {
    netSolDelta: Number(wallets.reduce((s, w) => s + w.solDelta, 0).toFixed(6)),
    walletsWithTokens: withTokens.length,
    totalTokens: Number(withTokens.reduce((s, w) => s + w.tokens, 0).toFixed(2)),
    wallets,
  };
}

async function snapshotOpeningSol(connection: Connection, wallets: { id: string; publicKey: string }[]): Promise<Map<string, number>> {
  const m = new Map<string, number>();
  const res = await mapLimit(wallets, 8, 0, async (w) => ({
    id: w.id,
    sol: await withTimeout(connection.getBalance(new PublicKey(w.publicKey), "confirmed"), RPC_TIMEOUT_MS, "getBalance(open)").then((l) => l / LAMPORTS_PER_SOL),
  }));
  for (const r of res) if (r.status === "fulfilled") m.set(r.value.id, r.value.sol);
  return m;
}

async function snapshotClosing(connection: Connection, mint: PublicKey, wallets: { id: string; label: string; publicKey: string }[]): Promise<CloseRow[]> {
  const res = await mapLimit(wallets, 8, 0, async (w): Promise<CloseRow> => {
    const pk = new PublicKey(w.publicKey);
    const sol = await withTimeout(connection.getBalance(pk, "confirmed"), RPC_TIMEOUT_MS, "getBalance(close)").then((l) => l / LAMPORTS_PER_SOL).catch(() => 0);
    const ata = getAssociatedTokenAddressSync(mint, pk, true, TOKEN_2022_PROGRAM_ID);
    const bal = await withTimeout(connection.getTokenAccountBalance(ata, "confirmed"), RPC_TIMEOUT_MS, "getTokenBal(close)").catch(() => null);
    return { id: w.id, label: w.label, sol, tokens: bal?.value.uiAmount ?? 0 };
  });
  return res.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

// Confirm a tx, but treat blockhash-expiry as success if the signature actually
// landed (confirmTransaction throws TransactionExpiredBlockheightExceededError
// even for txns that confirmed) — prevents false failures that strand a rotate.
async function confirmSig(connection: Connection, signature: string, blockhash: string, lastValidBlockHeight: number) {
  try {
    // "processed" confirms ~1 slot sooner than "confirmed" — faster relay; the token-delta
    // guard is the safety net against a dropped/processed-then-reverted tx.
    const c = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "processed");
    if (c.value.err) throw new Error(`tx failed: ${JSON.stringify(c.value.err)}`);
    return;
  } catch (err) {
    const st = await connection.getSignatureStatus(signature, { searchTransactionHistory: true }).catch(() => null);
    const v = st?.value;
    if (v && !v.err && (v.confirmationStatus === "processed" || v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) return;
    throw err;
  }
}

const COMPUTE_UNITS = 230_000;

// One blockhash, reused across all txns in a run (valid ~60-90s) — saves a
// getLatestBlockhash round-trip on every buy/sell/transfer. Refreshes if stale.
let bhCache: { v: { blockhash: string; lastValidBlockHeight: number }; at: number } | null = null;
async function sharedBlockhash(connection: Connection) {
  if (bhCache && Date.now() - bhCache.at < 30_000) return bhCache.v;
  const v = await withTimeout(connection.getLatestBlockhash("processed"), RPC_TIMEOUT_MS, "getLatestBlockhash");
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
    const bal = await withTimeout(connection.getTokenAccountBalance(ata, "processed"), RPC_TIMEOUT_MS, "getTokenAccountBalance").catch(() => null);
    total = new BN(bal?.value.amount || "0");
    if (!total.isZero()) break;
    if (i < 6) await new Promise((r) => setTimeout(r, 400 * (i + 1) + Math.random() * 200)); // backoff + jitter (tightened for speed)
  }
  if (total.isZero()) return { skipped: "empty", solOut: 0 };
  const amount = total.muln(Math.max(1, Math.min(100, Math.round(pct)))).divn(100);
  if (amount.isZero()) return { skipped: "too-small", solOut: 0 };
  const state = await withTimeout(sdk.fetchSellState(mint, seller.publicKey, TOKEN_2022_PROGRAM_ID), RPC_TIMEOUT_MS, "fetchSellState");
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
  // PHANTOM-FILL GUARD: confirm the sell actually reduced our on-chain token balance —
  // but RETRY to absorb RPC read-after-write lag. A freshly-confirmed sell can read stale
  // for a second or two (Helius routes reads across nodes); without retries a perfectly
  // good sell false-reads as "unconfirmed" and the relay skips the sweep, stranding the
  // proceeds and breaking the chain (observed live: 3 of 4 rotation chains broke this way).
  let after = total;
  for (let i = 0; i < 6; i += 1) {
    after = await withTimeout(
      connection.getTokenAccountBalance(ata, "processed").then((b) => new BN(b.value.amount)).catch(() => after),
      RPC_TIMEOUT_MS, "getTokenAccountBalance(verify)",
    );
    if (after.lt(total)) break; // balance dropped → sell genuinely landed
    await new Promise((r) => setTimeout(r, 350 + Math.random() * 200));
  }
  // Only a sell whose balance NEVER dropped after retries is a real phantom (confirmSig
  // already verified the tx had no error, so this is rare — a true revert via the status race).
  if (after.gte(total)) return { skipped: "unconfirmed", solOut: 0 };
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

/** Pure resume decision: given the planned buy wallets + rotation targets and the set
 *  of wallets that ALREADY hold tokens on-chain, return what to skip. The chain is the
 *  source of truth — we never re-run an action whose effect we can already see, and we
 *  never trust a checkpoint over the chain. This is the safety-critical core of resume. */
export function resumeSkipSets(args: {
  buyWalletIds: string[];
  rotateTargets: (string | undefined)[];
  done: Set<string>;        // completed action keys from the checkpoint: "buy:<walletId>", "rotate:<idx>"
  heldIds: Set<string>;     // wallets currently holding tokens of the mint on-chain
  singleFill: Set<string>;  // wallets whose ONLY token-acquiring action is one (so "held" unambiguously ⇒ that action ran)
}): { buysToSkip: Set<string>; rotateIdxToSkip: Set<number> } {
  const { buyWalletIds, rotateTargets, done, heldIds, singleFill } = args;
  // Skip an action iff the checkpoint recorded it done, OR the chain proves its effect
  // already landed — but the chain ("holds tokens") is only an unambiguous proxy for a
  // SINGLE-fill wallet. A multi-fill wallet (dev's launch buy + a follow buy, or a spine
  // buyer that's also a rotation target) is skipped strictly per-action via `done`, so we
  // never wrongly skip its second action just because it holds tokens from the first.
  const buysToSkip = new Set<string>();
  for (const id of buyWalletIds) {
    if (done.has(`buy:${id}`) || (heldIds.has(id) && singleFill.has(id))) buysToSkip.add(id);
  }
  const rotateIdxToSkip = new Set<number>();
  rotateTargets.forEach((t, i) => {
    if (done.has(`rotate:${i}`) || (t !== undefined && heldIds.has(t) && singleFill.has(t))) rotateIdxToSkip.add(i);
  });
  return { buysToSkip, rotateIdxToSkip };
}

/** Pure upper-bound spend estimate for the cap (incl. rotation re-buys funded by sweeps).
 *  Shared by the dry-run audit and exported for tests. */
export function planSpendEstimate(devBuySol: unknown, buys: { walletId: string; sol?: unknown }[], rotates: { walletId: string; sellPct?: unknown }[]): number {
  const n = (v: unknown) => Number(v) || 0;
  const buyTotal = buys.reduce((t, a) => t + n(a.sol), 0);
  const rotEst = rotates.reduce((t, r) => { const src = buys.find((b) => b.walletId === r.walletId); return t + n(src?.sol) * (n(r.sellPct || 100) / 100); }, 0);
  return n(devBuySol) + buyTotal + rotEst;
}

export async function executeLive(
  plan: ExecutePlan,
  onLog: (entry: unknown) => void,
  opts: { resume?: { mint: string; done?: string[]; spentSol?: number }; onCheckpoint?: (p: { mint?: string; done?: string[]; spentSol?: number }) => void } = {},
) {
  const pre = await audit(plan);
  if (!pre.ok) throw new Error(`Audit failed: ${pre.errors.join("; ")}`);
  // Funding pre-flight now GATES execution (was advisory) — never spend on a launch
  // the plan can't fully fund, or the dev buy is sunk while follow-buys fail.
  if (!pre.fundingOk) {
    const short = pre.fundingChecks.filter((c) => !c.ok).map((c) => `${c.label} needs ${c.needSol.toFixed(3)}◎ has ${c.haveSol.toFixed(3)}◎`);
    throw new Error(`Underfunded — fund wallets before launching: ${short.join("; ")}`);
  }
  bhCache = null; // fresh blockhash for this run (no cross-run contamination)
  const caps = execCaps();
  const runDeadline = Date.now() + MAX_RUN_MS;
  // CUMULATIVE spend guard: on resume, seed from the checkpoint so the cap spans the
  // original run + this resume (not just this invocation). Per-action `done` set carries
  // forward so resume skips precisely what already completed (not "anything that holds").
  let spentSol = opts.resume?.spentSol ?? (Number(plan.launch.devBuySol) || 0);
  const done = new Set<string>(opts.resume?.done ?? []);
  const saveCp = () => opts.onCheckpoint?.({ done: [...done], spentSol });
  const wallets = await loadWallets();
  const dev = resolveDevWallet(plan, wallets)!;
  const urls = await rpcUrls();
  const picked = await pickHealthyConnection(urls); // failover: use the first healthy RPC
  const rpc = picked.url;
  const connection = picked.connection;
  const sdk = new OnlinePumpSdk(connection);
  const log: unknown[] = [];
  if (urls.length > 1) { try { onLog({ kind: "rpc", endpoint: new URL(rpc).host, candidates: urls.length }); } catch { /* */ } }

  // P&L reconciliation: capture the TRUE opening SOL of every involved wallet before
  // a single lamport moves, so the post-run report reflects the chain, not the log.
  const involvedIds = new Set<string>([dev.id]);
  for (const s of plan.steps) for (const a of s.actions) { involvedIds.add(a.walletId); if (a.toWalletId) involvedIds.add(a.toWalletId); }
  for (const s of plan.sells ?? []) involvedIds.add(s.walletId);
  const involved = [...involvedIds].map((id) => wallets.get(id)).filter(Boolean) as StoredWallet[];
  const openingSol = await snapshotOpeningSol(connection, involved).catch(() => new Map<string, number>());
  const push = (e: unknown) => { log.push(e); onLog(e); };

  // 1) Launch: create + dev buy, bundling the first step's buys when useJito.
  const resuming = Boolean(opts.resume?.mint);
  const firstStep = plan.steps[0];
  const firstBundleBuys = firstStep && firstStep.sendMode === "bundle"
    ? firstStep.actions.filter((a) => a.kind === "buy" && a.walletId !== dev.id)
    : [];
  const followBuyers = firstBundleBuys.map((a) => ({ wallet: toRecord(wallets.get(a.walletId)!), amount: Number(a.sol) || 0 }));
  const launchedBuyers = new Set(firstBundleBuys.map((a) => a.walletId));

  let mint: PublicKey;
  let launchSignature = "";
  if (resuming) {
    // RESUME: the coin already exists — never re-create it. Verify it's really on-chain
    // before continuing, so we don't run buys against a launch that never landed.
    mint = new PublicKey(opts.resume!.mint);
    push({ kind: "resume-start", mint: opts.resume!.mint });
    const exists = await withTimeout(connection.getAccountInfo(mint, "confirmed"), RPC_TIMEOUT_MS, "getAccountInfo(resume)").catch(() => null);
    if (!exists) return { mode: "live" as const, ok: false, error: "resume aborted: mint not found on-chain (launch never landed) — start a fresh run", mint: opts.resume!.mint, launchSignature: "", log };
  } else {
    push({ kind: "launch-start", name: plan.launch.name, symbol: plan.launch.symbol, devBuy: plan.launch.devBuySol, bundledBuys: followBuyers.length });
    // Launch is the first + largest spend — keep it inside the {ok,error} contract
    // so a partial failure returns cleanly instead of throwing a bare 500.
    let result: Awaited<ReturnType<typeof launchToken>>;
    try {
      result = await launchToken({
        deployerWallet: toRecord(dev), devWallet: toRecord(dev), followBuyers,
        rpcUrl: rpc, jitoUuid: plan.launch.useJito ? await readOptional("jito-uuid.txt") : "",
        jitoTipSol: Number(await readOptional("jito-tip-sol.txt")) || 0.1, pinataJwt: await readOptional("pinata-jwt.txt"), // 0.1◎ default = lands first try (launch.ts floors at 0.1 regardless)
        donateApiKey: "", coinType: plan.launch.coinType ?? "pump-sol",
        rewardMode: plan.launch.rewardMode ?? "creator",
        rewardWallet: plan.launch.rewardWallet ?? "", rewardGithubUserId: plan.launch.rewardGithubUserId ?? "",
        rewardCharityConfigId: plan.launch.rewardCharityConfigId ?? "", rewardCharities: [],
        rewardShareholders: (plan.launch.rewardSplit ?? []).filter((s) => s.wallet && s.pct > 0).map((s) => ({ kind: "wallet" as const, value: s.wallet, shareBps: Math.round(s.pct * 100) })),
        name: plan.launch.name, symbol: plan.launch.symbol, description: plan.launch.description ?? "",
        imageFile: plan.launch.imageDataUrl ? dataUrlToFile(plan.launch.imageDataUrl) : null,
        website: plan.launch.website ?? "", twitter: plan.launch.twitter ?? "", telegram: plan.launch.telegram ?? "",
        devBuySol: Number(plan.launch.devBuySol) || 0, slippage: Number(plan.launch.slippage) || 15,
        priorityFee: Number(plan.launch.priorityFee) || 0, fastMode: true, // skip pre-send sims (verifyBundleOnChain still confirms)
        jitoBundle: Boolean(plan.launch.useJito && followBuyers.length), agentBuybackBps: 0,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "launch failed";
      push({ kind: "error", action: "launch", message: msg });
      return { mode: "live" as const, ok: false, error: msg, mint: "", launchSignature: "", log };
    }
    mint = new PublicKey(result.mint);
    launchSignature = result.signature;
    opts.onCheckpoint?.({ mint: result.mint }); // persist the mint ASAP → resume anchor (never re-create)
    push({ kind: "launch-done", mint: result.mint, signature: result.signature, solscan: `https://solscan.io/tx/${result.signature}`, rewardSignature: result.rewardSignature, agentSignature: result.agentSignature, bundleId: result.bundleId, devBuySignatures: result.buySignatures });
  }

  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  const slippage = Number(plan.launch.slippage) || 15;
  const priorityFee = Number(plan.launch.priorityFee) || 0.00001;

  // On resume, read which wallets ALREADY hold tokens on-chain → skip those actions.
  let heldIds = new Set<string>();
  if (resuming) {
    const holdings = await snapshotClosing(connection, mint, involved.map((w) => ({ id: w.id, label: w.label, publicKey: w.publicKey })));
    heldIds = new Set(holdings.filter((h) => h.tokens > 0).map((h) => h.id));
    push({ kind: "resume-holdings", walletsAlreadyFilled: heldIds.size });
  }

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

  // RESUME: skip an action iff the checkpoint recorded it done, or the chain proves its
  // effect landed AND the wallet is single-fill (so "held" can't be from another action).
  // singleFill = wallets whose only token-acquiring action is one (dev's launch buy counts).
  const fillCount = new Map<string, number>();
  const bump = (id?: string) => { if (id) fillCount.set(id, (fillCount.get(id) ?? 0) + 1); };
  if ((Number(plan.launch.devBuySol) || 0) > 0) bump(dev.id);
  for (const b of buyJobs) bump(b.walletId);
  for (const a of rotateQueue) bump(a.toWalletId);
  const singleFill = new Set([...fillCount.entries()].filter(([, c]) => c === 1).map(([id]) => id));
  const skips = resumeSkipSets({ buyWalletIds: buyJobs.map((b) => b.walletId), rotateTargets: rotateQueue.map((a) => a.toWalletId), done, heldIds, singleFill });
  const buysToRun = buyJobs.filter((b) => { if (skips.buysToSkip.has(b.walletId)) { push({ kind: "buy-skipped", wallet: wallets.get(b.walletId)?.label, reason: "resume-already-done" }); return false; } return true; });

  // FAST BUY PHASE — every buy spends its own funded SOL, so they're independent,
  // but they all hit the SAME curve, so firing all N at once stampedes one slot.
  // Cap in-flight buys (LILY_BUY_CONCURRENCY, default 8) + jitter starts so a 60-wallet
  // fan-out lands smoothly instead of cascading slippage / 429-ing the RPC.
  if (buysToRun.length && Date.now() > runDeadline) {
    buyFailures += buysToRun.length;
    push({ kind: "error", action: "buy", message: "run deadline exceeded — follow buys skipped" });
  } else if (buysToRun.length) {
    const batchSol = buysToRun.reduce((t, b) => t + b.sol, 0);
    if (spentSol + batchSol > caps.totalSpend + 1e-9) {
      buyFailures += buysToRun.length;
      push({ kind: "error", action: "buy", message: `spend cap ${caps.totalSpend}◎ would be exceeded (${(spentSol + batchSol).toFixed(3)}◎) — follow buys skipped` });
    } else {
      const conc = Math.max(1, Number(process.env.LILY_BUY_CONCURRENCY) || 8);
      // Each buy fetches its OWN fresh blockhash (no shared/pinned one — under bounded
      // concurrency a single blockhash expires for the late waves → mass failures) and is
      // bounded by a per-buy timeout. onSent persists each sig BEFORE confirm (crash-safe).
      const results = await mapLimit(buysToRun, conc, 80, (b) =>
        withTimeout(buyPumpSolToken({ rpcUrl: rpc, mint: mint.toBase58(), buyer: toRecord(wallets.get(b.walletId)!), solAmount: b.sol, slippage, priorityFee, connection, global, feeConfig, fast: true,
          // mark done on SEND (favor under-fill over double-spend on a crash mid-confirm)
          onSent: (sig) => { done.add(`buy:${b.walletId}`); saveCp(); push({ kind: "buy-sent", wallet: wallets.get(b.walletId)?.label, sol: b.sol, signature: sig }); } }), BUY_TIMEOUT_MS, `buy ${wallets.get(b.walletId)?.label ?? b.walletId}`));
      results.forEach((res, idx) => {
        const b = buysToRun[idx];
        if (res.status === "fulfilled") { spentSol += b.sol; push({ kind: "buy", wallet: wallets.get(b.walletId)?.label, sol: b.sol, signature: res.value.signature, verified: res.value.verified }); }
        else { buyFailures += 1; push({ kind: "error", action: "buy", wallet: wallets.get(b.walletId)?.label, message: res.reason instanceof Error ? res.reason.message : "buy failed" }); }
      });
      saveCp(); // persist cumulative spend after the batch
    }
  }

  // ROTATION RELAY — each rotation sells, sweeps proceeds, and the target buys, so
  // the next can only run after the prior funds it. Sequential by necessity; abort
  // on failure so a later rotate never runs on phantom state.
  for (let ri = 0; ri < rotateQueue.length; ri += 1) {
    const a = rotateQueue[ri];
    if (aborted) break;
    if (Date.now() > runDeadline) { push({ kind: "error", action: "rotate", message: "run deadline exceeded — halting before further spend" }); errorMsg = "run deadline exceeded"; aborted = true; break; }
    if (skips.rotateIdxToSkip.has(ri)) { push({ kind: "rotate-skipped", to: wallets.get(a.toWalletId!)?.label, reason: "resume-already-filled" }); continue; }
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
        const balLamports = await withTimeout(connection.getBalance(from.publicKey, "confirmed"), RPC_TIMEOUT_MS, "getBalance(rotate)");
        const avail = balLamports / LAMPORTS_PER_SOL - 0.003;
        const sweep = Math.max(0, Math.min(sell.solOut, avail));
        let buySig: string | undefined;
        if (spentSol + sweep > caps.totalSpend + 1e-9) {
          push({ kind: "rotate-skipped", from: wallets.get(a.walletId)?.label, to: to.label, reason: "spend-cap" });
        } else if (sweep > 0.001) {
          done.add(`rotate:${ri}`); saveCp(); // mark before the sweep+rebuy (favor under-fill over double-spend)
          await transferSol(connection, from, new PublicKey(to.publicKey), sweep);
          // Buy with sweep/(1+slippage), NOT the full sweep: a pump buy can spend up to
          // quote*(1+slippage), so buying the whole sweep can need more SOL than was swept
          // and fails "insufficient lamports" (this halted a live relay). Sizing down keeps
          // the max cost ≤ sweep; the small remainder stays in the wallet (recoverable).
          const rebuySol = sweep / (1 + slippage / 100);
          const r = await withTimeout(buyPumpSolToken({ rpcUrl: rpc, mint: mint.toBase58(), buyer: toRecord(to), solAmount: rebuySol, slippage, priorityFee, connection, global, feeConfig, fast: true }), BUY_TIMEOUT_MS, `rotate-buy ${to.label}`);
          buySig = r.signature;
          spentSol += sweep; saveCp();
          push({ kind: "rotate", from: wallets.get(a.walletId)?.label, to: to.label, sellPct: a.sellPct, sweepSol: Number(sweep.toFixed(4)), sellSig: sell.signature, buySig });
        } else {
          push({ kind: "rotate", from: wallets.get(a.walletId)?.label, to: to.label, sellPct: a.sellPct, sweepSol: Number(sweep.toFixed(4)), sellSig: sell.signature, buySig });
        }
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
      if (Date.now() - t0 > MAX_MON_MS || Date.now() > runDeadline) { push({ kind: "monitor-timeout" }); break; }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  // ON-CHAIN RECONCILIATION — read the real closing balances and report actual P&L
  // per wallet vs the opening snapshot. Best-effort: never fails the run.
  let reconciliation: ReturnType<typeof summarizeReconciliation> & { source: string; trackedSpendSol: number } | null = null;
  try {
    const closing = await snapshotClosing(connection, mint, involved.map((w) => ({ id: w.id, label: w.label, publicKey: w.publicKey })));
    reconciliation = { source: "on-chain", trackedSpendSol: Number(spentSol.toFixed(6)), ...summarizeReconciliation(openingSol, closing) };
    push({ kind: "reconciliation", ...reconciliation });
  } catch (e) {
    push({ kind: "reconcile-failed", message: e instanceof Error ? e.message : "reconcile failed" });
  }

  // Honest status: the launch can succeed yet have failed follow-buys/sells. Surface
  // that as "partial" instead of a flat ok:true that hides the failures (audit HIGH).
  const partial = !aborted && (buyFailures > 0 || sellFailures > 0);
  const ok = !aborted;
  const status = aborted ? "halted" : partial ? "partial" : "ok";
  push({ kind: aborted ? "halted" : partial ? "partial" : "done", mint: mint.toBase58(), ok, partial, status, buyFailures, sellFailures });
  return { mode: "live" as const, ok, partial, status, error: ok ? undefined : errorMsg, buyFailures, sellFailures, reconciliation, mint: mint.toBase58(), launchSignature, log };
}
