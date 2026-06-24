// Recover-to-Main: for every non-main wallet, sell any pump token bag back to its
// curve, CLOSE the emptied token account (reclaims ~0.00204◎ rent), then sweep all SOL
// to Main. Mirrors scripts/recover.ts so the UI button and the CLI behave identically.
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import { createCloseAccountInstruction, getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { OnlinePumpSdk, PUMP_SDK, getSellSolAmountFromTokenAmount } from "@pump-fun/pump-sdk";
import BN from "bn.js";
import bs58 from "bs58";

type W = { id: string; label: string; publicKey: string; secretKeyBase58: string };
export type RecoverRow = { wallet: string; soldBags: number; sweptSol: number; error?: string };

export async function recoverToMain(connection: Connection, wallets: W[], mainId?: string) {
  const sdk = new OnlinePumpSdk(connection);
  const main = wallets.find((w) => w.id === mainId) ?? wallets[0];
  if (!main) throw new Error("No main wallet");
  const mainPk = new PublicKey(main.publicKey);
  const kp = (w: W) => Keypair.fromSecretKey(bs58.decode(w.secretKeyBase58));
  const global = await sdk.fetchGlobal();
  const feeConfig = await sdk.fetchFeeConfig().catch(() => null);
  const mainBefore = (await connection.getBalance(mainPk, "confirmed")) / LAMPORTS_PER_SOL;
  const rows: RecoverRow[] = [];
  let totalSwept = 0;

  for (const w of wallets.filter((x) => x.id !== main.id)) {
    const row: RecoverRow = { wallet: w.label, soldBags: 0, sweptSol: 0 };
    const signer = kp(w);
    try {
      // sell + close every Token-2022 bag this wallet holds
      const accts = await connection.getParsedTokenAccountsByOwner(signer.publicKey, { programId: TOKEN_2022_PROGRAM_ID }, "confirmed").catch(() => ({ value: [] as never[] }));
      for (const a of accts.value) {
        const info = (a as { account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } } }).account.data.parsed.info;
        const amount = new BN(info.tokenAmount.amount || "0");
        if (amount.isZero()) continue;
        try {
          const mint = new PublicKey(info.mint);
          const ata = getAssociatedTokenAddressSync(mint, signer.publicKey, true, TOKEN_2022_PROGRAM_ID);
          const state = await sdk.fetchSellState(mint, signer.publicKey, TOKEN_2022_PROGRAM_ID);
          const quoteAmount = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: state.bondingCurve.tokenTotalSupply, bondingCurve: state.bondingCurve, amount });
          const ixs = await PUMP_SDK.sellV2Instructions({ global, ...state, mint, user: signer.publicKey, amount, quoteAmount, slippage: 50, tokenProgram: TOKEN_2022_PROGRAM_ID, quoteTokenProgram: TOKEN_PROGRAM_ID });
          const closeIx = createCloseAccountInstruction(ata, signer.publicKey, signer.publicKey, [], TOKEN_2022_PROGRAM_ID);
          const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
          const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 230_000 }), ...ixs, closeIx] }).compileToV0Message());
          tx.sign([signer]);
          const sig = bs58.encode(tx.signatures[0]);
          await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
          await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
          row.soldBags += 1;
        } catch { /* skip a bag that won't sell (e.g. graduated) */ }
      }
      // sweep remaining SOL to Main (keep one tx fee)
      const bal = await connection.getBalance(signer.publicKey, "confirmed");
      const send = bal - 5000;
      if (send > 5000) {
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
        const tx = new VersionedTransaction(new TransactionMessage({ payerKey: signer.publicKey, recentBlockhash: blockhash, instructions: [SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: mainPk, lamports: send })] }).compileToV0Message());
        tx.sign([signer]);
        const sig = bs58.encode(tx.signatures[0]);
        await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
        await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
        row.sweptSol = send / LAMPORTS_PER_SOL;
        totalSwept += row.sweptSol;
      }
    } catch (e) { row.error = e instanceof Error ? e.message : "failed"; }
    rows.push(row);
  }
  const mainAfter = (await connection.getBalance(mainPk, "confirmed")) / LAMPORTS_PER_SOL;
  return { rows, totalSwept: Number(totalSwept.toFixed(6)), mainBefore: Number(mainBefore.toFixed(6)), mainAfter: Number(mainAfter.toFixed(6)), bagsSold: rows.reduce((n, r) => n + r.soldBags, 0) };
}
