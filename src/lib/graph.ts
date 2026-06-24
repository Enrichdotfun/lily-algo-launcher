// Flow model for the playground:
//  - GREEN buy spine: launch → wallet → wallet … (ordered buy flow). One buy-out per node.
//  - DOTTED rotate branch: wallet → new wallet (it exits and funds a fresh buyer).
//  - DOTTED sell branch: wallet → a Sell node, with a rule (now / +X% gain / after Ns).
// A wallet can have one buy-continuation AND one dotted branch (rotate or sell).
// Linearized into the Choreography tape for the simulator + executor.

import {
  simulate,
  uid,
  type Action,
  type Choreography,
  type SimResult,
  type Step as ChoreoStep,
  type TapeAction,
  type Wallet,
} from "@/lib/choreography";
import type { FeeSchedule } from "@/lib/pumpFees";

export type EdgeKind = "buy" | "rotate";

export type GraphEdge = {
  id: string;
  source: string; // wallet id or "launch"
  target: string; // wallet id (buyer for buy; destination for rotate)
  kind: EdgeKind;
  order: number;
  bundleId?: string;
  sol: number; // buy size
  waitSec?: number; // buy: seconds to wait before firing (default 2; ignored when bundled)
  sellPct: number; // rotate: % of source holdings to roll over
};

/** A wallet's exit: now = after the buy flow; pct = at +value% gain; time = value seconds after its buy. */
export type SellTrigger = "now" | "pct" | "time";
export type SellNode = {
  id: string;
  walletId: string; // the wallet that sells
  trigger: SellTrigger;
  value: number; // pct gain (e.g. 100) or seconds (time)
  pct: number; // how much of holdings to sell (1–100)
  x: number;
  y: number;
};

export type GraphWallet = Wallet & {
  enabled: boolean;
  x: number;
  y: number;
  publicKey?: string;
  fundingManual?: boolean; // user hand-edited Fund SOL → auto-fill must not clobber it
};

// mirror the engine (server/engine/launch.ts)
export type LaunchCoinType = "pump-sol" | "pump-usdc" | "cashback" | "charity" | "agent";
export type RewardMode = "creator" | "wallet" | "github" | "charity" | "split";
export type RewardSplit = { wallet: string; pct: number };

export type LaunchCfg = {
  name: string;
  symbol: string;
  imageDataUrl?: string;
  coinType: LaunchCoinType;
  devWalletId?: string;
  slippage: number;
  priorityFee: number;
  useJito: boolean;
  // metadata
  description?: string;
  website?: string;
  twitter?: string;
  telegram?: string;
  // creator-reward routing
  rewardMode: RewardMode;
  rewardWallet?: string;        // mode "wallet": destination address
  rewardGithubUserId?: string;  // mode "github"
  rewardCharityConfigId?: string; // mode "charity"
  rewardSplit?: RewardSplit[];  // mode "split": shareholders (pct → bps in executor)
};

export type FlowGraph = {
  name: string;
  devBuySol: number;
  solUsd: number;
  bucketMs: number;
  launch: LaunchCfg;
  wallets: GraphWallet[];
  edges: GraphEdge[];
  sells: SellNode[];
};

export const LAUNCH_NODE_ID = "launch";

export function defaultLaunchCfg(): LaunchCfg {
  return { name: "", symbol: "", coinType: "pump-sol", slippage: 25, priorityFee: 0.0001, useJito: false, rewardMode: "creator" };
}

export function walletLayoutPos(index: number): { x: number; y: number } {
  const perRow = 5;
  return { x: 60 + (index % perRow) * 220, y: 60 + Math.floor(index / perRow) * 200 };
}

export function defaultEdge(kind: EdgeKind, source: string, target: string, order: number): GraphEdge {
  return { id: uid("edge"), source, target, kind, order, sol: kind === "buy" ? 1 : 0, waitSec: kind === "buy" ? 2 : 0, sellPct: 100 };
}

export function defaultSell(walletId: string, x: number, y: number): SellNode {
  return { id: uid("sell"), walletId, trigger: "time", value: 30, pct: 100, x, y };
}

/** Hierarchical order labels: main buy spine = 1,2,3…; a rotate sub-branch off
 *  wallet N = N.1, then its continuation N.2, N.3… (nested deeper as N.1.1). */
