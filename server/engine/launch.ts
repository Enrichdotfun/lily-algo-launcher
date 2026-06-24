import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js'
import {
  type BondingCurve,
  type FeeConfig,
  type Global,
  getBuyTokenAmountFromSolAmount,
  newBondingCurve,
  OnlinePumpSdk,
  Platform,
  PUMP_SDK,
  socialFeePda,
  donationFeePda,
} from '@pump-fun/pump-sdk'
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token'
import BN from 'bn.js'
import bs58 from 'bs58'
import type { WalletRecord } from './session'
import { createDonationConfig, type CharityBeneficiary } from './donate'

export type CoinType = 'pump-sol' | 'pump-usdc' | 'cashback' | 'charity' | 'agent'
export type RewardMode = 'creator' | 'wallet' | 'github' | 'charity' | 'split'
export type RewardShareholder = {
  kind: 'wallet' | 'github'
  value: string
  shareBps: number
}

export type LaunchInput = {
  deployerWallet: WalletRecord
  devWallet: WalletRecord
  followBuyers: Array<{ wallet: WalletRecord; amount: number }>
  rpcUrl: string
  jitoUuid: string
  jitoTipSol: number
  jitoTipWallet?: WalletRecord
  jitoDevPrefundSol?: number
  pinataJwt: string
  donateApiKey: string
  coinType: CoinType
  rewardMode: RewardMode
  rewardWallet: string
  rewardGithubUserId: string
  rewardCharityConfigId: string
  rewardCharities: CharityBeneficiary[]
  rewardShareholders: RewardShareholder[]
  name: string
  symbol: string
  description: string
  imageFile: File | null
  website: string
  twitter: string
  telegram: string
  devBuySol: number
  slippage: number
  priorityFee: number
  fastMode: boolean
  jitoBundle?: boolean
  agentBuybackBps: number
  mintKeypair?: Keypair
}

export type LaunchResult = {
  signature: string
  rewardSignature?: string
  agentSignature?: string
  bundleId?: string
  buySignatures: string[]
  mint: string
  metadataUri: string
}

const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
const PUMP_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P')
const PUMP_FEES_PROGRAM_ID = new PublicKey('pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ')
const AGENT_PAYMENTS_PROGRAM_ID = new PublicKey('AgenTMiC2hvxGebTsgmsD4HHBa8WEcqGFf87iwRRxLo7')
const NORMAL_LAUNCH_CREATE_BUFFER_LAMPORTS = 15_000_000
const COMPUTE_UNITS = 420_000
const MAX_NAME_LENGTH = 32
const MAX_SYMBOL_LENGTH = 13
const MAX_URI_LENGTH = 200
const MAX_JITO_BUNDLE_TXS = 5
const JITO_CONFIRM_TIMEOUT_MS = 75_000
const JITO_URL = 'https://singapore.mainnet.block-engine.jito.wtf/api/v1'
const JITO_BUNDLE_URLS = [
  'https://mainnet.block-engine.jito.wtf/api/v1',
  'https://singapore.mainnet.block-engine.jito.wtf/api/v1',
  'https://tokyo.mainnet.block-engine.jito.wtf/api/v1',
  'https://ny.mainnet.block-engine.jito.wtf/api/v1',
  'https://london.mainnet.block-engine.jito.wtf/api/v1',
  'https://frankfurt.mainnet.block-engine.jito.wtf/api/v1',
]
const jitoTipAccountsByUuid = new Map<string, string[]>()

function coinParams(type: CoinType): {
  quoteMint: PublicKey
  quoteDecimals: number
  quoteForCreate?: PublicKey
  tag?: string
  cashback: boolean
  agent: boolean
} {
  if (type === 'pump-usdc') {
    return {
      quoteMint: USDC_MINT,
      quoteDecimals: 6,
      quoteForCreate: USDC_MINT,
      tag: 'USDC pair',
      cashback: false,
      agent: false,
    }
  }
  return {
    quoteMint: NATIVE_MINT,
    quoteDecimals: 9,
    tag: type === 'cashback' ? 'Cashback' : type === 'charity' ? 'Charity' : type === 'agent' ? 'Tokenized Agent' : undefined,
    cashback: type === 'cashback',
    agent: type === 'agent',
  }
}

function quoteAmount(value: number, decimals: number): BN {
  if (!Number.isFinite(value) || value <= 0) return new BN(0)
  return new BN(Math.floor(value * 10 ** decimals))
}

function requirePositiveText(value: string, label: string) {
  if (!value.trim()) throw new Error(`Add ${label}`)
}

function assertUrlLength(uri: string) {
  if (uri.length > MAX_URI_LENGTH) throw new Error('Metadata URI too long')
}

function assertValidLaunch(input: LaunchInput) {
  const name = input.name.trim()
  const symbol = input.symbol.trim()
  requirePositiveText(name, 'name')
  requirePositiveText(symbol, 'ticker')
  if (name.length > MAX_NAME_LENGTH) throw new Error('Name max 32 chars')
  if (symbol.length > MAX_SYMBOL_LENGTH) throw new Error('Ticker max 13 chars')
  if (!input.imageFile) throw new Error('Add image')
  if (!input.imageFile.type.startsWith('image/')) throw new Error('Image only')
  requirePositiveText(input.rpcUrl, 'RPC')

  if (input.rewardMode === 'wallet') {
    try {
      new PublicKey(input.rewardWallet.trim())
    } catch {
      throw new Error('Bad reward wallet')
    }
  }

  if (input.rewardMode === 'github') {
    const userId = input.rewardGithubUserId.trim()
    if (!/^\d{1,20}$/.test(userId)) throw new Error('GitHub ID must be numeric')
  }

  if (input.rewardMode === 'split') {
    const clean = input.rewardShareholders.filter((item) => item.value.trim() && item.shareBps > 0).slice(0, 10)
    if (clean.length === 0) throw new Error('Add split')
    const total = clean.reduce((sum, item) => sum + Math.round(item.shareBps), 0)
    if (total !== 10_000) throw new Error('Splits must total 100%')
    clean.forEach((item) => {
      if (item.kind === 'github' && !/^\d{1,20}$/.test(item.value.trim())) throw new Error('GitHub ID must be numeric')
      if (item.kind === 'wallet') {
        try {
          new PublicKey(item.value.trim())
        } catch {
          throw new Error('Bad split wallet')
        }
      }
    })
  }

  if (input.coinType === 'pump-usdc' && input.rewardMode !== 'creator') {
    throw new Error('USDC pair rewards are not supported')
  }

  if (
    input.rewardMode === 'charity'
    && !input.rewardCharityConfigId.trim()
    && !(input.donateApiKey.trim() && input.rewardCharities.filter((item) => item.charityId && item.weight > 0).length > 0)
  ) {
    throw new Error('Add charity config ID or donate API key')
  }

  if (input.coinType === 'agent') {
    if (!Number.isFinite(input.agentBuybackBps) || input.agentBuybackBps < 0 || input.agentBuybackBps > 10_000) {
      throw new Error('Agent bps 0-10000')
    }
    if (!Number.isFinite(input.devBuySol) || input.devBuySol <= 0) throw new Error('Agent needs dev buy')
    if (input.rewardMode !== 'creator') throw new Error('Agent creator must be deployer')
  }

  if (input.jitoUuid.trim() && !/^[0-9a-fA-F-]{32,40}$/.test(input.jitoUuid.trim())) {
    throw new Error('Bad Jito UUID')
  }
}

