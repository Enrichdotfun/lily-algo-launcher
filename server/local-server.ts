// Local backend for Lily Algo Launcher — REAL wallet creation + on-chain
// balances. Runs on your machine only; private keys live in ./.secrets
// (gitignored) and never touch the public deploy. Execution (buy/sell/rotate)
// is wired in a later phase on top of this same server.
//
// Run:  npm run server   (tsx server/local-server.ts, port 8899)

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import bs58 from "bs58";
import { audit, executeLive, type ExecutePlan } from "./execute";
import { JobStore } from "./jobs";
import { readWalletsFile, writeWalletsFile } from "./keystore";
import { recoverToMain } from "./recover";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const secretsDir = path.join(root, ".secrets");
const walletsPath = path.join(secretsDir, "wallets.json");
const port = Number(process.env.PORT || 8899);
const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";

type WalletRec = {
  id: string;
  label: string;
  publicKey: string;
  secretKeyBase58: string;
  createdAt: string;
};

async function readWallets(): Promise<WalletRec[]> {
  return readWalletsFile<WalletRec>(walletsPath);
}

async function writeWallets(wallets: WalletRec[]) {
  await writeWalletsFile<WalletRec>(walletsPath, wallets);
}

async function rpcUrl(): Promise<string> {
  if (process.env.RPC_URL?.trim()) return process.env.RPC_URL.trim();
  const file = path.join(secretsDir, "rpc-url.txt");
  if (existsSync(file)) {
    const v = (await readFile(file, "utf8")).trim();
    if (v) return v;
  }
  return DEFAULT_RPC;
}

function publicWallet(w: WalletRec) {
  return { id: w.id, label: w.label, publicKey: w.publicKey, createdAt: w.createdAt };
}

// Live, on-chain pump.fun fee tiers for the simulator (read-only, no keys). Cached
// 5 min — the schedule changes rarely. The sim looks up bps per trade by market cap;
// without this (demo build) it falls back to the verified genesis tier.
let feeScheduleCache: { v: unknown; at: number } | null = null;
async function feeSchedule() {
  if (feeScheduleCache && Date.now() - feeScheduleCache.at < 5 * 60_000) return feeScheduleCache.v;
  const sdk = new OnlinePumpSdk(new Connection(await rpcUrl(), "confirmed"));
  const [global, feeConfig] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig().catch(() => null)]);
  const bn = (x: unknown) => Number((x as { toString(): string }).toString());
  const tiers = ((feeConfig?.feeTiers ?? []) as Array<{ marketCapLamportsThreshold: unknown; fees: { protocolFeeBps: unknown; creatorFeeBps: unknown } }>)
    .map((t) => ({ thresholdSol: bn(t.marketCapLamportsThreshold) / LAMPORTS_PER_SOL, protocolBps: bn(t.fees.protocolFeeBps), creatorBps: bn(t.fees.creatorFeeBps) }))
    .sort((a, b) => a.thresholdSol - b.thresholdSol);
  const v = { tiers, fallbackProtocolBps: bn(global.feeBasisPoints), fallbackCreatorBps: bn(global.creatorFeeBasisPoints) };
  feeScheduleCache = { v, at: Date.now() };
  return v;
}

async function status() {
  const url = await rpcUrl();
  const wallets = await readWallets();
  return {
    ok: true,
    rpc: Boolean(url),
    rpcHost: (() => { try { return new URL(url).host; } catch { return ""; } })(),
    walletCount: wallets.length,
  };
}

async function createWallets(body: { count?: number; labelPrefix?: string }) {
  const count = Math.max(1, Math.min(200, Math.floor(Number(body.count) || 1)));
  const wallets = await readWallets();
  const created: WalletRec[] = [];
  for (let i = 0; i < count; i += 1) {
    const kp = Keypair.generate();
    const rec: WalletRec = {
      id: randomUUID(),
      label: `${body.labelPrefix || "Wallet"} ${wallets.length + created.length + 1}`,
      publicKey: kp.publicKey.toBase58(),
      secretKeyBase58: bs58.encode(kp.secretKey),
      createdAt: new Date().toISOString(),
    };
    created.push(rec);
  }
  await writeWallets([...wallets, ...created]);
  return { created: created.map(publicWallet) };
}

