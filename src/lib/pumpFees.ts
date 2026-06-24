// Market-cap-tiered pump.fun fee resolution for the simulator.
//
// pump.fun's bonding-curve fees step DOWN as market cap rises; the real tier table
// lives in the on-chain feeConfig (the SDK ships none). So we DON'T hardcode a guessed
// table — instead the local server fetches the live tiers (GET /api/fee-schedule, alpha
// only) and the sim looks up the bps for each trade's current market cap. Offline / in
// the demo build there's no server, so we fall back to the GENESIS tier (95/30 bps),
// which is verified bit-exact with the SDK at launch market caps.

import { j } from "@/lib/api";

export type FeeTier = { thresholdSol: number; protocolBps: number; creatorBps: number };
export type FeeSchedule = { tiers: FeeTier[]; fallbackProtocolBps: number; fallbackCreatorBps: number };

// Genesis/launch-tier fees — verified bit-exact against @pump-fun/pump-sdk.
export const GENESIS_FEE = { protocolBps: 95, creatorBps: 30 } as const;

/** Resolve {protocolBps, creatorBps} for a given market cap (SOL). Mirrors the SDK's
 *  calculateFeeTier: below the first threshold → first tier; else the last tier whose
 *  threshold ≤ marketCap. With no schedule (offline/demo) → the genesis tier. */
export function feeBpsForMarketCapSol(
  schedule: FeeSchedule | null | undefined,
  marketCapSol: number,
): { protocolBps: number; creatorBps: number } {
  if (!schedule) return { ...GENESIS_FEE };
  const tiers = schedule.tiers;
  if (!tiers.length) return { protocolBps: schedule.fallbackProtocolBps, creatorBps: schedule.fallbackCreatorBps };
  if (marketCapSol < tiers[0].thresholdSol) return { protocolBps: tiers[0].protocolBps, creatorBps: tiers[0].creatorBps };
  for (let i = tiers.length - 1; i >= 0; i -= 1) {
    if (marketCapSol >= tiers[i].thresholdSol) return { protocolBps: tiers[i].protocolBps, creatorBps: tiers[i].creatorBps };
  }
  return { protocolBps: tiers[0].protocolBps, creatorBps: tiers[0].creatorBps };
}

/** Fetch the live on-chain fee schedule from the local backend (alpha only). Returns
 *  null when no backend is reachable (demo build) — caller falls back to GENESIS_FEE. */
export async function fetchFeeSchedule(): Promise<FeeSchedule | null> {
  try { return await j<FeeSchedule>("/api/fee-schedule"); }
  catch { return null; }
}