function assertGlobalSupports(global: Awaited<ReturnType<OnlinePumpSdk['fetchGlobal']>>, params: ReturnType<typeof coinParams>) {
  if (!global.createV2Enabled) throw new Error('Pump create v2 disabled')
  if (params.cashback && !global.isCashbackEnabled) throw new Error('Cashback disabled')
  const quoteForCreate = params.quoteForCreate
  if (quoteForCreate && !quoteForCreate.equals(NATIVE_MINT)) {
    const supported = global.whitelistedQuoteMints?.some((mint) => mint.equals(quoteForCreate))
    if (!supported) throw new Error('Quote mint not whitelisted')
  }
}

function priorityIxs(priorityFeeSol: number): TransactionInstruction[] {
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_UNITS })]
  if (Number.isFinite(priorityFeeSol) && priorityFeeSol > 0) {
    const lamports = priorityFeeSol * 1_000_000_000
    const microLamports = Math.floor((lamports * 1_000_000) / COMPUTE_UNITS)
    ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }))
  }
  return ixs
}

function quoteAmountForSlippage(amount: BN, slippage: number): BN {
  if (amount.eq(new BN(0))) return amount
  const bps = Math.max(0, Math.floor((Number.isFinite(slippage) ? slippage : 1) * 100))
  return amount.mul(new BN(10_000 + bps)).div(new BN(10_000))
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The bonding curve can lag the create's confirmation across RPC nodes (or a
// rate-limited read returns "not found"). Retry the state fetch before giving up.
async function fetchBuyStateRetry(sdk: OnlinePumpSdk, mint: PublicKey, user: PublicKey, tries = 7) {
  let lastErr: unknown
  for (let i = 0; i < tries; i += 1) {
    try { return await sdk.fetchBuyState(mint, user, TOKEN_2022_PROGRAM_ID) } catch (e) { lastErr = e; await sleep(1300) } // Token-2022: correct ATA lookup, no redundant create
  }
  throw lastErr
}

function bondingCurveMarketCap(mintSupply: BN, virtualQuoteReserves: BN, virtualTokenReserves: BN): BN {
  return virtualQuoteReserves.mul(mintSupply).div(virtualTokenReserves)
}

function feeBps(global: Global, feeConfig: FeeConfig | null, mintSupply: BN, bondingCurve: BondingCurve) {
  if (feeConfig?.feeTiers?.length) {
    const marketCap = bondingCurveMarketCap(mintSupply, bondingCurve.virtualQuoteReserves, bondingCurve.virtualTokenReserves)
    const [firstTier] = feeConfig.feeTiers
    const tier = [...feeConfig.feeTiers].reverse().find((item) => marketCap.gte(item.marketCapLamportsThreshold)) ?? firstTier
    return tier.fees
  }
  return {
    protocolFeeBps: global.feeBasisPoints,
    creatorFeeBps: global.creatorFeeBasisPoints,
  }
}

function netQuoteForBuy(global: Global, feeConfig: FeeConfig | null, mintSupply: BN, bondingCurve: BondingCurve, quoteAmount: BN): BN {
  if (quoteAmount.lte(new BN(1))) return new BN(0)
  const fees = feeBps(global, feeConfig, mintSupply, bondingCurve)
  const totalFeeBps = fees.protocolFeeBps.add(fees.creatorFeeBps)
  return quoteAmount.subn(1).muln(10_000).div(totalFeeBps.addn(10_000))
}

function applyBuyToLocalCurve(
  global: Global,
  feeConfig: FeeConfig | null,
  bondingCurve: BondingCurve,
  quoteAmountValue: BN,
  quoteMint: PublicKey,
): BN {
  const amount = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig,
    mintSupply: global.tokenTotalSupply,
    bondingCurve,
    amount: quoteAmountValue,
    quoteMint,
  })
  const netQuote = netQuoteForBuy(global, feeConfig, global.tokenTotalSupply, bondingCurve, quoteAmountValue)
  bondingCurve.virtualQuoteReserves = bondingCurve.virtualQuoteReserves.add(netQuote)
  bondingCurve.realQuoteReserves = bondingCurve.realQuoteReserves.add(netQuote)
  bondingCurve.virtualTokenReserves = bondingCurve.virtualTokenReserves.sub(amount)
  bondingCurve.realTokenReserves = bondingCurve.realTokenReserves.sub(amount)
  return amount
}

function randomFeeRecipient(global: Global): PublicKey {
  const recipients = [global.feeRecipient, ...global.feeRecipients].filter(Boolean)
  return recipients[Math.floor(Math.random() * recipients.length)] ?? global.feeRecipient
}

function randomBuybackFeeRecipient(global: Global): PublicKey {
  const recipients = global.buybackFeeRecipients?.filter(Boolean) || []
  return recipients[Math.floor(Math.random() * recipients.length)] ?? randomFeeRecipient(global)
}

function keypair(record: WalletRecord): Keypair {
  return Keypair.fromSecretKey(bs58.decode(record.secretKey))
}

function uniqueSigners(signers: Keypair[]): Keypair[] {
  const seen = new Set<string>()
  return signers.filter((signer) => {
    const key = signer.publicKey.toBase58()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function pda(seed: string, programId: PublicKey, extra: Buffer[] = []): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...extra], programId)[0]
}

function u16Le(value: number): Buffer {
  const buffer = Buffer.alloc(2)
  buffer.writeUInt16LE(value)
  return buffer
}

function agentInitializeIx(authority: PublicKey, mint: PublicKey, buybackBps: number): TransactionInstruction {
  return new TransactionInstruction({
    programId: AGENT_PAYMENTS_PROGRAM_ID,
    keys: [
      { pubkey: authority, isWritable: true, isSigner: true },
      { pubkey: pda('bonding-curve', PUMP_PROGRAM_ID, [mint.toBuffer()]), isWritable: false, isSigner: false },
      { pubkey: pda('global-config', AGENT_PAYMENTS_PROGRAM_ID), isWritable: true, isSigner: false },
      { pubkey: mint, isWritable: false, isSigner: false },
      { pubkey: pda('token-agent-payments', AGENT_PAYMENTS_PROGRAM_ID, [mint.toBuffer()]), isWritable: true, isSigner: false },
      { pubkey: SystemProgram.programId, isWritable: false, isSigner: false },
      { pubkey: pda('__event_authority', AGENT_PAYMENTS_PROGRAM_ID), isWritable: false, isSigner: false },
      { pubkey: AGENT_PAYMENTS_PROGRAM_ID, isWritable: false, isSigner: false },
      { pubkey: pda('sharing-config', PUMP_FEES_PROGRAM_ID, [mint.toBuffer()]), isWritable: false, isSigner: false },
    ],
    data: Buffer.concat([
      Buffer.from([180, 248, 163, 8, 49, 94, 126, 96]),
      authority.toBuffer(),
      u16Le(Math.round(buybackBps)),
    ]),
  })
}