async function importWallet(body: { secretKey?: string; label?: string }) {
  const raw = (body.secretKey || "").trim();
  if (!raw) throw new Error("Paste a private key");
  let bytes: Uint8Array;
  try { bytes = raw.startsWith("[") ? Uint8Array.from(JSON.parse(raw) as number[]) : bs58.decode(raw); } catch { throw new Error("Invalid private key"); }
  let kp: Keypair;
  try { kp = Keypair.fromSecretKey(bytes); } catch { throw new Error("Invalid private key"); }
  const wallets = await readWallets();
  const pub = kp.publicKey.toBase58();
  if (wallets.some((w) => w.publicKey === pub)) return { created: [], duplicate: true };
  const rec: WalletRec = {
    id: randomUUID(), label: body.label || `Wallet ${wallets.length + 1}`,
    publicKey: pub, secretKeyBase58: bs58.encode(kp.secretKey), createdAt: new Date().toISOString(),
  };
  await writeWallets([...wallets, rec]);
  return { created: [publicWallet(rec)], duplicate: false };
}

async function deleteWallet(body: { id?: string }) {
  const wallets = await readWallets();
  const next = wallets.filter((w) => w.id !== body.id);
  await writeWallets(next);
  return { deleted: wallets.length - next.length };
}

async function listWallets() {
  return { wallets: (await readWallets()).map(publicWallet) };
}

async function balances(mint?: string) {
  const wallets = await readWallets();
  const connection = new Connection(await rpcUrl(), "confirmed");
  const mintKey = mint ? safePublicKey(mint) : null;
  const out = await Promise.all(
    wallets.map(async (w) => {
      const owner = new PublicKey(w.publicKey);
      const sol = await connection.getBalance(owner, "confirmed").then((l) => l / LAMPORTS_PER_SOL).catch(() => 0);
      let tokens = 0;
      if (mintKey) {
        tokens = await connection
          .getParsedTokenAccountsByOwner(owner, { mint: mintKey })
          .then((r) => r.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0))
          .catch(() => 0);
      }
      return { id: w.id, publicKey: w.publicKey, sol, tokens };
    }),
  );
  return { balances: out };
}

function safePublicKey(v: string): PublicKey | null {
  try { return new PublicKey(v); } catch { return null; }
}

// Fund wallets: send SOL from one wallet (the main/dev wallet) to others.
async function fundWallets(body: { fromId?: string; transfers?: { toId: string; sol: number }[] }) {
  const wallets = await readWallets();
  const byId = new Map(wallets.map((w) => [w.id, w]));
  const from = body.fromId ? byId.get(body.fromId) : undefined;
  if (!from) throw new Error("Funding source wallet not found");
  const transfers = (body.transfers ?? []).filter((t) => byId.has(t.toId) && Number(t.sol) > 0);
  const MAX_TOTAL = Number(process.env.LILY_MAX_TOTAL_SPEND) || 20;
  const total = transfers.reduce((s, t) => s + Number(t.sol), 0);
  if (total > MAX_TOTAL) throw new Error(`Total funding ${total.toFixed(3)}◎ exceeds cap ${MAX_TOTAL}◎`);
  const connection = new Connection(await rpcUrl(), "confirmed");
  const fromKp = Keypair.fromSecretKey(bs58.decode(from.secretKeyBase58));
  const have = await connection.getBalance(fromKp.publicKey, "confirmed").then((l) => l / LAMPORTS_PER_SOL);
  if (have < total + 0.002) throw new Error(`Main wallet has ${have.toFixed(4)}◎, needs ${(total + 0.002).toFixed(4)}◎`);
  const results: { toId: string; sol: number; signature?: string; error?: string }[] = [];
  for (const t of transfers) {
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new VersionedTransaction(new TransactionMessage({
        payerKey: fromKp.publicKey, recentBlockhash: blockhash,
        instructions: [SystemProgram.transfer({ fromPubkey: fromKp.publicKey, toPubkey: new PublicKey(byId.get(t.toId)!.publicKey), lamports: Math.floor(Number(t.sol) * LAMPORTS_PER_SOL) })],
      }).compileToV0Message());
      tx.sign([fromKp]);
      const signature = bs58.encode(tx.signatures[0]);
      await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
      await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
      results.push({ toId: t.toId, sol: t.sol, signature });
    } catch (e) {
      results.push({ toId: t.toId, sol: t.sol, error: e instanceof Error ? e.message : "failed" });
    }
  }
  return { funded: results.filter((r) => r.signature).length, total, results };
}

// Export full wallet backup (incl. secret keys) for the operator to download.
async function exportWallets() {
  return { updatedAt: new Date().toISOString(), wallets: await readWallets() };
}