export function walletLabels(graph: FlowGraph): Map<string, string> {
  const buyChild = new Map<string, string>();
  const rotChild = new Map<string, string>();
  for (const e of [...graph.edges].sort((a, b) => a.order - b.order)) {
    if (e.kind === "buy" && !buyChild.has(e.source)) buyChild.set(e.source, e.target);
    else if (e.kind === "rotate" && !rotChild.has(e.source)) rotChild.set(e.source, e.target);
  }
  const out = new Map<string, string>();
  const seen = new Set<string>([LAUNCH_NODE_ID]);
  const stack: { id: string; label: number[] }[] = [{ id: LAUNCH_NODE_ID, label: [0] }];
  while (stack.length) {
    const { id, label } = stack.pop()!;
    if (id !== LAUNCH_NODE_ID) out.set(id, label.join("."));
    const r = rotChild.get(id);
    if (r && !seen.has(r)) { seen.add(r); stack.push({ id: r, label: [...label, 1] }); }       // rotate → deeper level
    const b = buyChild.get(id);
    if (b && !seen.has(b)) { seen.add(b); stack.push({ id: b, label: [...label.slice(0, -1), label[label.length - 1] + 1] }); } // buy → same level +1
  }
  return out;
}

export function edgeLabel(e: GraphEdge): string {
  return e.kind === "buy" ? `buy ${e.sol} SOL` : "rotate"; // rotate is always instant 100% — no config
}

/** Edge ids on the MAIN buy spine — the buy chain descending from Launch via each
 *  node's single buy-out, never through a rotate. ONLY these edges may be Jito-bundled:
 *  a bundle lands atomically in one slot (≤5 tx), and a sub-branch off a rotate runs as
 *  its own step, so it can't share that slot. Used by validate (block off-spine bundles)
 *  and the canvas (color the spine's bundle list). */
export function spineEdgeIds(graph: FlowGraph): Set<string> {
  const buyFrom = new Map<string, GraphEdge>();
  for (const e of [...graph.edges].sort((a, b) => a.order - b.order)) {
    if (e.kind === "buy" && !buyFrom.has(e.source)) buyFrom.set(e.source, e);
  }
  const ids = new Set<string>();
  const seen = new Set<string>([LAUNCH_NODE_ID]);
  let cur: string | undefined = LAUNCH_NODE_ID;
  while (cur !== undefined) {
    const e = buyFrom.get(cur);
    if (!e || seen.has(e.target)) break;
    ids.add(e.id);
    seen.add(e.target);
    cur = e.target;
  }
  return ids;
}

const ROTATE_GAP_MS = 2000; // rotate fires this long after its source bought (instant sell→buy, no config)

/** Build the LIVE TAPE from the playground: every trade with an ABSOLUTE timestamp.
 *  dev buy @0; each buy waits its own `waitSec` (0 when bundled — fires in the slot);
 *  a rotate fires ~2s after its source bought; a sell fires at its wallet's buy time
 *  + its delay. Candles derive strictly from this tape. */
export function buildTape(graph: FlowGraph): TapeAction[] {
  const enabled = new Set(graph.wallets.filter((w) => w.enabled).map((w) => w.id));
  const byId = new Map(graph.wallets.map((w) => [w.id, w] as const));
  const name = (id: string) => byId.get(id)?.label ?? id;
  const buyEdgeFrom = new Map<string, GraphEdge>();
  const rotEdgeFrom = new Map<string, GraphEdge>();
  for (const e of [...graph.edges].sort((a, b) => a.order - b.order)) {
    if (e.kind === "buy" && enabled.has(e.target) && !buyEdgeFrom.has(e.source)) buyEdgeFrom.set(e.source, e);
    else if (e.kind === "rotate" && enabled.has(e.source) && enabled.has(e.target) && !rotEdgeFrom.has(e.source)) rotEdgeFrom.set(e.source, e);
  }
  // entry time per wallet (when it acquires its position), walking from Launch.
  // buy hop = its own wait (0 if bundled); rotate hop = fixed gap.
  const entry = new Map<string, number>();
  const seen = new Set<string>([LAUNCH_NODE_ID]);
  const stack: { id: string; t: number }[] = [{ id: LAUNCH_NODE_ID, t: 0 }];
  while (stack.length) {
    const { id, t } = stack.pop()!;
    if (id !== LAUNCH_NODE_ID) entry.set(id, t);
    const r = rotEdgeFrom.get(id); if (r && !seen.has(r.target)) { seen.add(r.target); stack.push({ id: r.target, t: t + ROTATE_GAP_MS }); }
    const b = buyEdgeFrom.get(id); if (b && !seen.has(b.target)) { seen.add(b.target); stack.push({ id: b.target, t: t + (b.bundleId ? 0 : Math.max(0, b.waitSec ?? 2) * 1000) }); }
  }
  const tape: TapeAction[] = [];
  if (graph.devBuySol > 0) tape.push({ t: 0, kind: "buy", walletId: "creator", sol: graph.devBuySol, label: "dev" });
  for (const e of graph.edges) {
    if (e.kind === "buy" && enabled.has(e.target)) tape.push({ t: entry.get(e.target) ?? 0, kind: "buy", walletId: e.target, sol: e.sol, label: name(e.target) });
    else if (e.kind === "rotate" && enabled.has(e.source) && enabled.has(e.target)) tape.push({ t: entry.get(e.target) ?? 0, kind: "rotate", walletId: e.source, toWalletId: e.target, sellPct: e.sellPct, label: name(e.source), toTrader: name(e.target) });
  }
  for (const s of graph.sells) {
    if (!enabled.has(s.walletId) || !(s.pct > 0) || s.trigger === "pct") continue;
    const base = entry.get(s.walletId) ?? 0;
    const t = base + (s.trigger === "now" ? 0 : Math.max(0, s.value) * 1000);
    tape.push({ t, kind: "sell", walletId: s.walletId, pct: s.pct, label: name(s.walletId) });
  }
  const rank = (k: TapeAction["kind"]) => (k === "buy" ? 0 : k === "rotate" ? 1 : 2);
  return tape.sort((a, b) => a.t - b.t || rank(a.kind) - rank(b.kind));
}

