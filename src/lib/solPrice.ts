// Live SOL/USD so the chart's USD market cap matches what pump.fun shows right
// now (genesis ≈ 27.96 SOL; the USD figure tracks the SOL price). Best-effort —
// on failure the caller keeps its existing value.
export async function fetchSolUsd(): Promise<number | null> {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd");
    if (!r.ok) return null;
    const j = (await r.json()) as { solana?: { usd?: number } };
    const v = j?.solana?.usd;
    return typeof v === "number" && v > 0 ? v : null;
  } catch {
    return null;
  }
}
