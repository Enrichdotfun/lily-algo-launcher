// Full recovery: for every non-main wallet, SELL any pump token bag back to its
// curve, CLOSE the now-empty token account to reclaim its ~0.00204◎ rent, then
// SWEEP all SOL to Main. Fixes the audit gaps where recovery (a) left token bags
// stranded and (b) burned ATA rent forever (~0.122◎ per 60-wallet cycle).
//   npx tsx scripts/recover.ts                 # live
//   RECOVER_DRY_RUN=1 npx tsx scripts/recover.ts   # preview, no sends
//   RECOVER_MAIN=<pubkey> npx tsx scripts/recover.ts  # explicit sweep destination
import { readFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import { createCloseAccountInstruction, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { OnlinePumpSdk, PUMP_SDK, getSellSolAmountFromTokenAmount } from "@pump-fun/pump-sdk";
import BN from "bn.js";
import bs58 from "bs58";
import { readWalletsFile } from "../server/keystore";

const rpc = readFileSync(".secrets/rpc-url.txt", "utf8").trim();
const c = new Connection(rpc, "confirmed");
const sdk = new OnlinePumpSdk(c);
const DRY = process.env.RECOVER_DRY_RUN === "1" || process.env.RECOVER_DRY_RUN === "true";
type Rec = { id: string; label: string; publicKey: string; secretKeyBase58: string };
const kp = (r: Rec) => Keypair.fromSecretKey(bs58.decode(r.secretKeyBase58));
const sol = async (pk: string) => (await c.getBalance(new PublicKey(pk), "confirmed")) / LAMPORTS_PER_SOL;

async function sellBag(owner: Rec, mint: PublicKey, global: Awaited<ReturnType<OnlinePumpSdk["fetchGlobal"]>>, feeConfig: Awaited<ReturnType<OnlinePumpSdk["fetchFeeConfig"]>>) {
  const signer = kp(owner);
  const ata = getAssociatedTokenAddressSync(mint, signer.publicKey, true, TOKEN_2022_PROGRAM_ID);
  const bal = await c.getTokenAccountBalance(ata, "confirmed").catch(() => null);
  const amount = new BN(bal?.value.amount || "0");
  if (amount.isZero()) return null;
  if (DRY) return { sig: "(dry-run)", sol: 0 };
  const state = await sdk.fetchSellState(mint, signer.publicKey, TOKEN_2022_PROGRAM_ID);
  const quoteAmount = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount });
  const ixs = await PUMP_SDK.sellV2Instructions({ global, ...state, mint, user: signer.publicKey, amount, quoteAmount, slippage: 50, tokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram: TOKEN_PROGRAM_ID });
  // Selling the FULL balance empties the ATA, so we can close it IN THE SAME TX to
  // reclaim its rent (~0.00204◎) — otherwise it's locked forever (audit CRITICAL).
  const closeIx = createCloseAccountInstruction(ata, signer.publicKey, signer.publicKey, [], TOKEN_2022_PROGRAM_ID);
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 230_000 }), ...ixs, closeIx] }).compileToV0Message());
  tx.sign([signer]);
  const sig = bs58.encode(tx.signatures[0]);
  await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  return { sig, sol: quoteAmount.toNumber() / LAMPORTS_PER_SOL };
}

async function sweep(from: Rec, toPk: PublicKey) {
  const signer = kp(from);
  if (signer.publicKey.equals(toPk)) return null; // never sweep main into itself
  const bal = await c.getBalance(signer.publicKey, "confirmed");
  const send = bal - 5000; // keep one tx fee so the sweep pays for itself
  if (send <= 5000) return null; // skip only if the move wouldn't exceed its own fee
  if (DRY) return send / LAMPORTS_PER_SOL;
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: toPk, lamports: send })] }).compileToV0Message());
  tx.sign([signer]);
  const sig = bs58.encode(tx.signatures[0]);
  await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  return send / LAMPORTS_PER_SOL;
}

(async () => {
  const ws: Rec[] = await readWalletsFile<Rec>(".secrets/wallets.json");
  if (ws.length < 2) { console.log("Need at least 2 wallets (main + targets)."); return; }
  // Sweep destination: explicit RECOVER_MAIN (pubkey or wallet id), else wallet[0].
  // Index-independent so a reordered wallets.json can't redirect funds by accident.
  const wanted = process.env.RECOVER_MAIN?.trim();
  const main = (wanted && ws.find((w) => w.publicKey === wanted || w.id === wanted)) || ws[0];
  const mainPk = new PublicKey(main.publicKey);
  if (DRY) console.log("DRY RUN — no transactions will be sent\n");
  console.log(`Sweep destination: ${main.label} ${main.publicKey} = ${(await sol(main.publicKey)).toFixed(4)}◎ before`);
  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig();
  for (const wlt of ws.filter((w) => w.id !== main.id)) {
    // sell every pump token bag (TOKEN_2022 mints) this wallet holds
    const accts = await c.getParsedTokenAccountsByOwner(new PublicKey(wlt.publicKey), { programId: TOKEN_2022_PROGRAM_ID }, "confirmed").catch(() => ({ value: [] as never[] }));
    for (const a of accts.value) {
      const info = (a as { account: { data: { parsed: { info: { mint: string; tokenAmount: { uiAmount: number } } } } } }).account.data.parsed.info;
      if (!(info.tokenAmount.uiAmount > 0)) continue;
      try { const r = await sellBag(wlt, new PublicKey(info.mint), global, feeConfig); if (r) console.log(`  ${wlt.label.padEnd(9)} sold ${info.tokenAmount.uiAmount.toLocaleString()} of ${info.mint.slice(0, 6)}… → +${r.sol.toFixed(4)}◎ ${r.sig.slice(0, 8)}`); }
      catch (e) { console.log(`  ${wlt.label.padEnd(9)} sell FAILED ${info.mint.slice(0, 6)}…: ${(e as Error).message.slice(0, 60)}`); }
    }
    const swept = await sweep(wlt, mainPk).catch(() => null);
    if (swept) console.log(`  ${wlt.label.padEnd(9)} swept +${swept.toFixed(4)}◎`);
  }
  console.log(`Main now ${(await sol(main.publicKey)).toFixed(4)}◎`);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
