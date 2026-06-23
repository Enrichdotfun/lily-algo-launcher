import { Keypair } from '@solana/web3.js'
import bs58 from 'bs58'

export type WalletRecord = {
  id: string
  name: string
  secretKey: string
  publicKey: string
}

export type StoredState = {
  rpcUrl: string
  jitoUuid: string
  jitoTipSol: string
  pinataJwt: string
  donateApiKey: string
  wallets: WalletRecord[]
  selectedWalletId: string
}

export const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com'

export const emptyState: StoredState = {
  rpcUrl: DEFAULT_RPC,
  jitoUuid: '',
  jitoTipSol: '0.00001',
  pinataJwt: '',
  donateApiKey: '',
  wallets: [],
  selectedWalletId: '',
}

export function walletFromSecret(name: string, secretKey: string): WalletRecord {
  const trimmed = secretKey.trim()
  const bytes = trimmed.startsWith('[')
    ? Uint8Array.from(JSON.parse(trimmed) as number[])
    : bs58.decode(trimmed)
  const keypair = Keypair.fromSecretKey(bytes)
  return {
    id: crypto.randomUUID(),
    name: name.trim() || `Wallet ${keypair.publicKey.toBase58().slice(0, 4)}`,
    secretKey: bs58.encode(keypair.secretKey),
    publicKey: keypair.publicKey.toBase58(),
  }
}

export function shortKey(value: string): string {
  if (value.length <= 12) return value
  return `${value.slice(0, 4)}...${value.slice(-4)}`
}
