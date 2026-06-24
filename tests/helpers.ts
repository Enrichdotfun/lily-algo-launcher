// Shared graph fixtures for the test suite (mirrors scripts/audit.ts conventions).
import { defaultEdge, defaultLaunchCfg, LAUNCH_NODE_ID, type EdgeKind, type FlowGraph, type GraphEdge, type GraphWallet } from "@/lib/graph";

export const W = (id: string, o: Partial<GraphWallet> = {}): GraphWallet =>
  ({ id, label: id.toUpperCase(), group: "core", fundingSol: 5, enabled: true, x: 0, y: 0, ...o });

export const E = (kind: EdgeKind, source: string, target: string, order: number, o: Partial<GraphEdge> = {}): GraphEdge =>
  ({ ...defaultEdge(kind, source, target, order), ...o });

export const G = (wallets: GraphWallet[], edges: GraphEdge[], devBuySol = 0, devWalletId?: string): FlowGraph =>
  ({ name: "t", devBuySol, solUsd: 75, bucketMs: 1000, launch: { ...defaultLaunchCfg(), devWalletId }, wallets, edges, sells: [] });

export { LAUNCH_NODE_ID };