async function sendIxs(
  connection: Connection,
  payer: Keypair,
  extraSigners: Keypair[],
  instructions: TransactionInstruction[],
  fastMode: boolean,
  jitoUuid: string,
  jitoTipSol: number,
): Promise<string> {
  const finalInstructions = jitoUuid.trim()
    ? [...instructions, await jitoTipIx(payer.publicKey, jitoUuid, jitoTipSol)]
    : instructions
  const { blockhash } = await connection.getLatestBlockhash('processed')
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: blockhash,
      instructions: finalInstructions,
    }).compileToV0Message(),
  )
  tx.sign([payer, ...extraSigners])
  if (jitoUuid.trim()) return await sendJitoTransaction(tx, jitoUuid)
  return await connection.sendTransaction(tx, {
    skipPreflight: fastMode,
    maxRetries: fastMode ? 0 : 3,
  })
}

async function jitoRpc<T>(method: string, params: unknown[], jitoUuid: string): Promise<T> {
  const response = await fetch(`${JITO_URL}/transactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-jito-auth': jitoUuid.trim(),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || json?.error) throw new Error(json?.error?.message || `Jito ${response.status}`)
  return json.result as T
}

async function jitoBundleRpc<T>(method: string, params: unknown[], jitoUuid: string, path = 'bundles'): Promise<T> {
  return await jitoBundleRpcAt<T>(JITO_URL, method, params, jitoUuid, path)
}

async function jitoBundleRpcAt<T>(baseUrl: string, method: string, params: unknown[], jitoUuid: string, path = 'bundles'): Promise<T> {
  const response = await fetch(`${baseUrl}/${path}?uuid=${encodeURIComponent(jitoUuid.trim())}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-jito-auth': jitoUuid.trim(),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || json?.error) throw new Error(json?.error?.message || `Jito ${response.status}`)
  return json.result as T
}

async function jitoTipIx(payer: PublicKey, jitoUuid: string, tipSol: number): Promise<TransactionInstruction> {
  const cacheKey = jitoUuid.trim()
  let accounts = jitoTipAccountsByUuid.get(cacheKey)
  if (!accounts?.length) {
    // getTipAccounts is canonically a JSON-RPC method on /api/v1/bundles; some proxies
    // also expose it at /api/v1/getTipAccounts. Try canonical first, then fall back, so
    // a tip-account fetch can't silently fail every bundled launch (audit MEDIUM).
    accounts = await jitoBundleRpc<string[]>('getTipAccounts', [], jitoUuid, 'bundles')
      .catch(() => jitoBundleRpc<string[]>('getTipAccounts', [], jitoUuid, 'getTipAccounts'))
    jitoTipAccountsByUuid.set(cacheKey, accounts)
  }
  const tipAccount = new PublicKey(accounts[Math.floor(Math.random() * accounts.length)])
  const lamports = Math.max(1000, Math.floor((Number.isFinite(tipSol) ? tipSol : 0.00001) * 1_000_000_000))
  return SystemProgram.transfer({ fromPubkey: payer, toPubkey: tipAccount, lamports })
}

async function sendJitoTransaction(tx: VersionedTransaction, jitoUuid: string): Promise<string> {
  const payload = Buffer.from(tx.serialize()).toString('base64')
  return await jitoRpc<string>('sendTransaction', [payload, { encoding: 'base64' }], jitoUuid)
}

function serializeBundleTx(tx: VersionedTransaction, index: number): Uint8Array {
  try {
    return tx.serialize()
  } catch (error) {
    throw new Error(`Bundle tx ${index + 1} serialize failed: ${error instanceof Error ? error.message : 'too large'}`)
  }
}

async function sendHeliusBundle(rpcUrl: string, payload: string[]): Promise<string> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'jito-region': 'sgp',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'sendBundle',
      params: [payload, { encoding: 'base64' }],
    }),
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || json?.error) {
    throw new Error(json?.error?.message || `Helius bundle ${response.status}`)
  }
  return json.result as string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function firstSuccessful<T>(label: string, attempts: Array<Promise<T>>): Promise<T> {
  return new Promise((resolve, reject) => {
    const errors: string[] = []
    let pending = attempts.length
    attempts.forEach((attempt, index) => {
      attempt.then(resolve).catch((error) => {
        errors[index] = errorText(error)
        pending -= 1
        if (pending === 0) reject(new Error(`${label} failed: ${errors.filter(Boolean).join(' | ')}`))
      })
    })
  })
}

async function sendDirectJitoBundle(payload: string[], jitoUuid: string): Promise<string> {
  return await firstSuccessful('Jito bundle', JITO_BUNDLE_URLS.map(async (url) => {
    try {
      return await jitoBundleRpcAt<string>('' + url, 'sendBundle', [payload, { encoding: 'base64' }], jitoUuid, 'bundles')
    } catch (error) {
      throw new Error(`${url}: ${errorText(error)}`)
    }
  }))
}

async function sendJitoBundle(txs: VersionedTransaction[], jitoUuid: string, rpcUrl: string): Promise<string> {
  const payload = txs.map((tx, index) => {
    const serialized = serializeBundleTx(tx, index)
    if (serialized.length > 1232) {
      throw new Error(`Bundle tx ${index + 1} too large: ${serialized.length} bytes`)
    }
    return Buffer.from(serialized).toString('base64')
  })
  const directJito = sendDirectJitoBundle(payload, jitoUuid)
  if (!rpcUrl.includes('helius-rpc.com')) return await directJito
  return await firstSuccessful('Bundle send', [
    directJito,
    sendHeliusBundle(rpcUrl, payload).catch((error) => {
      throw new Error(`Helius: ${errorText(error)}`)
    }),
  ])
}

type JitoBundleStatus = {
  bundle_id?: string
  bundleId?: string
  status?: string
  confirmation_status?: string
  err?: unknown
  landed_slot?: number | null
  transactions?: string[]
}

function firstStatus(value: unknown): JitoBundleStatus | null {
  if (!value || typeof value !== 'object') return null
  const maybeValue = (value as { value?: unknown }).value
  const list = Array.isArray(maybeValue) ? maybeValue : Array.isArray(value) ? value : []
  const first = list[0]
  return first && typeof first === 'object' ? first as JitoBundleStatus : null
}