export function sellLabel(s: SellNode): string {
  const amt = `${s.pct}%`;
  if (s.trigger === "now") return `sell ${amt}`;
  if (s.trigger === "pct") return `sell ${amt} @ +${s.value}% · sim-only`; // price triggers don't execute live
  return `sell ${amt} @ ${s.value}s`;
}

/** Group consecutive same-bundleId buy/rotate edges (by order); map to the Choreography tape. */
export function graphToChoreography(graph: FlowGraph): Choreography {
  const enabled = new Set(graph.wallets.filter((w) => w.enabled).map((w) => w.id));
  const usable = graph.edges
    .filter((e) => enabled.has(e.target) && (e.kind !== "rotate" || enabled.has(e.source)))
    .slice()
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));

  const choreoSteps: ChoreoStep[] = [];
  let i = 0;
  while (i < usable.length) {
    const e = usable[i];
    if (e.bundleId) {
      const run: GraphEdge[] = [];
      const bid = e.bundleId;
      while (i < usable.length && usable[i].bundleId === bid) { run.push(usable[i]); i += 1; }
      choreoSteps.push({ id: uid("cs"), label: `Bundle · ${run.length}`, sendMode: "bundle", gapMs: 1000, actions: run.map(toAction) });
    } else {
      choreoSteps.push({ id: uid("cs"), label: edgeLabel(e), sendMode: "normal", gapMs: 1500, actions: [toAction(e)] });
      i += 1;
    }
  }

  // sells fire AFTER the buy flow: "now"/"time" at their delay (now = 0s, time = value s);
  // "pct" are price-target take-profits fired mid-sim. The chart reflects real timing.
  const liveSells = graph.sells.filter((s) => enabled.has(s.walletId) && s.pct > 0);

  return {
    name: graph.name,
    devBuySol: graph.devBuySol,
    solUsd: graph.solUsd,
    bucketMs: graph.bucketMs,
    wallets: graph.wallets.filter((w) => w.enabled).map(({ id, label, group, fundingSol }) => ({ id, label, group, fundingSol })),
    steps: choreoSteps,
    tape: buildTape(graph),
    timedSells: liveSells
      .filter((s) => s.trigger === "now" || s.trigger === "time")
      .map((s) => ({ walletId: s.walletId, atMs: s.trigger === "now" ? 0 : Math.max(0, s.value) * 1000, pct: s.pct })),
    sellTargets: liveSells
      .filter((s) => s.trigger === "pct")
      .map((s) => ({ walletId: s.walletId, x: 1 + s.value / 100, pct: s.pct })),
  };
}

function toAction(e: GraphEdge): Action {
  if (e.kind === "buy") return { id: e.id, kind: "buy", walletId: e.target, sol: e.sol };
  return { id: e.id, kind: "rotate", walletId: e.source, toWalletId: e.target, sellPct: e.sellPct };
}

export function runGraph(graph: FlowGraph, feeSchedule: FeeSchedule | null = null): SimResult {
  return simulate(graphToChoreography(graph), feeSchedule);
}

const fin = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d);

/** Validate/normalize an untrusted loaded JSON into a safe FlowGraph: drop
 *  dangling edges, sells on missing wallets, dedupe ids, coerce NaN. Never throws. */
