// The live tape: every trade derived from the playground, in time order — the
// single source the chart candles are built from (graph → tape → candles).
// Axiom-style columns: Time · Type · MC · Amount · SOL · Trader.

type Print = { ts: number; side: "buy" | "sell"; walletSol: number; tokenAmount: number; marketCapUsd: number; label?: string };

const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toFixed(0));
const usd = (n: number) => (n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : `$${n.toFixed(0)}`);

export function LiveTape({ prints }: { prints: Print[] }) {
  return (
    <div className="live-tape">
      <div className="live-tape-head">Live tape <b>{prints.length}</b> · built from the playground</div>
      <div className="tape-hr">
        <span>Time</span><span>Type</span><span>MC</span><span>Amount</span><span>SOL</span><span>Trader</span>
      </div>
      <div className="tape-rows">
        {prints.length === 0 && <div className="live-tape-empty">Add buys / sells in the playground — every trade shows here, in time order.</div>}
        {prints.map((p, i) => (
          <div key={i} className="tape-tr">
            <span className="tape-t">{(p.ts / 1000).toFixed(1)}s</span>
            <span className={`tape-type ${p.side}`}>{p.side === "buy" ? "Buy" : "Sell"}</span>
            <span className="tape-mc">{usd(p.marketCapUsd)}</span>
            <span className="tape-amt">{compact(p.tokenAmount)}</span>
            <span className={`tape-sol ${p.side}`}>{p.walletSol.toFixed(3)} SOL</span>
            <span className="tape-trader">{p.label ?? "—"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