// ---- http plumbing + local-only security ----
// Threat model: while this server runs, a malicious website in the user's
// browser could try to spend their SOL via cross-origin requests. Defenses:
//  1) NO wildcard CORS — only the app's dev origin is allowed to read responses,
//     so a cross-origin preflight for our required custom header fails.
//  2) Mutating endpoints require the `x-lily-app` header. A cross-origin request
//     can't set a custom header without a preflight, which we reject — blocking
//     CSRF (incl. text/plain simple-POST tricks).
//  3) Host-header allowlist to blunt DNS-rebinding.
const ALLOW_ORIGINS = new Set([`http://127.0.0.1:5273`, `http://localhost:5273`]);
const ALLOW_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
const MAX_BODY = 8 * 1024 * 1024; // 8 MB

function corsHeaders(origin?: string): Record<string, string> {
  if (origin && ALLOW_ORIGINS.has(origin)) {
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type,x-lily-app",
      "vary": "Origin",
    };
  }
  return {};
}
function sendJson(res: ServerResponse, code: number, body: unknown, origin?: string) {
  res.writeHead(code, { "content-type": "application/json", ...corsHeaders(origin) });
  res.end(JSON.stringify(body));
}

function readBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > MAX_BODY) { reject(new Error("request body too large")); req.destroy(); }
    });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : ({} as T)); } catch { resolve({} as T); } });
    req.on("error", reject);
  });
}

let liveBusy = false; // single-flight guard: never run two live executions at once
const jobs = new JobStore(path.join(secretsDir, "jobs"));

