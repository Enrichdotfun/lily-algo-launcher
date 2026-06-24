// SINGLE SOURCE OF TRUTH for per-wallet SOL funding need. Both the client
// (auto-fill + funding meter) and the server audit (server/execute.ts) use these
// exact constants + formula, so "Fund all wallets" always satisfies the dry run.
import { LAUNCH_NODE_ID, type FlowGraph } from "@/lib/graph";

// Reconciled with the executor: the bundle launch path requires devBuy + 0.03 on the
// dev wallet (server/engine/launch.ts), so CREATE_BUFFER must be ≥ that or a run that
// passes the dry-run can still throw "Dev wallet needs at least 0.03" (audit HIGH).
export const CREATE_BUFFER_SOL = 0.14; // mint/curve/metadata rent (~0.02) + create-tx fee + the 0.1◎ Jito tip the dev pays + margin
// Per-action headroom must cover: Token-2022 ATA rent (~0.00204) + base fee + the
// priority fee + the executor's 0.003 rotate-sweep reserve. 0.003 only cleared a
// single buy by ~0.0009 and ignored priority fees entirely (audit HIGH).
export const FEE_BUFFER_SOL = 0.006;

/** THE one dev/creator rule, used by client + server so funding lands on the
 *  wallet that signs the launch. Stable: an explicit devWalletId, else the FIRST
 *  wallet (Wallet 1). buildPlan pins this into the plan so the executor uses the
 *  exact same wallet — no "first buyer" jumpiness, no wallet shown twice. */
export function resolveDevId(graph: FlowGraph): string | undefined {
  return graph.launch.devWalletId || graph.wallets[0]?.id;
}

/** SOL each wallet must hold for the flow to run. Mirrors audit() in execute.ts:
 *  creator = CREATE_BUFFER + devBuy + FEE; each buy adds (sol + FEE) to the buyer;
 *  each sell / rotate-source adds FEE. Rotate-in buys are funded by the prior sell. */
export function walletFundNeeds(graph: FlowGraph): Map<string, number> {
  const need = new Map<string, number>();
  const add = (id: string, sol: number) => { if (id && id !== LAUNCH_NODE_ID) need.set(id, (need.get(id) ?? 0) + sol); };
  // Only count ENABLED wallets/edges — the executor (graphToChoreography) drops disabled
  // ones, so counting them here makes the funding meter disagree with what actually runs.
  const on = new Set(graph.wallets.filter((w) => w.enabled).map((w) => w.id));
  // Mirror the server audit (execute.ts) EXACTLY, incl. the per-tx priority fee, so the
  // Wallets-tab target == the dry-run need (no more "funded" but "short").
  const pri = Math.max(0, Number(graph.launch?.priorityFee) || 0);
  // A pump buy can spend up to sol*(1+slippage) — the SDK caps at the slippage tolerance,
  // not the nominal amount. Funding only `sol` makes any post-bundle price move blow the
  // budget ("insufficient lamports, need X" — the exact failure that halted a live run).
  // Provision the slippage-MAX so a buy can't run out of SOL; idle headroom is recoverable.
  const slip = Math.max(0, Number(graph.launch?.slippage) || 0) / 100;
  const buyCost = (sol: number) => (sol || 0) * (1 + slip) + FEE_BUFFER_SOL + pri;
  const devId = resolveDevId(graph);
  if (devId) add(devId, CREATE_BUFFER_SOL + buyCost(graph.devBuySol || 0));
  for (const e of graph.edges) {
    if (e.kind === "buy" && on.has(e.target)) add(e.target, buyCost(e.sol || 0));
    else if (e.kind === "rotate" && on.has(e.source) && on.has(e.target)) {
      add(e.source, FEE_BUFFER_SOL + pri);
      // rotation target re-buys with the swept proceeds; pre-fund a rent+fee buffer so the
      // rebuy's ATA-create + fee don't eat into the swept amount it buys with.
      add(e.target, FEE_BUFFER_SOL + pri);
    }
  }
  for (const s of graph.sells) if (on.has(s.walletId)) add(s.walletId, FEE_BUFFER_SOL + pri);
  return need;
}

export const totalFundNeed = (graph: FlowGraph): number => [...walletFundNeeds(graph).values()].reduce((s, v) => s + v, 0);
