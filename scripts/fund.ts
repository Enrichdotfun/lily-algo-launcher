// Top up every wallet from the main (first) wallet to a target balance.
//   FUND_TARGET=0.02 npx tsx scripts/fund.ts
import { readFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { readWalletsFile } from "../server/keystore";

const TARGET = Number(process.env.FUND_TARGET || 0.03); // ≥ bundle launch dev buffer (reconciled with fundNeeds)
const DRY = process.env.FUND_DRY_RUN === "1" || process.env.FUND_DRY_RUN === "true";
const rpc = readFileSync(".secrets/rpc-url.txt", "utf8").trim();
const c = new Connection(rpc, "confirmed");
type Rec = { label: string; publicKey: string; secretKeyBase58: string };
const sol = async (pk: string) => (await c.getBalance(new PublicKey(pk), "confirmed")) / LAMPORTS_PER_SOL;

(async () => {
  const ws: Rec[] = await readWalletsFile<Rec>(".secrets/wallets.json");
  if (ws.length < 2) { console.log("Need at least 2 wallets (main + targets)."); return; }
  const dev = ws[0];
  const devKp = Keypair.fromSecretKey(bs58.decode(dev.secretKeyBase58));
  if (DRY) console.log("DRY RUN — no transactions will be sent");
  console.log(`Main ${dev.publicKey} = ${(await sol(dev.publicKey)).toFixed(4)}◎ · topping ${ws.length - 1} wallets to ${TARGET}◎`);
  for (const w of ws.slice(1)) {
    const bal = await sol(w.publicKey);
    const need = TARGET - bal;
    if (need <= 0.0005) { console.log(`  ${w.label.padEnd(10)} ok (${bal.toFixed(4)}◎)`); continue; }
    if (DRY) { console.log(`  ${w.label.padEnd(10)} would +${need.toFixed(4)}◎ (dry-run)`); continue; }
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: devKp.publicKey, recentBlockhash: blockhash,
      instructions: [SystemProgram.transfer({ fromPubkey: devKp.publicKey, toPubkey: new PublicKey(w.publicKey), lamports: Math.floor(need * LAMPORTS_PER_SOL) })],
    }).compileToV0Message());
    tx.sign([devKp]);
    const sig = bs58.encode(tx.signatures[0]);
    await c.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
    await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    console.log(`  ${w.label.padEnd(10)} +${need.toFixed(4)}◎  ${sig.slice(0, 8)}`);
  }
  console.log(`done · main now ${(await sol(dev.publicKey)).toFixed(4)}◎`);
})().catch((e) => { console.error("FUND ERROR:", e); process.exit(1); });