createServer(async (req, res) => {
  const origin = req.headers.origin;
  const host = req.headers.host || "";
  if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders(origin)); return res.end(); }
  // anti DNS-rebinding: only serve our own host
  if (!ALLOW_HOSTS.has(host)) return sendJson(res, 403, { error: "forbidden host" }, origin);
  // CSRF: mutating endpoints must carry the app header (cross-origin can't set it)
  const mutating = req.method === "POST" || req.method === "DELETE";
  if (mutating && req.headers["x-lily-app"] !== "1") return sendJson(res, 403, { error: "missing app header" }, origin);

  const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  try {
    if (url.pathname === "/api/status" && req.method === "GET") return sendJson(res, 200, await status(), origin);
    if (url.pathname === "/api/fee-schedule" && req.method === "GET") return sendJson(res, 200, await feeSchedule(), origin);
    if (url.pathname === "/api/wallets" && req.method === "GET") return sendJson(res, 200, await listWallets(), origin);
    if (url.pathname === "/api/wallets/create" && req.method === "POST") return sendJson(res, 200, await createWallets(await readBody(req)), origin);
    if (url.pathname === "/api/wallets/import" && req.method === "POST") {
      try { return sendJson(res, 200, await importWallet(await readBody(req)), origin); }
      catch (e) { return sendJson(res, 400, { error: e instanceof Error ? e.message : "import failed" }, origin); }
    }
    if (url.pathname === "/api/wallets" && req.method === "DELETE") return sendJson(res, 200, await deleteWallet(await readBody(req)), origin);
    if (url.pathname === "/api/wallets/balances" && req.method === "GET") return sendJson(res, 200, await balances(url.searchParams.get("mint") || undefined), origin);
    if (url.pathname === "/api/wallets/fund" && req.method === "POST") {
      try { return sendJson(res, 200, await fundWallets(await readBody(req)), origin); }
      catch (e) { return sendJson(res, 400, { error: e instanceof Error ? e.message : "fund failed" }, origin); }
    }
    if (url.pathname === "/api/wallets/export" && req.method === "POST") return sendJson(res, 200, await exportWallets(), origin);
    if (url.pathname === "/api/wallets/recover" && req.method === "POST") {
      try { const b = await readBody<{ mainId?: string }>(req); return sendJson(res, 200, await recoverToMain(new Connection(await rpcUrl(), "confirmed"), await readWallets(), b.mainId), origin); }
      catch (e) { return sendJson(res, 400, { error: e instanceof Error ? e.message : "recover failed" }, origin); }
    }
    // poll a live job: GET /api/execute/<jobId>
    if (url.pathname.startsWith("/api/execute/") && req.method === "GET") {
      const id = url.pathname.slice("/api/execute/".length);
      const job = await jobs.getPersisted(id);
      if (!job) return sendJson(res, 404, { error: "no such job" }, origin);
      return sendJson(res, 200, job, origin);
    }
    // launch history (persisted jobs) for the Launch tab
    if (url.pathname === "/api/launches" && req.method === "GET") {
      const list = await jobs.list(40);
      const launches = list.map((j) => {
        const r = (j.result ?? {}) as Record<string, unknown>;
        const log = (Array.isArray(r.log) ? r.log : j.log ?? []) as Record<string, unknown>[];
        const ls = log.find((e) => e.kind === "launch-start");
        const ld = log.find((e) => e.kind === "launch-done");
        return {
          id: j.id, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt,
          ok: typeof r.ok === "boolean" ? r.ok : null,
          mint: (r.mint as string) || (ld?.mint as string) || "",
          name: (ls?.name as string) || "", symbol: (ls?.symbol as string) || "",
          log,
        };
      });
      return sendJson(res, 200, { launches }, origin);
    }
    if (url.pathname === "/api/execute" && req.method === "POST") {
      const body = await readBody<{ plan?: ExecutePlan; mode?: "audit" | "live"; idempotencyKey?: string; resume?: boolean }>(req);
      if (!body.plan) return sendJson(res, 400, { error: "missing plan" }, origin);
      // audit (dry-run) is fast + spends nothing → stay synchronous
      if (body.mode !== "live") return sendJson(res, 200, await audit(body.plan), origin);
      // live → idempotent async job (survives a dropped socket AND a restart; same key never double-launches)
      await jobs.hydrate(); // ensure disk-persisted keys are loaded before we dedupe (no-op after first call)
      const plan = body.plan;
      if (body.idempotencyKey) {
        const existing = jobs.findByKey(body.idempotencyKey);
        // RESUME: an interrupted run can be continued (same key + resume:true). It skips
        // the launch (coin already created) and re-does only what's not yet on-chain.
        if (existing && existing.status === "interrupted" && body.resume) {
          if (!existing.checkpoint?.mint) return sendJson(res, 409, { error: "cannot resume: no mint checkpoint (launch may not have landed) — verify on-chain, then start a fresh run" }, origin);
          if (liveBusy) return sendJson(res, 409, { error: "a live execution is already running" }, origin);
          liveBusy = true;
          const rid = existing.id;
          const resumeMint = existing.checkpoint.mint;
          jobs.resume(rid);
          void executeLive(plan, (e) => jobs.append(rid, e), { resume: { mint: resumeMint, done: existing.checkpoint.done ?? [], spentSol: existing.checkpoint.spentSol }, onCheckpoint: (p) => jobs.checkpoint(rid, p) })
            .then((r) => jobs.finish(rid, "done", r))
            .catch((e) => jobs.finish(rid, "failed", undefined, e instanceof Error ? e.message : "failed"))
            .finally(() => { liveBusy = false; });
          return sendJson(res, 200, { jobId: rid, status: "running", resumed: true }, origin);
        }
        if (existing) return sendJson(res, 200, { jobId: existing.id, status: existing.status, deduped: true }, origin);
      }
      if (liveBusy) return sendJson(res, 409, { error: "a live execution is already running" }, origin);
      liveBusy = true;
      const id = randomUUID();
      jobs.create(id, body.idempotencyKey);
      // fire-and-forget: progress + result persist to disk; client polls GET /api/execute/:id
      void executeLive(plan, (e) => jobs.append(id, e), { onCheckpoint: (p) => jobs.checkpoint(id, p) })
        .then((r) => jobs.finish(id, "done", r))
        .catch((e) => jobs.finish(id, "failed", undefined, e instanceof Error ? e.message : "failed"))
        .finally(() => { liveBusy = false; });
      return sendJson(res, 200, { jobId: id, status: "running" }, origin);
    }
    return sendJson(res, 404, { error: "not found" }, origin);
  } catch (error) {
    // don't leak internals to the caller
    console.error("[api error]", error);
    return sendJson(res, 500, { error: "server error" }, origin);
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Lily Algo Launcher backend: http://127.0.0.1:${port} (local-only, CSRF-guarded)`);
  // Rehydrate the durable job store so idempotency + dedupe survive this restart,
  // and flag any run orphaned by the previous process as "interrupted".
  void jobs.hydrate().then(({ loaded, interrupted }) => {
    if (loaded) console.log(`  job store: ${loaded} jobs loaded${interrupted ? `, ${interrupted} interrupted (reconcile on-chain before retry)` : ""}`);
  });
});
