import { graphToChoreography, type FlowGraph, type LaunchCfg } from "@/lib/graph";
import { resolveDevId } from "@/lib/fundNeeds";

export type PlanAction = {
  kind: "buy" | "rotate";
  walletId: string;
  toWalletId?: string;
  sol?: number;
  sellPct?: number;
};
export type PlanStep = { sendMode: "bundle" | "normal"; actions: PlanAction[]; label?: string };
export type PlanSell = { walletId: string; trigger: "now" | "pct" | "time"; value: number; pct: number };
export type ExecutePlan = {
  launch: LaunchCfg & { devBuySol: number };
  steps: PlanStep[];
  sells: PlanSell[];
};

// Reuse the validated linearizer for buy/rotate steps; carry sells separately so
// the executor's in-session monitor can fire them on their trigger (now / time).
export function buildPlan(graph: FlowGraph): ExecutePlan {
  const choreo = graphToChoreography(graph);
  const steps: PlanStep[] = choreo.steps
    .filter((s) => s.actions.every((a) => a.kind !== "sell"))
    .map((s) => ({
      sendMode: s.sendMode,
      label: s.label,
      actions: s.actions.flatMap((a): PlanAction[] =>
        a.kind === "buy"
          ? [{ kind: "buy", walletId: a.walletId, sol: a.sol }]
          : a.kind === "rotate"
            ? [{ kind: "rotate", walletId: a.walletId, toWalletId: a.toWalletId, sellPct: a.sellPct }]
            : [],
      ),
    }));
  const enabled = new Set(graph.wallets.filter((w) => w.enabled).map((w) => w.id));
  const sells: PlanSell[] = graph.sells
    .filter((s) => enabled.has(s.walletId) && s.pct > 0)
    .map((s) => ({ walletId: s.walletId, trigger: s.trigger, value: s.value, pct: s.pct }));
  const devId = resolveDevId(graph);
  // The ⛓ launch bundle should ACTUALLY Jito-bundle (atomic, one slot) — drive useJito
  // from whether the first step is a bundle, not a never-set flag. Without this the
  // "bundle" silently ran in normal/sequential mode (txns across 6 slots).
  const firstIsBundle = steps[0]?.sendMode === "bundle" && steps[0].actions.some((a) => a.kind === "buy" && a.walletId !== devId);
  // pin the resolved dev wallet so the server signs the launch with the exact
  // wallet the client funded (no "first wallet" vs "first buyer" divergence)
  return { launch: { ...graph.launch, useJito: graph.launch.useJito || firstIsBundle, devWalletId: devId, devBuySol: graph.devBuySol }, steps, sells };
}
