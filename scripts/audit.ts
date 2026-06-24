// Validation harness (new model: green buy spine + dotted rotate/sell branches).
// Runs hand-labeled flows through validateGraph + canConnect/canSell, plus the
// real sim, and scores. Run: npx tsx scripts/audit.ts
import { simulate } from "@/lib/choreography";
import { graphToChoreography, defaultLaunchCfg, type EdgeKind, type FlowGraph, type GraphEdge, type GraphWallet, type SellNode } from "@/lib/graph";
import { canConnect, canSell, validateGraph, type Severity } from "@/lib/validate";

let n = 0;
const W = (id: string, o: Partial<GraphWallet> = {}): GraphWallet => ({ id, label: id.toUpperCase(), group: "core", fundingSol: 5, enabled: true, x: 0, y: 0, ...o });
const E = (source: string, target: string, kind: EdgeKind, o: Partial<GraphEdge> = {}): GraphEdge => ({ id: `e${n++}`, source, target, kind, order: n, sol: 0.5, sellPct: 100, ...o });
const buy = (s: string, t: string, sol = 0.5, b?: string) => E(s, t, "buy", { sol, bundleId: b });
const rot = (s: string, t: string, sellPct = 100) => E(s, t, "rotate", { sellPct });
const SELL = (walletId: string, trigger: SellNode["trigger"], value: number, pct = 100): SellNode => ({ id: `s${n++}`, walletId, trigger, value, pct, x: 0, y: 0 });
const G = (wallets: GraphWallet[], edges: GraphEdge[], sells: SellNode[] = []): FlowGraph => ({ name: "t", devBuySol: 0, solUsd: 75, bucketMs: 1000, launch: defaultLaunchCfg(), wallets, edges, sells });
// dev-buy variant for the creator double-buy guard
const Gd = (wallets: GraphWallet[], edges: GraphEdge[], devWalletId?: string): FlowGraph => ({ name: "t", devBuySol: 0.1, solUsd: 75, bucketMs: 1000, launch: { ...defaultLaunchCfg(), devWalletId }, wallets, edges, sells: [] });
const w = (k: number) => Array.from({ length: k }, (_, i) => W(`w${i}`));

type Scn = { name: string; exp: Severity; g: FlowGraph };
const S: Scn[] = [];
const add = (name: string, exp: Severity, g: FlowGraph) => S.push({ name, exp, g });

// ---- OK ----
add("01 single buy", "ok", G([W("a")], [buy("launch", "a")]));
add("02 chained buys", "ok", G([W("a"), W("b")], [buy("launch", "a"), buy("a", "b")]));
add("03 bundle of 3 buys", "ok", G([W("a"), W("b"), W("c")], [buy("launch", "a", 0.5, "B"), buy("a", "b", 0.5, "B"), buy("b", "c", 0.5, "B")]));
add("04 rotate chain", "ok", G(["a", "b", "c", "d"].map((x) => W(x)), [buy("launch", "a"), rot("a", "b"), rot("b", "c"), rot("c", "d")]));
add("05 buy + parallel rotate branch", "ok", G([W("a"), W("b"), W("c")], [buy("launch", "a"), buy("a", "b"), rot("a", "c")]));
add("06 sell now after buy", "ok", G([W("a")], [buy("launch", "a")], [SELL("a", "now", 0, 100)]));
add("07 sell timed after buy", "ok", G([W("a")], [buy("launch", "a")], [SELL("a", "time", 30, 50)]));
add("08 partial rotate + partial sell", "ok", G([W("a"), W("b")], [buy("launch", "a"), buy("a", "b"), rot("a", "b", 50)], [SELL("b", "time", 20, 50)]));
add("09 30 chained buys", "ok", G(w(30), w(30).map((x, i) => buy(i === 0 ? "launch" : `w${i - 1}`, x.id))));
add("10 empty", "ok", G([W("a")], []));

// ---- WARN ----
add("11 launch bundle 5 buyers fits (≤5 tx)", "ok", G(w(5), [buy("launch", "w0", 0.5, "B"), buy("w0", "w1", 0.5, "B"), buy("w1", "w2", 0.5, "B"), buy("w2", "w3", 0.5, "B"), buy("w3", "w4", 0.5, "B")]));
add("11b oversize launch bundle (9 buyers > 5 tx)", "warn", G(w(9), [buy("launch", "w0", 0.5, "B"), buy("w0", "w1", 0.5, "B"), buy("w1", "w2", 0.5, "B"), buy("w2", "w3", 0.5, "B"), buy("w3", "w4", 0.5, "B"), buy("w4", "w5", 0.5, "B"), buy("w5", "w6", 0.5, "B"), buy("w6", "w7", 0.5, "B"), buy("w7", "w8", 0.5, "B")]));
add("11b creator double-buy (auto dev)", "warn", Gd([W("a"), W("b")], [buy("launch", "a"), buy("a", "b")]));
add("11c separate dev wallet (no double)", "ok", Gd([W("dev"), W("a"), W("b")], [buy("launch", "a"), buy("a", "b")], "dev"));