async function pollJitoBundle(bundleId: string, jitoUuid: string, shouldStop: () => boolean = () => false): Promise<JitoBundleStatus> {
  const started = Date.now()
  const errors: string[] = []
  let lastStatus = ''

  while (!shouldStop() && Date.now() - started < JITO_CONFIRM_TIMEOUT_MS) {
    for (const url of JITO_BUNDLE_URLS) {
      if (shouldStop()) break
      try {
        const historical = await jitoBundleRpcAt<unknown>(url, 'getBundleStatuses', [[bundleId]], jitoUuid, 'bundles')
        const status = firstStatus(historical)
        if (status?.err) throw new Error(`bundle transaction failed: ${JSON.stringify(status.err)}`)
        if (status?.confirmation_status || status?.transactions?.length || status?.landed_slot) return status
      } catch (error) {
        const message = error instanceof Error ? error.message : 'status failed'
        if (!/rate limited|not found|not available|429/i.test(message)) errors.push(`${url}: ${message}`)
      }

      try {
        const inflight = await jitoBundleRpcAt<unknown>(url, 'getInflightBundleStatuses', [[bundleId]], jitoUuid, 'bundles')
        const status = firstStatus(inflight)
        if (!status?.status) continue
        lastStatus = status.status
        if (/landed/i.test(status.status)) return status
        if (/failed/i.test(status.status)) throw new Error(`bundle failed: ${JSON.stringify(status)}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'inflight failed'
        if (!/rate limited|429/i.test(message)) errors.push(`${url}: ${message}`)
      }
    }
    if (!shouldStop()) await sleep(2_000)
  }

  if (shouldStop()) throw new Error('Jito status stopped after RPC confirmation')
  const detail = lastStatus ? `last status ${lastStatus}` : errors.slice(-3).join(' | ')
  throw new Error(`Jito bundle did not land in ${Math.round(JITO_CONFIRM_TIMEOUT_MS / 1000)}s${detail ? ` (${detail})` : ''}`)
}

async function verifyBundleOnChain(
  connection: Connection,
  mint: PublicKey,
  signatures: string[],
) {
  const started = Date.now()
  while (Date.now() - started < 45_000) {
    // 'processed' detects the landing ~1-2 slots sooner than 'confirmed' → the create
    // step returns fast once the bundle lands (was the slow part).
    const [mintInfo, statuses] = await Promise.all([
      connection.getAccountInfo(mint, 'processed'),
      connection.getSignatureStatuses(signatures, { searchTransactionHistory: true }),
    ])
    const failed = statuses.value.find((status) => status?.err)
    if (failed?.err) throw new Error(`Bundle transaction failed on-chain: ${JSON.stringify(failed.err)}`)
    const confirmed = statuses.value.filter((status) => status?.confirmationStatus === 'processed' || status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized')
    if (mintInfo && confirmed.length === signatures.length) return
    await sleep(500)
  }
  throw new Error('Bundle landed signal was seen, but mint/signatures were not confirmed by RPC yet')
}

async function simulateJitoBundle(rpcUrl: string, txs: VersionedTransaction[]) {
  const encodedTransactions = txs.map((tx, index) => Buffer.from(serializeBundleTx(tx, index)).toString('base64'))
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateBundle',
      params: [
        { encodedTransactions },
        {
          preExecutionAccountsConfigs: encodedTransactions.map(() => null),
          postExecutionAccountsConfigs: encodedTransactions.map(() => null),
          skipSigVerify: true,
          transactionEncoding: 'base64',
          replaceRecentBlockhash: false,
          simulationBank: { commitment: { commitment: 'processed' } },
        },
      ],
    }),
  })
  const json = await response.json().catch(() => null)
  if (!response.ok || json?.error) {
    throw new Error(`Bundle simulation RPC failed: ${JSON.stringify(json?.error || { status: response.status })}`)
  }
  const value = json?.result?.value
  if (!value) throw new Error(`Bundle simulation missing value: ${JSON.stringify(json).slice(0, 900)}`)
  if (!value || value.summary === 'succeeded') return
  const failedIndex = value.transactionResults?.findIndex((item: { err?: unknown }) => item?.err) ?? -1
  const failed = failedIndex >= 0 ? value.transactionResults[failedIndex] : null
  throw new Error(`Bundle simulation failed tx ${failedIndex + 1}: ${JSON.stringify(failed || value.summary).slice(0, 1200)}`)
}

async function sendRawFast(connection: Connection, tx: VersionedTransaction): Promise<string> {
  return await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
    maxRetries: 0,
  })
}

async function waitForSignatureOk(
  connection: Connection,
  signature: string,
  label: string,
  timeoutMs = 60_000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const status = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
    const value = status.value[0]
    if (value?.err) {
      throw new Error(`${label} failed on-chain: ${JSON.stringify(value.err)} (${signature})`)
    }
    if (value?.confirmationStatus === 'confirmed' || value?.confirmationStatus === 'finalized') return
    await sleep(700)
  }
  throw new Error(`${label} did not confirm within ${Math.round(timeoutMs / 1000)}s (${signature})`)
}

async function waitForSignaturesOk(
  connection: Connection,
  entries: Array<{ signature?: string; label: string }>,
): Promise<void> {
  for (const entry of entries) {
    if (entry.signature) await waitForSignatureOk(connection, entry.signature, entry.label)
  }
}

async function waitForMintVisible(
  connection: Connection,
  mint: PublicKey,
  createSignature: string,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const [status, mintInfo] = await Promise.all([
      connection.getSignatureStatuses([createSignature], { searchTransactionHistory: true }),
      connection.getAccountInfo(mint, 'processed'),
    ])
    const value = status.value[0]
    if (value?.err) {
      throw new Error(`create launch failed on-chain: ${JSON.stringify(value.err)} (${createSignature})`)
    }
    if (mintInfo) return
    await sleep(250)
  }
  throw new Error(`Mint was not visible within ${Math.round(timeoutMs / 1000)}s (${mint.toBase58()})`)
}

function txSignature(tx: VersionedTransaction): string {
  return bs58.encode(tx.signatures[0])
}

function buildTx(
  payer: PublicKey,
  blockhash: string,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  label = 'tx',
): VersionedTransaction {
  const tx = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message(),
  )
  try {
    tx.sign(signers)
    tx.serialize()
  } catch (error) {
    throw new Error(`${label} too large: ${error instanceof Error ? error.message : 'encoding failed'}`)
  }
  return tx
}

async function rewardIxs(input: LaunchInput, connection: Connection, creator: PublicKey, mint: PublicKey, quoteMint: PublicKey) {
  if (input.rewardMode !== 'wallet' && input.rewardMode !== 'github' && input.rewardMode !== 'charity' && input.rewardMode !== 'split') return []

  const currentShareholders = [creator]
  const ixs: TransactionInstruction[] = [
    await PUMP_SDK.createFeeSharingConfig({
      creator,
      mint,
      pool: null,
    }),
  ]

  const newShareholders: Array<{ address: PublicKey; shareBps: number }> = []
  if (input.rewardMode === 'wallet') {
    newShareholders.push({ address: new PublicKey(input.rewardWallet.trim()), shareBps: 10_000 })
  } else if (input.rewardMode === 'github') {
    const userId = input.rewardGithubUserId.trim()
    const rewardAddress = socialFeePda(userId, Platform.GitHub)
    const existingSocialPda = await connection.getAccountInfo(rewardAddress, 'processed')
    if (!existingSocialPda) {
      ixs.unshift(
        await PUMP_SDK.createSocialFeePda({
          payer: creator,
          userId,
          platform: Platform.GitHub,
        }),
      )
    }
    newShareholders.push({ address: rewardAddress, shareBps: 10_000 })
  } else {
    if (input.rewardMode === 'split') {
      for (const shareholder of input.rewardShareholders.filter((item) => item.value.trim() && item.shareBps > 0).slice(0, 10)) {
        if (shareholder.kind === 'wallet') {
          newShareholders.push({ address: new PublicKey(shareholder.value.trim()), shareBps: Math.round(shareholder.shareBps) })
        } else {
          const userId = shareholder.value.trim()
          const address = socialFeePda(userId, Platform.GitHub)
          const existingSocialPda = await connection.getAccountInfo(address, 'processed')
          if (!existingSocialPda) {
            ixs.unshift(
              await PUMP_SDK.createSocialFeePda({
                payer: creator,
                userId,
                platform: Platform.GitHub,
              }),
            )
          }
          newShareholders.push({ address, shareBps: Math.round(shareholder.shareBps) })
        }
      }
    } else {
    const configIdValue = input.rewardCharityConfigId.trim() || await createDonationConfig(input.donateApiKey, input.rewardCharities)
    const configId = new PublicKey(configIdValue)
    ixs.unshift(
      await PUMP_SDK.createDonationFeePda({
        coinCreator: creator,
        mint,
        configId,
      }),
    )
    newShareholders.push({ address: donationFeePda(mint, configId), shareBps: 10_000 })
    }
  }

  ixs.push(
    await PUMP_SDK.updateFeeSharesV2({
      authority: creator,
      mint,
      currentShareholders,
      newShareholders,
      quoteMint,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    }),
  )
  return ixs
}

async function pumpPresignedUploadUrl(): Promise<string> {
  const response = await fetch('https://pump.fun/api/ipfs-presign', {
    headers: {
      Accept: 'application/json',
      Referer: 'https://pump.fun/create',
    },
  })
  if (!response.ok) throw new Error(`Pump upload ${response.status}`)
  const json = await response.json()
  const url = json?.data
  if (typeof url !== 'string' || !url.startsWith('https://uploads.pinata.cloud/')) {
    throw new Error('Pump upload URL missing')
  }
  return url
}

async function pinFile(pinataJwt: string, file: File): Promise<string> {
  const form = new FormData()
  form.append('network', 'public')
  form.append('file', file)

  const uploadUrl = pinataJwt.trim() ? 'https://uploads.pinata.cloud/v3/files' : await pumpPresignedUploadUrl()
  const headers = pinataJwt.trim() ? { Authorization: `Bearer ${pinataJwt.trim()}` } : undefined
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers,
    body: form,
  })
  if (!response.ok) throw new Error(`${pinataJwt.trim() ? 'Pinata' : 'Pump upload'} ${response.status}`)
  const json = await response.json()
  const cid = json?.data?.cid
  if (!cid) throw new Error('Upload missing CID')
  return `https://ipfs.io/ipfs/${cid}`
}

async function pinJson(pinataJwt: string, fileName: string, value: unknown): Promise<string> {
  return await pinFile(pinataJwt, new File([JSON.stringify(value)], fileName, { type: 'application/json' }))
}

async function metadataUri(input: LaunchInput): Promise<string> {
  const params = coinParams(input.coinType)
  if (!input.imageFile) throw new Error('Add image')
  const imageUri = await pinFile(input.pinataJwt, input.imageFile)
  const description = [input.description.trim(), params.tag ? `[${params.tag}]` : '']
    .filter(Boolean)
    .join(' ')
  const uri = await pinJson(input.pinataJwt, `${input.symbol || 'token'}-metadata.json`, {
    name: input.name.trim(),
    symbol: input.symbol.trim(),
    description,
    image: imageUri,
    website: input.website.trim(),
    twitter: input.twitter.trim(),
    telegram: input.telegram.trim(),
    showName: true,
  })
  assertUrlLength(uri)
  return uri
}

async function sendFastNormalSolBuys({
  connection,
  input,
  devBuyer,
  mint,
  creator,
  params,
  global,
  buyQuoteAmount,
  maxQuoteBeforeSdkSlippage,
  feeConfig,
}: {
  connection: Connection
  input: LaunchInput
  devBuyer: Keypair
  mint: Keypair
  creator: PublicKey
  params: ReturnType<typeof coinParams>
  global: Global
  buyQuoteAmount: BN
  maxQuoteBeforeSdkSlippage: BN
  feeConfig: FeeConfig | null
}): Promise<string[]> {
  if (!params.quoteMint.equals(NATIVE_MINT)) throw new Error('Fast normal buys support SOL pairs only')
  const entries: Array<{
    label: string
    signer: Keypair
    quoteAmountValue: BN
    maxQuoteAmount: BN
  }> = []

  if (buyQuoteAmount.gt(new BN(0))) {
    entries.push({
      label: 'dev buy',
      signer: devBuyer,
      quoteAmountValue: buyQuoteAmount,
      maxQuoteAmount: maxQuoteBeforeSdkSlippage,
    })
  }

  input.followBuyers
    .filter((item) => Number.isFinite(item.amount) && item.amount > 0)
    .forEach((buyerInput, index) => {
      const quoteAmountValue = quoteAmount(buyerInput.amount, params.quoteDecimals)
      if (quoteAmountValue.eq(new BN(0))) return
      entries.push({
        label: `buyer ${index + 1}`,
        signer: keypair(buyerInput.wallet),
        quoteAmountValue,
        maxQuoteAmount: quoteAmountForSlippage(quoteAmountValue, input.slippage),
      })
    })

  if (entries.length === 0) return []

  const localCurve = newBondingCurve(global, params.quoteMint)
  localCurve.creator = creator
  localCurve.isCashbackCoin = params.cashback
  localCurve.quoteMint = params.quoteMint
  const applyBuy = (quoteAmountValue: BN) =>
    applyBuyToLocalCurve(global, feeConfig, localCurve, quoteAmountValue, params.quoteMint)

  const buildBuyIxs = async (buyer: Keypair, amountValue: BN, maxQuoteAmount: BN): Promise<TransactionInstruction[]> => {
    const associatedUser = getAssociatedTokenAddressSync(
      mint.publicKey,
      buyer.publicKey,
      true,
      TOKEN_2022_PROGRAM_ID,
    )
    return [
      createAssociatedTokenAccountIdempotentInstruction(
        buyer.publicKey,
        associatedUser,
        buyer.publicKey,
        mint.publicKey,
        TOKEN_2022_PROGRAM_ID,
      ),
      await PUMP_SDK.getBuyInstructionRaw({
        user: buyer.publicKey,
        mint: mint.publicKey,
        creator,
        amount: amountValue,
        solAmount: maxQuoteAmount,
        feeRecipient: randomFeeRecipient(global),
        buybackFeeRecipient: randomBuybackFeeRecipient(global),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
    ]
  }

  const { blockhash } = await connection.getLatestBlockhash('processed')
  const txs: VersionedTransaction[] = []
  for (const entry of entries) {
    const tokenAmount = applyBuy(entry.quoteAmountValue)
    if (tokenAmount.eq(new BN(0))) continue
    txs.push(buildTx(
      entry.signer.publicKey,
      blockhash,
      [
        ...priorityIxs(input.priorityFee),
        ...await buildBuyIxs(entry.signer, tokenAmount, entry.maxQuoteAmount),
      ],
      [entry.signer],
      `fast normal ${entry.label}`,
    ))
  }

  const signatures = txs.map(txSignature)
  await Promise.all(txs.map((tx) => sendRawFast(connection, tx)))
  return signatures
}

async function sendBundledLaunch({
  connection,
  input,
  signer,
  devBuyer,
  mint,
  creator,
  params,
  global,
  buyQuoteAmount,
  maxQuoteBeforeSdkSlippage,
  devTokenAmount,
  feeConfig,
  uri,
}: {
  connection: Connection
  input: LaunchInput
  signer: Keypair
  devBuyer: Keypair
  mint: Keypair
  creator: PublicKey
  params: ReturnType<typeof coinParams>
  global: Global
  buyQuoteAmount: BN
  maxQuoteBeforeSdkSlippage: BN
  devTokenAmount: BN
  feeConfig: FeeConfig | null
  uri: string
}): Promise<{ signature: string; bundleId: string; buySignatures: string[] }> {
  // Buyers fit the 5-tx Jito ceiling: 5 − (create + dev buy) tx, batched 2 buyers/tx.
  const reservedTx = 1 + (input.devBuySol > 0 ? 1 : 0)
  const maxBuyers = (MAX_JITO_BUNDLE_TXS - reservedTx) * 2 // 6 with a dev buy, 8 without
  const allBuyers = input.followBuyers.filter((item) => Number.isFinite(item.amount) && item.amount > 0)
  const buyers = allBuyers.slice(0, maxBuyers)

  if (!input.jitoUuid.trim()) throw new Error('Add Jito UUID for bundle')
  if (!params.quoteMint.equals(NATIVE_MINT)) throw new Error('Bundle v1 supports SOL pairs only')
  if (params.agent) throw new Error('Bundle v1 does not support agent launches')
  if (buyers.length === 0) throw new Error('Add bundler wallets')
  if (allBuyers.length > maxBuyers) {
    throw new Error(`Jito bundle max ${maxBuyers} buyer wallets (5-tx limit${input.devBuySol > 0 ? " with a dev buy" : ""})`)
  }
  // The DEV/creator wallet ALWAYS pays the Jito tip — no standalone tip wallet, no
  // prefund dance. The tip rides the dev-buy tx when there's a dev buy, else the create
  // tx (the dev signs both), so a 0-SOL dev buy bundles fine.
  const hasDevBuy = buyQuoteAmount.gt(new BN(0))
  // Fixed, generous default tip so the bundle lands on the FIRST attempt (0.1◎ is what
  // reliably worked) — no congestion guessing, no slow non-landing retries. Held flat
  // across retries (it already wins inclusion; retries just refresh the blockhash).
  const baseTipSol = Math.max(Number.isFinite(input.jitoTipSol) ? input.jitoTipSol : 0, 0.1)
  const maxTipLamports = Math.ceil(baseTipSol * LAMPORTS_PER_SOL)
  const devBalance = await connection.getBalance(devBuyer.publicKey, 'processed')
  const devFundingBufferSol = Number(input.jitoDevPrefundSol) > 0 ? Number(input.jitoDevPrefundSol) : 0.03
  const minimumDevBalance = Math.ceil((input.devBuySol + devFundingBufferSol) * LAMPORTS_PER_SOL) + maxTipLamports
  if (devBalance < minimumDevBalance) {
    throw new Error(`Dev wallet needs at least ${(minimumDevBalance / LAMPORTS_PER_SOL).toFixed(3)} SOL for this bundle (create + dev buy + Jito tip). Current: ${(devBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL`)
  }

  // --- invariants (blockhash/tip-independent), built once and reused across retries ---
  const createIx = await PUMP_SDK.createV2Instruction({
    mint: mint.publicKey,
    name: input.name.trim(),
    symbol: input.symbol.trim(),
    uri,
    creator,
    user: devBuyer.publicKey,
    mayhemMode: false,
    cashback: params.cashback,
    quoteMint: params.quoteForCreate,
  })
  const buildBuyIxs = async (buyer: Keypair, amountValue: BN, maxQuoteAmount: BN): Promise<TransactionInstruction[]> => {
    const associatedUser = getAssociatedTokenAddressSync(mint.publicKey, buyer.publicKey, true, TOKEN_2022_PROGRAM_ID)
    return [
      createAssociatedTokenAccountIdempotentInstruction(buyer.publicKey, associatedUser, buyer.publicKey, mint.publicKey, TOKEN_2022_PROGRAM_ID),
      await PUMP_SDK.getBuyInstructionRaw({
        user: buyer.publicKey,
        mint: mint.publicKey,
        creator,
        amount: amountValue,
        solAmount: maxQuoteAmount,
        feeRecipient: randomFeeRecipient(global),
        buybackFeeRecipient: randomBuybackFeeRecipient(global),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
    ]
  }
  const buyEntries = buyers.map((buyerInput) => {
    const quoteAmountValue = quoteAmount(buyerInput.amount, params.quoteDecimals)
    return { signer: keypair(buyerInput.wallet), quoteAmountValue, maxQuoteAmount: quoteAmountForSlippage(quoteAmountValue, input.slippage) }
  }).filter((entry) => entry.quoteAmountValue.gt(new BN(0)))
  const buyBatches: Array<typeof buyEntries> = []
  for (let i = 0; i < buyEntries.length; i += 2) buyBatches.push(buyEntries.slice(i, i + 2))

  // Build the WHOLE bundle for a given blockhash + tip. A FRESH local curve each call so
  // re-built buys quote identically on every retry attempt.
  const buildBundle = async (blockhash: string, tipSol: number): Promise<{ txs: VersionedTransaction[]; createTx: VersionedTransaction; devBuyTx: VersionedTransaction | null }> => {
    const localCurve = newBondingCurve(global, params.quoteMint)
    localCurve.creator = creator
    localCurve.isCashbackCoin = params.cashback
    localCurve.quoteMint = params.quoteMint
    const applyBuy = (q: BN) => applyBuyToLocalCurve(global, feeConfig, localCurve, q, params.quoteMint)
    const txs: VersionedTransaction[] = []
    // No dev buy → tip rides the create tx (dev signs it). Else it rides the dev buy.
    const createIxs = hasDevBuy ? [createIx] : [createIx, await jitoTipIx(signer.publicKey, input.jitoUuid, tipSol)]
    const createTx = buildTx(signer.publicKey, blockhash, createIxs, uniqueSigners([signer, mint, devBuyer]), 'bundle create tx')
    let devBuyTx: VersionedTransaction | null = null
    if (hasDevBuy) {
      const computedDevTokenAmount = applyBuy(buyQuoteAmount)
      if (computedDevTokenAmount.eq(new BN(0)) || devTokenAmount.eq(new BN(0))) throw new Error('Bundle dev buy amount too small')
      const devBuyIxs = await buildBuyIxs(devBuyer, computedDevTokenAmount, maxQuoteBeforeSdkSlippage)
      devBuyIxs.push(await jitoTipIx(devBuyer.publicKey, input.jitoUuid, tipSol))
      devBuyTx = buildTx(devBuyer.publicKey, blockhash, devBuyIxs, [devBuyer], 'bundle dev buy tx')
    }
    txs.push(createTx)
    if (devBuyTx) txs.push(devBuyTx)
    for (const batch of buyBatches) {
      const instructions: TransactionInstruction[] = []
      const signers: Keypair[] = []
      for (const entry of batch) {
        const tokenAmount = applyBuy(entry.quoteAmountValue)
        if (tokenAmount.eq(new BN(0))) continue
        signers.push(entry.signer)
        instructions.push(...await buildBuyIxs(entry.signer, tokenAmount, entry.maxQuoteAmount))
      }
      if (instructions.length > 0 && signers[0]) txs.push(buildTx(signers[0].publicKey, blockhash, instructions, uniqueSigners(signers), `bundle buyer tx ${txs.length + 1}`))
    }
    if (txs.length > MAX_JITO_BUNDLE_TXS) throw new Error('Jito bundle max 5 txs')
    if (!input.fastMode) {
      const sim = await connection.simulateTransaction(createTx, { sigVerify: false, commitment: 'processed' })
      if (sim.value.err) throw new Error(`Bundle TX1 simulation failed: ${JSON.stringify(sim.value.err)} ${sim.value.logs?.slice(-8).join(' | ') || ''}`)
      await simulateJitoBundle(input.rpcUrl, txs)
    }
    return { txs, createTx, devBuyTx }
  }

  // A bundle is NOT guaranteed to land — it can lose the slot race and the blockhash goes
  // stale (Jito reports "Invalid"). Retry up to 3× with a FRESH blockhash + an escalating
  // tip so a transient drop self-heals instead of failing the launch. The tip is only paid
  // on the attempt that actually lands, so retries don't stack cost.
  const ATTEMPTS = 3
  let lastError: Error | null = null
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const tipSol = baseTipSol // flat 0.1◎ — lands first try; retries only refresh the blockhash
    const { blockhash } = await connection.getLatestBlockhash('processed')
    const { txs, createTx, devBuyTx } = await buildBundle(blockhash, tipSol)
    const bundleId = await sendJitoBundle(txs, input.jitoUuid, input.rpcUrl)
    const signatures = txs.map(txSignature)
    let stopJitoPoll = false
    const jitoStatusPromise = pollJitoBundle(bundleId, input.jitoUuid, () => stopJitoPoll).catch((error) => error)
    try {
      await verifyBundleOnChain(connection, mint.publicKey, signatures)
      stopJitoPoll = true
      const buyerTxs = txs.filter((t) => t !== createTx && t !== devBuyTx)
      const buySignatures = [...(devBuyTx ? [txSignature(devBuyTx)] : []), ...buyerTxs.map(txSignature)]
      return { signature: txSignature(createTx), bundleId, buySignatures }
    } catch (error) {
      stopJitoPoll = true
      const jitoStatusError = await jitoStatusPromise
      const jitoMessage = jitoStatusError instanceof Error ? ` Jito status: ${jitoStatusError.message}.` : ''
      lastError = new Error(`Jito bundle ${bundleId} did not land (attempt ${attempt + 1}/${ATTEMPTS}, tip ${tipSol.toFixed(4)}◎).${jitoMessage} RPC verify: ${error instanceof Error ? error.message : 'unknown error'}`)
    }
  }
  throw lastError ?? new Error('Jito bundle did not land after retries')
}

export async function launchToken(input: LaunchInput): Promise<LaunchResult> {
  assertValidLaunch(input)
  const signer = keypair(input.deployerWallet)
  const devBuyer = keypair(input.devWallet)
  const mint = input.mintKeypair ?? Keypair.generate()
  const params = coinParams(input.coinType)
  const connection = new Connection(input.rpcUrl, 'confirmed')
  const onlineSdk = new OnlinePumpSdk(connection)
  const global = await onlineSdk.fetchGlobal()
  assertGlobalSupports(global, params)
  const feeConfig = await onlineSdk.fetchFeeConfig()
  const creator = signer.publicKey
  const buyQuoteAmount = quoteAmount(input.devBuySol, params.quoteDecimals)
  const maxQuoteBeforeSdkSlippage = quoteAmountForSlippage(buyQuoteAmount, input.slippage)
  if (!input.jitoBundle && params.quoteMint.equals(NATIVE_MINT)) {
    const devBalance = await connection.getBalance(devBuyer.publicKey, 'processed')
    const minimumDevBalance =
      NORMAL_LAUNCH_CREATE_BUFFER_LAMPORTS +
      Math.max(0, Math.ceil(input.devBuySol * LAMPORTS_PER_SOL)) +
      Math.max(0, Math.ceil(input.priorityFee * LAMPORTS_PER_SOL))
    if (devBalance < minimumDevBalance) {
      throw new Error(`Dev wallet needs at least ${(minimumDevBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL for create/dev buy/fees. Current: ${(devBalance / LAMPORTS_PER_SOL).toFixed(6)} SOL`)
    }
  }
  const uri = await metadataUri(input)
  const amount = getBuyTokenAmountFromSolAmount({
    global,
    feeConfig,
    mintSupply: null,
    bondingCurve: null,
    amount: buyQuoteAmount,
    quoteMint: params.quoteMint,
  })
  const fastNormalSolBuys = !input.jitoBundle
    && input.fastMode
    && !params.agent
    && params.quoteMint.equals(NATIVE_MINT)
    && input.rewardMode === 'creator'
    && (buyQuoteAmount.gt(new BN(0)) || input.followBuyers.some((item) => Number.isFinite(item.amount) && item.amount > 0))
  const splitStandardDevBuy = !fastNormalSolBuys && !input.jitoBundle && !params.agent && buyQuoteAmount.gt(new BN(0))

  if (params.agent && !params.quoteMint.equals(NATIVE_MINT)) {
    throw new Error('Agent uses SOL pair')
  }

  const createIxs =
    params.agent || splitStandardDevBuy || fastNormalSolBuys
      ? [
          await PUMP_SDK.createV2Instruction({
            mint: mint.publicKey,
            name: input.name.trim(),
            symbol: input.symbol.trim(),
            uri,
            creator,
            user: devBuyer.publicKey,
            mayhemMode: false,
            cashback: false,
          }),
        ]
      : buyQuoteAmount.gt(new BN(0))
      ? params.agent
        ? await PUMP_SDK.createV2AndBuyInstructions({
            global,
            mint: mint.publicKey,
            name: input.name.trim(),
            symbol: input.symbol.trim(),
            uri,
            creator,
            user: devBuyer.publicKey,
            amount,
            solAmount: maxQuoteBeforeSdkSlippage,
            mayhemMode: false,
            cashback: params.cashback,
            isTokenizedAgent: false,
            buyBackBps: 0,
          })
        : await PUMP_SDK.createV2AndBuyV2Instructions({
            global,
            mint: mint.publicKey,
            name: input.name.trim(),
            symbol: input.symbol.trim(),
            uri,
            creator,
            user: devBuyer.publicKey,
            amount,
            quoteAmount: maxQuoteBeforeSdkSlippage,
            mayhemMode: false,
            cashback: params.cashback,
            quoteMint: params.quoteForCreate,
            quoteTokenProgram: TOKEN_PROGRAM_ID,
          })
      : [
          await PUMP_SDK.createV2Instruction({
            mint: mint.publicKey,
            name: input.name.trim(),
            symbol: input.symbol.trim(),
            uri,
            creator,
            user: devBuyer.publicKey,
            mayhemMode: false,
            cashback: params.cashback,
            quoteMint: params.quoteForCreate,
          }),
        ]

  const buySignatures: string[] = []
  let bundleId: string | undefined
  let followBuyersBundled = false
  let followBuyersSentFast = false
  let signature: string
  let standardDevBuySignature: string | undefined

  if (input.jitoBundle && input.followBuyers.some((item) => Number.isFinite(item.amount) && item.amount > 0)) {
    const bundled = await sendBundledLaunch({
      connection,
      input,
      signer,
      devBuyer,
      mint,
      creator,
      params,
      global,
      buyQuoteAmount,
      maxQuoteBeforeSdkSlippage,
      devTokenAmount: amount,
      feeConfig,
      uri,
    })
    signature = bundled.signature
    bundleId = bundled.bundleId
    buySignatures.push(...bundled.buySignatures)
    followBuyersBundled = true
  } else {
    signature = await sendIxs(connection, signer, uniqueSigners([mint, devBuyer]), [
      ...priorityIxs(input.priorityFee),
      ...createIxs,
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
  }

  if (fastNormalSolBuys) {
    await waitForMintVisible(connection, mint.publicKey, signature)
    buySignatures.push(...await sendFastNormalSolBuys({
      connection,
      input,
      devBuyer,
      mint,
      creator,
      params,
      global,
      buyQuoteAmount,
      maxQuoteBeforeSdkSlippage,
      feeConfig,
    }))
    followBuyersSentFast = true
  }

  if (splitStandardDevBuy) {
    await connection.confirmTransaction(signature, "confirmed")
    await sleep(800)
    const state = await fetchBuyStateRetry(onlineSdk, mint.publicKey, devBuyer.publicKey)
    const devTokenAmount = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: global.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: buyQuoteAmount,
      quoteMint: params.quoteMint,
    })
    const devBuyIxs = await PUMP_SDK.buyV2Instructions({
      global,
      ...state,
      mint: mint.publicKey,
      user: devBuyer.publicKey,
      amount: devTokenAmount,
      quoteAmount: buyQuoteAmount,
      slippage: input.slippage,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    })
    standardDevBuySignature = await sendIxs(connection, devBuyer, [], [
      ...priorityIxs(input.priorityFee),
      ...devBuyIxs,
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
    buySignatures.push(standardDevBuySignature)
    await connection.confirmTransaction(standardDevBuySignature, 'confirmed')
  }

  let agentDevBuySignature: string | undefined
  let agentSignature: string | undefined
  if (params.agent) {
    await connection.confirmTransaction(signature, "confirmed")
    await sleep(800)
    const state = await fetchBuyStateRetry(onlineSdk, mint.publicKey, devBuyer.publicKey)
    const agentBuyTokenAmount = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: global.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: buyQuoteAmount,
      quoteMint: params.quoteMint,
    })
    const agentBuyIxs = await PUMP_SDK.buyV2Instructions({
      global,
      ...state,
      mint: mint.publicKey,
      user: devBuyer.publicKey,
      amount: agentBuyTokenAmount,
      quoteAmount: buyQuoteAmount,
      slippage: input.slippage,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    })
    agentDevBuySignature = await sendIxs(connection, devBuyer, [], [
      ...priorityIxs(input.priorityFee),
      ...agentBuyIxs,
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
    buySignatures.push(agentDevBuySignature)
    await connection.confirmTransaction(agentDevBuySignature, 'confirmed')
    agentSignature = await sendIxs(connection, signer, [], [
      ...priorityIxs(input.priorityFee),
      agentInitializeIx(creator, mint.publicKey, input.agentBuybackBps),
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
  }
  let rewardSignature: string | undefined
  const postLaunchRewardIxs = await rewardIxs(input, connection, creator, mint.publicKey, params.quoteMint)
  if (postLaunchRewardIxs.length > 0) {
    await connection.confirmTransaction(signature, 'confirmed')
    rewardSignature = await sendIxs(connection, signer, [], [
      ...priorityIxs(input.priorityFee),
      ...postLaunchRewardIxs,
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
  }

  if (input.followBuyers.length > 0 && !followBuyersBundled && !followBuyersSentFast) {
    await connection.confirmTransaction(rewardSignature ?? standardDevBuySignature ?? signature, 'confirmed')
  }
  for (const buyerInput of followBuyersBundled || followBuyersSentFast ? [] : input.followBuyers) {
    const buyer = keypair(buyerInput.wallet)
    const buyerQuoteAmount = quoteAmount(buyerInput.amount, params.quoteDecimals)
    if (buyerQuoteAmount.eq(new BN(0))) continue
    const state = await onlineSdk.fetchBuyState(mint.publicKey, buyer.publicKey, TOKEN_2022_PROGRAM_ID)
    const buyerTokenAmount = getBuyTokenAmountFromSolAmount({
      global,
      feeConfig,
      mintSupply: global.tokenTotalSupply,
      bondingCurve: state.bondingCurve,
      amount: buyerQuoteAmount,
      quoteMint: params.quoteMint,
    })
    const ixs = await PUMP_SDK.buyV2Instructions({
      global,
      ...state,
      mint: mint.publicKey,
      user: buyer.publicKey,
      amount: buyerTokenAmount,
      quoteAmount: buyerQuoteAmount,
      slippage: input.slippage,
      quoteTokenProgram: TOKEN_PROGRAM_ID,
    })
    const buySignature = await sendIxs(connection, buyer, [], [
      ...priorityIxs(input.priorityFee),
      ...ixs,
    ], input.fastMode, input.jitoUuid, input.jitoTipSol)
    buySignatures.push(buySignature)
    if (!input.fastMode) await connection.confirmTransaction(buySignature, 'confirmed')
  }

  if (!input.jitoBundle) {
    await waitForSignaturesOk(connection, [
      { signature, label: 'create launch' },
      { signature: standardDevBuySignature, label: 'dev buy' },
      { signature: agentDevBuySignature, label: 'agent dev buy' },
      { signature: agentSignature, label: 'agent initialize' },
      { signature: rewardSignature, label: 'reward setup' },
      ...buySignatures.map((buySignature, index) => ({
        signature: buySignature,
        label: `follow buy ${index + 1}`,
      })),
    ])
  }

  return {
    signature,
    rewardSignature,
    agentSignature,
    bundleId,
    buySignatures,
    mint: mint.publicKey.toBase58(),
    metadataUri: uri,
  }
}