export function normalizeLoadedGraph(raw: unknown, liveSolUsd: number): FlowGraph {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const base = makeSampleGraph();
  const wIds = new Set<string>();
  const wallets: GraphWallet[] = (Array.isArray(p.wallets) ? p.wallets : []).flatMap((w: any) => {
    if (!w || typeof w.id !== "string" || wIds.has(w.id)) return [];
    wIds.add(w.id);
    return [{ id: w.id, label: str(w.label, "Wallet"), group: str(w.group, "core"), fundingSol: fin(w.fundingSol), enabled: w.enabled !== false, x: fin(w.x), y: fin(w.y), publicKey: typeof w.publicKey === "string" ? w.publicKey : undefined, fundingManual: w.fundingManual === true }];
  });
  const eIds = new Set<string>();
  const edges: GraphEdge[] = (Array.isArray(p.edges) ? p.edges : []).flatMap((e: any, i: number) => {
    if (!e || typeof e.source !== "string" || typeof e.target !== "string") return [];
    if (!wIds.has(e.target)) return [];
    if (e.source !== LAUNCH_NODE_ID && !wIds.has(e.source)) return [];
    const id = typeof e.id === "string" && !eIds.has(e.id) ? e.id : uid("edge");
    eIds.add(id);
    return [{ id, source: e.source, target: e.target, kind: e.kind === "rotate" ? "rotate" : "buy", order: fin(e.order, i), bundleId: typeof e.bundleId === "string" ? e.bundleId : undefined, sol: fin(e.sol), waitSec: fin(e.waitSec, 2), sellPct: fin(e.sellPct, 100) }];
  });
  const sIds = new Set<string>();
  const sells: SellNode[] = (Array.isArray(p.sells) ? p.sells : []).flatMap((s: any) => {
    if (!s || !wIds.has(s.walletId)) return [];
    const id = typeof s.id === "string" && !sIds.has(s.id) ? s.id : uid("sell");
    sIds.add(id);
    const trigger: SellTrigger = s.trigger === "pct" || s.trigger === "time" ? s.trigger : "now";
    return [{ id, walletId: s.walletId, trigger, value: fin(s.value), pct: fin(s.pct, 100), x: fin(s.x), y: fin(s.y) }];
  });
  const lc = (p.launch && typeof p.launch === "object" ? p.launch : {}) as Record<string, unknown>;
  return {
    name: str(p.name, base.name),
    devBuySol: fin(p.devBuySol),
    solUsd: liveSolUsd > 0 ? liveSolUsd : base.solUsd,
    bucketMs: fin(p.bucketMs, 1000) > 0 ? fin(p.bucketMs, 1000) : 1000,
    launch: {
      ...defaultLaunchCfg(),
      name: str(lc.name, ""), symbol: str(lc.symbol, ""),
      coinType: oneOf<LaunchCoinType>(lc.coinType, ["pump-sol", "pump-usdc", "cashback", "charity", "agent"], "pump-sol"),
      devWalletId: typeof lc.devWalletId === "string" ? lc.devWalletId : undefined,
      slippage: fin(lc.slippage, 25), priorityFee: fin(lc.priorityFee, 0.0001), useJito: lc.useJito === true,
      imageDataUrl: typeof lc.imageDataUrl === "string" ? lc.imageDataUrl : undefined,
      description: str(lc.description, ""), website: str(lc.website, ""), twitter: str(lc.twitter, ""), telegram: str(lc.telegram, ""),
      rewardMode: oneOf<RewardMode>(lc.rewardMode, ["creator", "wallet", "github", "charity", "split"], "creator"),
      rewardWallet: str(lc.rewardWallet, ""), rewardGithubUserId: str(lc.rewardGithubUserId, ""), rewardCharityConfigId: str(lc.rewardCharityConfigId, ""),
      rewardSplit: Array.isArray(lc.rewardSplit) ? lc.rewardSplit.filter((s: unknown): s is RewardSplit => !!s && typeof (s as RewardSplit).wallet === "string").map((s: RewardSplit) => ({ wallet: s.wallet, pct: fin(s.pct) })) : [],
    },
    wallets, edges, sells,
  };
}

/** Fresh canvas: movable wallet bubbles, NO connections yet — you wire the flow. */
export function makeSampleGraph(): FlowGraph {
  const wallets: GraphWallet[] = Array.from({ length: 6 }, (_, i) => ({
    id: `w${i + 1}`, label: `Wallet ${i + 1}`, group: "core", fundingSol: 1, enabled: true, ...walletLayoutPos(i),
  }));
  return { name: "Untitled launch", devBuySol: 0, solUsd: 75, bucketMs: 1000, launch: defaultLaunchCfg(), wallets, edges: [], sells: [] };
}