// ---- BLOCK: per-edge ----
add("12 buy 0", "block", G([W("a")], [buy("launch", "a", 0)]));
add("13 buy negative", "block", G([W("a")], [buy("launch", "a", -1)]));
add("14 buy NaN", "block", G([W("a")], [buy("launch", "a", Number.NaN)]));
add("15 rotate to self", "block", G([W("a")], [buy("launch", "a"), rot("a", "a")]));
add("16 rotate from launch", "block", G([W("a")], [rot("launch", "a")]));
add("17 rotate before buy", "block", G([W("a"), W("b")], [rot("a", "b")]));
add("18 rotate 0%", "block", G([W("a"), W("b")], [buy("launch", "a"), rot("a", "b", 0)]));
add("19 target missing", "block", G([W("a")], [buy("launch", "ghost")]));
add("20 target disabled", "block", G([W("a", { enabled: false })], [buy("launch", "a")]));
add("21 target is launch", "block", G([W("a")], [buy("a", "launch")]));

// ---- BLOCK: sell nodes ----
add("22 sell but never buys", "block", G([W("a")], [], [SELL("a", "now", 0, 100)]));
add("23 sell pct > 100", "block", G([W("a")], [buy("launch", "a")], [SELL("a", "now", 0, 150)]));
add("24 sell overdraw (100 then 50)", "block", G([W("a")], [buy("launch", "a")], [SELL("a", "now", 0, 100), SELL("a", "time", 10, 50)]));

// ---- BLOCK: topology (loaded-graph guardrails) ----
add("25 fan-out buy (two buys from one wallet)", "block", G([W("a"), W("b"), W("c")], [buy("launch", "a"), buy("a", "b"), buy("a", "c")]));
add("26 two buys from launch", "block", G([W("a"), W("b")], [buy("launch", "a"), buy("launch", "b")]));
add("27 multi-branch (rotate + sell on same wallet)", "block", G([W("a"), W("b")], [buy("launch", "a"), buy("a", "b"), rot("a", "b")], [SELL("a", "now", 0, 50)]));
add("28 two rotates from one wallet", "block", G([W("a"), W("b"), W("c")], [buy("launch", "a"), buy("a", "b"), rot("a", "b"), rot("a", "c")]));
add("29 cycle a->b->a", "block", G([W("a"), W("b")], [buy("launch", "a"), buy("a", "b"), rot("b", "a")]));

let fails = 0;
const lines: string[] = [];
for (const { name, exp, g } of S) {
  const v = validateGraph(g);
  let simOk = true;
  try { simulate(graphToChoreography(g)); } catch { simOk = false; }
  const pass = v.severity === exp && simOk;
  if (!pass) { fails++; lines.push(`❌ ${name}\n   expected ${exp.toUpperCase()} got ${v.severity.toUpperCase()}${simOk ? "" : " · SIM CRASHED"}\n   issues: ${v.issues.map((i) => `${i.severity}:${i.code}`).join(", ") || "(none)"}`); }
}

// canConnect / canSell constraint tests
type CT = { name: string; ok: boolean; fn: () => boolean };
const CC: CT[] = [
  { name: "C1 launch->wallet buy allowed", ok: true, fn: () => canConnect(G([W("a")], []), "launch", "a", "buy").ok },
  { name: "C2 second buy from launch blocked", ok: false, fn: () => canConnect(G([W("a"), W("b")], [buy("launch", "a")]), "launch", "b", "buy").ok },
  { name: "C3 extend buy from tail allowed", ok: true, fn: () => canConnect(G([W("a"), W("b")], [buy("launch", "a")]), "a", "b", "buy").ok },
  { name: "C4 buy + rotate from same wallet allowed", ok: true, fn: () => canConnect(G([W("a"), W("b"), W("c")], [buy("launch", "a"), buy("a", "b")]), "a", "c", "rotate").ok },
  { name: "C5 second rotate-branch blocked", ok: false, fn: () => canConnect(G([W("a"), W("b"), W("c")], [buy("launch", "a"), rot("a", "b")]), "a", "c", "rotate").ok },
  { name: "C6 rotate from launch blocked", ok: false, fn: () => canConnect(G([W("a")], []), "launch", "a", "rotate").ok },
  { name: "C7 rotate to self blocked", ok: false, fn: () => canConnect(G([W("a")], []), "a", "a", "rotate").ok },
  { name: "C8 target launch blocked", ok: false, fn: () => canConnect(G([W("a")], []), "a", "launch", "buy").ok },
  { name: "C9 canSell on fresh wallet allowed", ok: true, fn: () => canSell(G([W("a")], []), "a").ok },
  { name: "C10 canSell blocked when wallet already has rotate", ok: false, fn: () => canSell(G([W("a"), W("b")], [buy("launch", "a"), rot("a", "b")]), "a").ok },
];
for (const c of CC) { if (c.fn() !== c.ok) { fails++; lines.push(`❌ ${c.name}\n   expected ${c.ok} got ${!c.ok}`); } }

console.log(lines.join("\n") || "(no mismatches)");
const total = S.length + CC.length;
console.log(`\n==== ${total - fails}/${total} pass · score ${Math.round(((total - fails) / total) * 100)}/100 · ${fails} mismatches ====`);
process.exit(fails ? 1 : 0);
