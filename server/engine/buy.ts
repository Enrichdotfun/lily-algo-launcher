import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  getBuyTokenAmountFromSolAmount,
  OnlinePumpSdk,
  PUMP_SDK,
} from '@pump-fun/pump-sdk'
import {
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token'
import BN from 'bn.js'
import bs58 from 'bs58'
import type { WalletRecord } from './session'

const COMPUTE_UNITS = 230_000 // a pump buy/sell uses ~120-180k — tighter limit = cheaper priority + better inclusion than 420k

function keypair(record: WalletRecord): Keypair {
  return Keypair.fromSecretKey(bs58.decode(record.secretKey))
}

function txSignature(tx: VersionedTransaction): string {
  return bs58.encode(tx.signatures[0])
}

function quoteAmount(value: number): BN {
  if (!Number.isFinite(value) || value <= 0) return new BN(0)
  return new BN(Math.floor(value * LAMPORTS_PER_SOL))
}

function priorityIxs(priorityFeeSol: number) {
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS })]
  if (Number.isFinite(priorityFeeSol) && priorityFeeSol > 0) {
    const lamports = priorityFeeSol * LAMPORTS_PER_SOL
    const microLamports = Math.floor((lamports * 1_000_000) / COMPUTE_UNITS)
    ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }))
  }
  return ixs
}

export async function buyPumpSolToken({
  rpcUrl,
  mint,
  buyer,
  solAmount,
  slippage = 15,
  priorityFee = 0.00001,
  connection: connIn,
  global: globalIn,
  feeConfig: feeConfigIn,
  blockhash: bhIn,
  lastValidBlockHeight: lvbhIn,
  fast = false,
  onSent,
}: {
  rpcUrl: string
  mint: string
  buyer: WalletRecord
  solAmount: number
  slippage?: number
  priorityFee?: number
  // FAST PATH: caller passes a shared connection + cached global/feeConfig + a
  // shared blockhash so we skip ~4 redundant RPC round-trips per buy; `fast`
  // also skips preflight.
  connection?: Connection
  global?: Awaited<ReturnType<OnlinePumpSdk["fetchGlobal"]>>
  feeConfig?: Awaited<ReturnType<OnlinePumpSdk["fetchFeeConfig"]>>
  blockhash?: string
  lastValidBlockHeight?: number
  fast?: boolean
  // fires with the signature immediately after broadcast (before confirm) so the
  // caller can persist what was actually sent — crash-recoverable mid-batch.
  onSent?: (signature: string) => void
}) {
  const connection = connIn ?? new Connection(rpcUrl, 'confirmed')
  const onlineSdk = new OnlinePumpSdk(connection)
  const global = globalIn ?? await onlineSdk.fetchGlobal()
  const feeConfig = feeConfigIn ?? await onlineSdk.fetchFeeConfig()
  const mintKey = new PublicKey(mint)
  const signer = keypair(buyer)
  // bonding curve can lag the launch across RPC nodes / rate limits — retry
  let state: Awaited<ReturnType<OnlinePumpSdk["fetchBuyState"]>> | undefined
  for (let i = 0; i < 7; i += 1) {
    try { state = await onlineSdk.fetchBuyState(mintKey, signer.publicKey, TOKEN_2022_PROGRAM_ID); break; }
    catch (e) { if (i === 6) throw e; const base = fast ? 400 : 1000; await new Promise((r) => setTimeout(r, base * (i + 1) + Math.random() * 250)); } // backoff + jitter
  }
  if (!state) throw new Error("Bonding curve not found after retries");
  const quoteMint = state.bondingCurve.quoteMint.equals(PublicKey.default) ? NATIVE_MINT : state.bondingCurve.quoteMint
  if (!quoteMint.equals(NATIVE_MINT)) throw new Error('Outside test buy supports SOL pairs only')

  const quoteAmountValue = quoteAmount(solAmount)
  const tokenAmount = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig,
    mintSupply: global.tokenTotalSupply,
    bondingCurve: state.bondingCurve,
    amount: quoteAmountValue,
    quoteMint,
  })
  if (tokenAmount.eq(new BN(0))) throw new Error('Buy amount too small')

  const ixs = await PUMP_SDK.buyV2Instructions({
    global,
    ...state,
    mint: mintKey,
    user: signer.publicKey,
    amount: tokenAmount,
    quoteAmount: quoteAmountValue,
    slippage,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    quoteTokenProgram: TOKEN_PROGRAM_ID,
  })
  const { blockhash, lastValidBlockHeight } = bhIn && lvbhIn
    ? { blockhash: bhIn, lastValidBlockHeight: lvbhIn }
    : await connection.getLatestBlockhash('processed')
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: signer.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        ...priorityIxs(priorityFee),
        ...ixs,
      ],
    }).compileToV0Message(),
  )
  // pre-buy token balance (ATA may not exist yet → 0) for a true on-chain fill check
  const buyerAta = getAssociatedTokenAddressSync(mintKey, signer.publicKey, true, TOKEN_2022_PROGRAM_ID)
  const preTok = await connection.getTokenAccountBalance(buyerAta, 'processed').then((b) => BigInt(b.value.amount)).catch(() => 0n)

  tx.sign([signer])
  const signature = txSignature(tx)
  await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: fast, // fast path skips the preflight simulation round-trip
    maxRetries: 3,
  })
  onSent?.(signature) // persist-before-confirm: caller records the broadcast sig now
  try {
    const confirmed = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, 'processed')
    if (confirmed.value.err) throw new Error(`Buy failed: ${JSON.stringify(confirmed.value.err)}`)
  } catch (err) {
    // blockhash can expire on a tx that actually landed — reconfirm before failing
    const st = await connection.getSignatureStatus(signature, { searchTransactionHistory: true }).catch(() => null)
    const v = st?.value
    if (!(v && !v.err && (v.confirmationStatus === 'processed' || v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized'))) throw err
  }

  // PHANTOM-FILL GUARD (buy side): confirm tokens actually ARRIVED on-chain. A reverted
  // buy can transiently read as "confirmed" via signature status — never trust a fill we
  // can't see in the balance. `verified` is true only when we positively saw the delta.
  const postTok = await connection.getTokenAccountBalance(buyerAta, 'processed').then((b) => BigInt(b.value.amount)).catch(() => null)
  if (postTok !== null && postTok <= preTok) throw new Error('Buy did not increase token balance (reverted / phantom fill)')

  return {
    mint: mintKey.toBase58(),
    buyer: signer.publicKey.toBase58(),
    solAmount,
    tokenAmountRaw: tokenAmount.toString(),
    signature,
    verified: postTok !== null,
  }
}
