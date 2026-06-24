import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  MiniMap,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  useReactFlow,
  SelectionMode,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type OnSelectionChangeParams,
  type FinalConnectionState,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Boxes, Hand, HelpCircle, Maximize, Minus, MousePointer2, Plus, Rocket, Trash2, Ungroup, X, ZoomIn, ZoomOut } from "lucide-react";
import { remainingPct, uid, type WalletLedger } from "@/lib/choreography";
import {
  LAUNCH_NODE_ID, defaultEdge, defaultSell, edgeLabel, spineEdgeIds, walletLabels,
  type EdgeKind, type FlowGraph, type GraphEdge, type SellNode, type SellTrigger,
} from "@/lib/graph";
import { canConnect, canSell, type Severity, type Validation } from "@/lib/validate";
import { resolveDevId } from "@/lib/fundNeeds";

const BUY_COLOR = "#25a06a";    // green = buy (solid spine)
const ROTATE_COLOR = "#2f6fed"; // blue = rotate (sell into another wallet, dotted)
const SELL_COLOR = "#d9544a";   // red = sell (dotted, to a sell node)
const BUNDLE_COLOR = "#8b5cf6"; // violet = Jito bundle (spine-only, atomic ≤5 tx slot)
const SEV_COLOR: Record<Severity, string> = { ok: "", warn: "#d9a24a", block: "#d9544a" };
const LAUNCH_POS = { x: -260, y: 60 };

type WalletNodeData = { label: string; group: string; enabled: boolean; inRotation: boolean; orderLabel?: string; ledger?: WalletLedger };
type SellNodeData = { value: number; pct: number; trigger: SellTrigger; severity: Severity };
const sellWhen = (t: SellTrigger, v: number) => (t === "now" ? "now" : t === "pct" ? `@ +${v}%` : `${v}s`);

function WalletNode({ data, selected }: NodeProps<Node<WalletNodeData>>) {
  const l = data.ledger;
  const rem = l ? remainingPct(l) : 0;
  return (
    <div className={`pg-node ${data.enabled ? "" : "off"} ${selected ? "sel" : ""} ${data.inRotation ? "rotated" : ""}`}>
      {data.orderLabel && <div className={`pg-num ${data.inRotation ? "sub" : ""}`}>{data.orderLabel}</div>}
      <Handle type="target" position={Position.Left} id="in" />
      <div className="pg-node-name">{data.label}</div>
      <div className="pg-node-grp">{data.group}</div>
      <div className="pg-node-stats">
        <span>{l ? l.cashSol.toFixed(2) : "0"} SOL</span>
        <span>{l ? compact(l.tokens) : "0"}</span>
        <span>{rem.toFixed(0)}%</span>
      </div>
      <div className="pg-bar"><i style={{ width: `${rem}%` }} /></div>
      <Handle type="source" position={Position.Right} id="buy" className="h-buy" title="BUY → drag to a wallet" />
      <Handle type="source" position={Position.Bottom} id="sell" className="h-sell" title="SELL → drag to empty (timed sell) or to a wallet (rotate)" />
    </div>
  );
}

type LaunchNodeData = { devLabel?: string; devBuy?: number; ledger?: WalletLedger };

function LaunchNode({ data }: NodeProps<Node<LaunchNodeData>>) {
  const l = data.ledger;
  return (
    <div className="pg-node launch">
      <div className="pg-num dev">DEV</div>
      <div className="pg-node-name"><Rocket size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />{data.devLabel ?? "Wallet 1"}</div>
      <div className="pg-node-grp">create + dev buy {data.devBuy ?? 0} SOL</div>
      {l && l.tokens > 0 && <div className="pg-launch-hold">{(l.tokens / 1e6).toFixed(2)}M tokens</div>}
      <Handle type="source" position={Position.Right} id="buy" className="h-buy" title="BUY → drag to a wallet" />
      <Handle type="source" position={Position.Bottom} id="sell" className="h-sell" title="SELL → drag to empty (sell the dev bag) or a wallet (rotate)" />
    </div>
  );
}

function SellNodeView({ data, selected }: NodeProps<Node<SellNodeData>>) {
  return (
    <div className={`pg-sell ${data.severity} ${selected ? "sel" : ""}`}>
      <Handle type="target" position={Position.Left} id="in" />
      <div className="pg-sell-vals">
        <span><b>{data.pct}%</b> sell</span>
        <span><b>{sellWhen(data.trigger, data.value)}</b>{data.trigger === "pct" ? " (sim)" : ""}</span>
      </div>
    </div>
  );
}

const nodeTypes = { wallet: WalletNode, launch: LaunchNode, sell: SellNodeView };

function edgeToRf(e: GraphEdge, severity: Severity, selected: boolean, bundleNo?: number): Edge {
  // a bundled (spine) edge gets the violet bundle color + a per-bundle index badge (⛓1, ⛓2)
  // so each atomic Jito slot reads as its own group; severity (warn/block) still overrides.
  const base = e.bundleId ? BUNDLE_COLOR : e.kind === "buy" ? BUY_COLOR : ROTATE_COLOR;
  const stroke = SEV_COLOR[severity] || base;
  const dotted = e.kind === "rotate";
  return {
    id: e.id, source: e.source, target: e.target, sourceHandle: e.kind === "rotate" ? "sell" : "buy", targetHandle: "in", selected,
    animated: severity === "block",
    label: `${severity === "block" ? "⛔ " : severity === "warn" ? "⚠ " : ""}${edgeLabel(e)}${e.bundleId ? ` ⛓${bundleNo ?? ""}` : ""}`,
    labelStyle: { fill: severity === "ok" ? "#2a1f08" : "#fff", fontSize: 10, fontWeight: 800 },
    labelBgStyle: { fill: severity === "ok" ? (e.bundleId ? "#efe9ff" : "#fbf9f3") : stroke, stroke, strokeWidth: 1 },
    labelBgPadding: [5, 3] as [number, number], labelBgBorderRadius: 6,
    style: { stroke, strokeWidth: e.bundleId ? 3.2 : e.kind === "buy" ? 2.4 : 1.8, strokeDasharray: dotted || severity === "block" ? "6 4" : undefined },
  };
}

function sellEdge(s: SellNode, severity: Severity): Edge {
  const stroke = SEV_COLOR[severity] || SELL_COLOR;
  return {
    id: `se-${s.id}`, source: s.walletId, target: s.id, sourceHandle: "sell", targetHandle: "in",
    style: { stroke, strokeWidth: 1.8, strokeDasharray: "2 4" }, selectable: false, deletable: false,
  };
}

type Funding = { funded: number; needed: number; live: boolean };

function FlowInner({
  graph, ledgers, update, onLaunchClick, onCreateWallet, validation, funding, undo, redo,
}: {
  graph: FlowGraph;
  ledgers: Map<string, WalletLedger>;
  update: (fn: (draft: FlowGraph) => void) => void;
  onLaunchClick: () => void;
  onCreateWallet: (x: number, y: number) => void;
  validation: Validation;
  funding: Funding;
  undo: () => void;
  redo: () => void;
}) {
  const [selectedEdges, setSelectedEdges] = useState<string[]>([]);
  const [selectedNodes, setSelectedNodes] = useState<string[]>([]);
  const clipboard = useRef<string[]>([]); // copied wallet ids
  const [inspectorId, setInspectorId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; fx: number; fy: number } | null>(null);
  const [connectErr, setConnectErr] = useState("");
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const { screenToFlowPosition, fitView, zoomIn, zoomOut } = useReactFlow();
  const [tool, setTool] = useState<"hand" | "select">("hand"); // default = pan/navigate; toggle to box-select
  const [helpOpen, setHelpOpen] = useState(true);
  // one-time bundling hint (dismissal persisted) — shown only when it's relevant
  const [bundleHint, setBundleHint] = useState(() => { try { return localStorage.getItem("lily-bundle-hint") !== "off"; } catch { return true; } });
  const dismissBundleHint = () => { setBundleHint(false); try { localStorage.setItem("lily-bundle-hint", "off"); } catch { /* */ } };
  const paneRef = useRef<HTMLDivElement | null>(null);
  const addWalletCentered = () => {
    const r = paneRef.current?.getBoundingClientRect();
    const c = screenToFlowPosition({ x: (r?.left ?? 0) + (r?.width ?? 800) / 2, y: (r?.top ?? 0) + (r?.height ?? 500) / 2 });
    onCreateWallet(c.x, c.y);
  };

  const blocks = validation.issues.filter((i) => i.severity === "block").length;
  const warns = validation.issues.filter((i) => i.severity === "warn").length;

  const warn = (msg: string) => { setConnectErr(msg); window.setTimeout(() => setConnectErr(""), 2800); };

  useEffect(() => {
    setNodes((cur) => {
      const pos = new Map(cur.map((n) => [n.id, n.position]));
      const wasSel = new Map(cur.map((n) => [n.id, n.selected])); // preserve selection across rebuilds (see edges effect)
      // The creator/dev wallet IS the launch node — render it as the black DEV box,
      // not a duplicate card.
      const creatorId = resolveDevId(graph);
      const creator = graph.wallets.find((w) => w.id === creatorId);
      const launch: Node = {
        id: LAUNCH_NODE_ID, type: "launch", position: pos.get(LAUNCH_NODE_ID) ?? LAUNCH_POS,
        data: { devLabel: creator?.label ?? "Wallet 1", devBuy: graph.devBuySol, ledger: creatorId ? ledgers.get(creatorId) : undefined } satisfies LaunchNodeData,
      };
      const rotTargets = new Set(graph.edges.filter((e) => e.kind === "rotate").map((e) => e.target));
      const labels = walletLabels(graph);
      const walletNodes: Node[] = graph.wallets.filter((w) => w.id !== creatorId).map((w) => ({
        id: w.id, type: "wallet", position: pos.get(w.id) ?? { x: w.x, y: w.y }, selected: wasSel.get(w.id) ?? false,
        data: { label: w.label, group: w.group, enabled: w.enabled, inRotation: rotTargets.has(w.id), orderLabel: labels.get(w.id), ledger: ledgers.get(w.id) } satisfies WalletNodeData,
      }));
      const sellNodes: Node[] = graph.sells.map((s) => ({
        id: s.id, type: "sell", position: pos.get(s.id) ?? { x: s.x, y: s.y }, selected: wasSel.get(s.id) ?? false,
        data: { value: s.value, pct: s.pct, trigger: s.trigger, severity: validation.sell.get(s.id) ?? "ok" } satisfies SellNodeData,
      }));
      return [launch, ...walletNodes, ...sellNodes];
    });
  }, [graph.wallets, graph.edges, graph.sells, graph.launch.devWalletId, graph.devBuySol, ledgers, validation, setNodes]);

  useEffect(() => {
    // number bundles in spine order so each renders as its own group (⛓1, ⛓2, …)
    const bundleNos = new Map<string, number>();
    let bn = 0;
    for (const e of [...graph.edges].sort((a, b) => a.order - b.order)) if (e.bundleId && !bundleNos.has(e.bundleId)) bundleNos.set(e.bundleId, ++bn);
    setEdges((cur) => {
      // PRESERVE live selection across rebuilds — otherwise a re-render mid box-select
      // wipes the user's multi-selection, so e.g. "select 4 → Bundle" only bundles some.
      const wasSel = new Map(cur.map((e) => [e.id, e.selected]));
      const main = graph.edges.map((e) => edgeToRf(e, validation.edge.get(e.id) ?? "ok", wasSel.get(e.id) ?? (e.id === inspectorId), e.bundleId ? bundleNos.get(e.bundleId) : undefined));
      const sells = graph.sells.map((s) => sellEdge(s, validation.sell.get(s.id) ?? "ok"));
      return [...main, ...sells];
    });
  }, [graph.edges, graph.sells, validation, inspectorId, setEdges]);

  const onConnect = useCallback((c: Connection) => {
    if (!c.source || !c.target) return;
    // the connector you dragged from is the action: green B = buy, red S = rotate (sell into a wallet)
    const kind: EdgeKind = c.sourceHandle === "sell" ? "rotate" : "buy";
    const check = canConnect(graph, c.source, c.target, kind);
    if (!check.ok) return warn(check.reason || "Can't connect those");
    update((d) => {
      const order = d.edges.length ? Math.max(...d.edges.map((e) => e.order)) + 1 : 0;
      d.edges.push(defaultEdge(kind, c.source!, c.target!, order));
    });
  }, [update, graph]);

  // drag a wallet's handle to EMPTY canvas → create a timed sell on that wallet
  const onConnectEnd = useCallback((event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
    if (state.isValid) return; // landed on a node → handled by onConnect
    if (state.fromHandle?.id !== "sell" || !state.fromNode) return;
    // Launch's sell handle sells the DEV/creator wallet's bag (it holds the dev buy)
    const walletId = state.fromNode.id === LAUNCH_NODE_ID
      ? (graph.launch.devWalletId || graph.wallets[0]?.id || "")
      : state.fromNode.id;
    if (!walletId) return warn("No creator wallet to sell — add a wallet first");
    const ok = canSell(graph, walletId);
    if (!ok.ok) return warn(state.fromNode.id === LAUNCH_NODE_ID ? `Creator wallet already has a sell/rotate` : (ok.reason || "Can't add a sell here"));
    const touch = "clientX" in event ? null : event.changedTouches?.[0];
    if (!("clientX" in event) && !touch) return; // touch-cancel with no point
    const pt = "clientX" in event ? { x: event.clientX, y: event.clientY } : { x: touch!.clientX, y: touch!.clientY };
    const p = screenToFlowPosition(pt);
    const s = defaultSell(walletId, p.x, p.y);
    update((d) => d.sells.push(s));
    setInspectorId(s.id);
  }, [update, graph, screenToFlowPosition]);

  const deleteEdge = useCallback((id: string) => {
    update((d) => { d.edges = d.edges.filter((e) => e.id !== id); });
    setInspectorId((cur) => (cur === id ? null : cur));
  }, [update]);
  const deleteSell = useCallback((id: string) => {
    update((d) => { d.sells = d.sells.filter((s) => s.id !== id); });
    setInspectorId((cur) => (cur === id ? null : cur));
  }, [update]);

  const onReconnect = useCallback((oldEdge: Edge, c: Connection) => {
    if (!c.source || !c.target) return;
    const e0 = graph.edges.find((x) => x.id === oldEdge.id);
    if (!e0) return;
    const check = canConnect({ ...graph, edges: graph.edges.filter((x) => x.id !== oldEdge.id) }, c.source, c.target, e0.kind);
    if (!check.ok) return warn(check.reason || "Can't move it there");
    // Reconnecting restructures the chain — drop any bundle membership so a moved edge
    // can't stay in a bundle it's no longer contiguous/on-spine with (would become an
    // illegal off-spine bundle).
    update((d) => { const e = d.edges.find((x) => x.id === oldEdge.id); if (e) { e.source = c.source!; e.target = c.target!; delete e.bundleId; } });
  }, [update, graph]);

  const onNodeDragStop = useCallback((_: unknown, node: Node) => {
    if (node.id === LAUNCH_NODE_ID) return;
    update((d) => {
      const w = d.wallets.find((x) => x.id === node.id);
      if (w) { w.x = node.position.x; w.y = node.position.y; return; }
      const s = d.sells.find((x) => x.id === node.id);
      if (s) { s.x = node.position.x; s.y = node.position.y; }
    });
  }, [update]);

  const onSelectionChange = useCallback((p: OnSelectionChangeParams) => {
    setSelectedEdges(p.edges.map((e) => e.id));
    setSelectedNodes(p.nodes.map((n) => n.id).filter((id) => id !== LAUNCH_NODE_ID));
  }, []);

  // SINGLE source of truth for "can this selection be bundled" — used by BOTH the button
  // (proactive reason) and the click (no silent no-op). Consecutiveness is checked by
  // SPINE POSITION, not raw `order` (which gets gaps after deletes → would wrongly reject
  // a topologically-contiguous spine).
  const bundleSel = useMemo(() => {
    const es = selectedEdges.map((id) => graph.edges.find((e) => e.id === id)).filter(Boolean) as GraphEdge[];
    if (es.length < 2) return { ok: false, reason: "Select 2+ main-spine buys to bundle them into one Jito slot", ids: [] as string[] };
    if (es.some((e) => e.kind !== "buy")) return { ok: false, reason: "Only buys can be bundled — not rotates or sells", ids: [] as string[] };
    const spineOrder = [...spineEdgeIds(graph)]; // Set preserves spine (launch→…) insertion order
    const posOf = new Map(spineOrder.map((id, i) => [id, i]));
    if (es.some((e) => !posOf.has(e.id))) return { ok: false, reason: "Only main-spine buys can be Jito-bundled (sub-branch buys run separately)", ids: [] as string[] };
    const pos = es.map((e) => posOf.get(e.id)!).sort((a, b) => a - b);
    if (!pos.every((v, k) => k === 0 || v === pos[k - 1] + 1)) return { ok: false, reason: "Bundle only consecutive spine steps", ids: [] as string[] };
    return { ok: true, reason: es.length > 5 ? `Bundle ${es.length} buys (over 5/slot — auto-splits)` : `Bundle ${es.length} buys into one slot`, ids: es.map((e) => e.id) };
  }, [selectedEdges, graph]);

  function bundleSelected() {
    if (!bundleSel.ok) return warn(bundleSel.reason);
    const bid = `bundle-${Math.min(...bundleSel.ids.map((id) => graph.edges.find((e) => e.id === id)!.order))}`;
    update((d) => d.edges.forEach((e) => { if (bundleSel.ids.includes(e.id)) e.bundleId = bid; }));
  }
  // Ungroup the WHOLE bundle of any selected member (never split a bundleId across a gap).
  const ungroup = () => update((d) => {
    const bids = new Set(d.edges.filter((e) => selectedEdges.includes(e.id) && e.bundleId).map((e) => e.bundleId));
    d.edges.forEach((e) => { if (e.bundleId && bids.has(e.bundleId)) delete e.bundleId; });
  });

  // delete everything selected: wallet cards (+ their edges & sells), sell cards, and edges
  const deleteSelection = useCallback(() => {
    const wIds = new Set(selectedNodes.filter((id) => graph.wallets.some((w) => w.id === id)));
    const sIds = new Set(selectedNodes.filter((id) => graph.sells.some((s) => s.id === id)));
    const eIds = new Set(selectedEdges);
    if (!wIds.size && !sIds.size && !eIds.size) return;
    update((d) => {
      d.wallets = d.wallets.filter((w) => !wIds.has(w.id));
      d.edges = d.edges.filter((e) => !eIds.has(e.id) && !wIds.has(e.source) && !wIds.has(e.target));
      d.sells = d.sells.filter((s) => !sIds.has(s.id) && !wIds.has(s.walletId));
    });
    setSelectedEdges([]); setSelectedNodes([]); setInspectorId(null);
  }, [selectedNodes, selectedEdges, graph, update]);

  // copy selected wallets → paste as fresh wallets (new ids), offset, no edges
  const copySelection = useCallback(() => { clipboard.current = selectedNodes.filter((id) => graph.wallets.some((w) => w.id === id)); }, [selectedNodes, graph]);
  const pasteSelection = useCallback(() => {
    const src = clipboard.current.map((id) => graph.wallets.find((w) => w.id === id)).filter(Boolean) as FlowGraph["wallets"];
    if (!src.length) return;
    update((d) => { for (const w of src) d.wallets.push({ ...w, id: uid("w"), label: `${w.label} copy`, x: (w.x ?? 0) + 40, y: (w.y ?? 0) + 40 }); });
  }, [graph, update]);
  const selectAll = useCallback(() => {
    setNodes((ns) => ns.map((n) => (n.id === LAUNCH_NODE_ID ? n : { ...n, selected: true })));
    setEdges((es) => es.map((e) => ({ ...e, selected: true })));
    // update the mirror state synchronously too, so an immediate Del/Bundle isn't a race
    setSelectedNodes(graph.wallets.filter((w) => w.id !== LAUNCH_NODE_ID).map((w) => w.id).concat(graph.sells.map((s) => s.id)));
    setSelectedEdges(graph.edges.map((e) => e.id));
  }, [setNodes, setEdges, graph]);

  const del = deleteSelection;

  // Figma-style keyboard shortcuts (ignored while typing in a field)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      const meta = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelection(); }
      else if (meta && k === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (meta && k === "y") { e.preventDefault(); redo(); }
      else if (meta && k === "a") { e.preventDefault(); selectAll(); }
      else if (meta && k === "c") copySelection();
      else if (meta && k === "v") { e.preventDefault(); pasteSelection(); }
      else if (meta && k === "d") { e.preventDefault(); copySelection(); pasteSelection(); } // duplicate in place
      else if (!meta && k === "h") setTool("hand");   // Figma-style: H = hand/pan
      else if (!meta && k === "v") setTool("select"); // V = move/select
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deleteSelection, copySelection, pasteSelection, selectAll, undo, redo]);

  const selEdge = inspectorId ? graph.edges.find((e) => e.id === inspectorId) ?? null : null;
  const selSell = inspectorId ? graph.sells.find((s) => s.id === inspectorId) ?? null : null;
  // Canonical bundle numbering (first-seen by order, keyed by bundleId) — the SAME scheme
  // the edge ⛓ badges use, so the toolbar chips and the canvas always agree.
  const bundleNos = (() => { const m = new Map<string, number>(); let n = 0; for (const e of [...graph.edges].sort((a, b) => a.order - b.order)) if (e.bundleId && !m.has(e.bundleId)) m.set(e.bundleId, ++n); return m; })();

  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-head">
        <h2>Playground · {graph.edges.length} steps{blocks ? ` · ${blocks} blocked` : warns ? ` · ${warns} warnings` : graph.edges.length ? " · valid" : ""}</h2>
        <div className="row">
          {funding.live && (
            <span className={`live-tag ${funding.funded + 1e-9 >= funding.needed ? "on" : ""}`}
              title="SOL in wallets / SOL this flow needs to run"
              style={funding.funded + 1e-9 >= funding.needed ? {} : { color: "#9a7b34", background: "rgba(217,162,74,0.16)" }}>
              {funding.funded.toFixed(2)}/{funding.needed.toFixed(2)} SOL
            </span>
          )}
          {blocks > 0 && <span className="live-tag off">⛔ {blocks}</span>}
          {blocks === 0 && warns > 0 && <span className="live-tag" style={{ color: "#9a7b34", background: "rgba(217,162,74,0.16)" }}>⚠ {warns}</span>}
          {graph.edges.length > 0 && blocks === 0 && warns === 0 && <span className="live-tag on">✓ valid</span>}
          {validation.bundles.filter((b, i, arr) => arr.findIndex((x) => x.bundleId === b.bundleId) === i).map((b) => {
            const reserved = 1 + (b.isLaunch && (graph.devBuySol || 0) > 0 ? 1 : 0); // create + dev buy
            const maxBuyers = (b.limit - reserved) * 2; // 2 buyers per tx
            const full = b.txCount >= b.limit;
            return (
              <span key={b.bundleId} className="live-tag"
                title={`Jito bundle — ${b.txCount}/${b.limit} transactions used (create${b.isLaunch && (graph.devBuySol || 0) > 0 ? " + dev buy" : ""} + ${b.buyers} buyers, batched 2/tx). Max ${maxBuyers} buyers per bundle.${b.atomic ? "" : " OVER the 5-tx limit — remove buyers."}`}
                style={{ color: !b.atomic ? "#c2410c" : full ? "#9a7b34" : "#6b46c1", background: !b.atomic ? "rgba(217,162,74,0.18)" : "rgba(139,92,246,0.14)" }}>
                ⛓{bundleNos.get(b.bundleId) ?? "?"} · {b.txCount}/{b.limit} tx{!b.atomic ? " ⚠ over" : full ? " · MAX" : ""}
              </span>
            );
          })}
          <button className="btn btn-sm btn-gold" disabled={!bundleSel.ok} title={bundleSel.reason} onClick={bundleSelected}><Boxes size={12} /> Bundle{selectedEdges.length >= 2 && bundleSel.ok ? ` ${selectedEdges.length}` : ""}</button>
          <button className="btn btn-sm btn-ghost" disabled={!selectedEdges.length} title="Ungroup selected edges from their bundle" onClick={ungroup}><Ungroup size={12} /></button>
          <button className="btn btn-sm btn-danger btn-ghost" disabled={!selectedEdges.length && !selectedNodes.length} title="Delete selected (Del)" onClick={del}><Trash2 size={12} /></button>
        </div>
      </div>
      <div ref={paneRef} style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <ReactFlow
          nodes={nodes} edges={edges} nodeTypes={nodeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
          onConnect={onConnect} onConnectEnd={onConnectEnd} onReconnect={onReconnect}
          onNodeDragStop={onNodeDragStop} onSelectionChange={onSelectionChange}
          onEdgeClick={(_, edge) => setInspectorId(edge.id)}
          onNodeClick={(_, node) => {
            if (node.id === LAUNCH_NODE_ID) onLaunchClick();
            else if (node.type === "sell") setInspectorId(node.id);
            else {
              // clicking a wallet card = clicking its incoming buy tag → open that edge's inspector
              const inEdge = graph.edges.find((e) => e.kind === "buy" && e.target === node.id) ?? graph.edges.find((e) => e.target === node.id);
              setInspectorId(inEdge ? inEdge.id : null);
            }
          }}
          onPaneClick={() => { setInspectorId(null); setMenu(null); }}
          onMoveStart={() => setMenu(null)}
          onPaneContextMenu={(e) => {
            e.preventDefault();
            const me = e as MouseEvent;
            const p = screenToFlowPosition({ x: me.clientX, y: me.clientY });
            setMenu({ x: me.clientX, y: me.clientY, fx: p.x, fy: p.y });
          }}
          fitView minZoom={0.3} maxZoom={2.5} nodeDragThreshold={1} elevateNodesOnSelect
          panOnScroll selectionMode={SelectionMode.Partial} deleteKeyCode={null}
          panOnDrag={tool === "hand" ? true : [1]} selectionOnDrag={tool === "select"}
          className={tool === "hand" ? "tool-hand" : "tool-select"}
          proOptions={{ hideAttribution: true }} defaultEdgeOptions={{ type: "smoothstep" }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(40,30,15,0.14)" />
          <MiniMap pannable zoomable nodeColor={(n) => (n.id === LAUNCH_NODE_ID ? "#1a140a" : n.type === "sell" ? "#d9544a" : "#25a06a")} nodeStrokeWidth={2} maskColor="rgba(40,30,15,0.06)" />
        </ReactFlow>

        {/* left tool rail — default Hand (pan); toggle Select (box-select) */}
        <div className="pg-tools" role="toolbar" aria-label="Canvas tools">
          <button className={tool === "hand" ? "on" : ""} title="Hand — pan the canvas (H)" aria-label="Hand tool" onClick={() => setTool("hand")}><Hand size={16} /></button>
          <button className={tool === "select" ? "on" : ""} title="Select — drag to box-select (V)" aria-label="Select tool" onClick={() => setTool("select")}><MousePointer2 size={16} /></button>
          <div className="pg-tools-sep" />
          <button title="Add wallet" aria-label="Add wallet" onClick={addWalletCentered}><Plus size={16} /></button>
          <div className="pg-tools-sep" />
          <button title="Zoom in" aria-label="Zoom in" onClick={() => zoomIn({ duration: 150 })}><ZoomIn size={16} /></button>
          <button title="Zoom out" aria-label="Zoom out" onClick={() => zoomOut({ duration: 150 })}><ZoomOut size={16} /></button>
          <button title="Fit to view" aria-label="Fit to view" onClick={() => fitView({ duration: 300, padding: 0.2 })}><Maximize size={16} /></button>
        </div>

        {menu && (
          <>
            <div className="pg-ctx-backdrop" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
            <div className="pg-ctx-menu" style={{ left: menu.x, top: menu.y }}>
              {bundleSel.ok && <button onClick={() => { bundleSelected(); setMenu(null); }}><Boxes size={13} /> Bundle these {selectedEdges.length}</button>}
              {selectedEdges.some((id) => graph.edges.find((e) => e.id === id)?.bundleId) && <button onClick={() => { ungroup(); setMenu(null); }}><Ungroup size={13} /> Ungroup</button>}
              <button onClick={() => { onCreateWallet(menu.fx, menu.fy); setMenu(null); }}><Plus size={13} /> Create wallet</button>
            </div>
          </>
        )}
        {connectErr && <div className="connect-toast">⛔ {connectErr}</div>}
        {bundleHint && graph.edges.filter((e) => e.kind === "buy").length >= 2 && validation.bundles.length === 0 && (
          <div style={{ position: "absolute", top: 10, left: "50%", transform: "translateX(-50%)", zIndex: 6, display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderRadius: 8, fontSize: 12, fontWeight: 600, color: "#3b2f0c", background: "rgba(139,92,246,0.12)", border: "1px solid rgba(139,92,246,0.35)" }}>
            <Boxes size={13} /> Tip: press <b>V</b> to Select, drag a box over consecutive buys, then <b>Bundle</b> them into one Jito slot.
            <button className="icon-btn xs" title="Got it" aria-label="Dismiss tip" onClick={dismissBundleHint}><X size={12} /></button>
          </div>
        )}
        {selEdge && <EdgeInspector edge={selEdge} graph={graph} update={update} messages={validation.edgeMsg.get(selEdge.id) ?? []} onClose={() => setInspectorId(null)} onDelete={() => deleteEdge(selEdge.id)} />}
        {selSell && <SellInspector sell={selSell} graph={graph} update={update} messages={validation.sellMsg.get(selSell.id) ?? []} onClose={() => setInspectorId(null)} onDelete={() => deleteSell(selSell.id)} />}
        {helpOpen ? (
          <div className="pg-help">
            <div className="pg-help-head">
              <span>Quick guide</span>
              <button className="icon-btn xs" title="Minimize" aria-label="Minimize help" onClick={() => setHelpOpen(false)}><Minus size={13} /></button>
            </div>
            <div className="pg-help-body">
              <p><b>Tools</b> — <b>Hand (H)</b> drag to pan · <b>Select (V)</b> drag to box-select.</p>
              <p><b>Build</b> — drag a handle <b>Launch → wallet</b>, then <b>wallet → wallet</b> to chain; drag to <b>empty space</b> for a sell.</p>
              <p><b>Edit</b> — <b>Del</b> remove · <b>⌘Z</b> undo · <b>⌘C/⌘V</b> copy/paste · <b>⌘D</b> duplicate.</p>
              <p><b>Navigate</b> — scroll or space-drag to pan · pinch or ⌘-scroll to zoom.</p>
            </div>
          </div>
        ) : (
          <button className="pg-help-fab" title="Open quick guide" onClick={() => setHelpOpen(true)}><HelpCircle size={15} /> Help</button>
        )}
        <div className="pg-legend">
          <span><i style={{ background: BUY_COLOR }} /> buy</span>
          <span><i className="dash" style={{ background: ROTATE_COLOR }} /> rotate</span>
          <span><i className="dash" style={{ background: SELL_COLOR }} /> sell</span>
          <span><i style={{ background: BUNDLE_COLOR }} /> ⛓ bundle (spine only)</span>
        </div>
      </div>
    </div>
  );
}

export function Playground(props: {
  graph: FlowGraph;
  ledgers: Map<string, WalletLedger>;
  update: (fn: (draft: FlowGraph) => void) => void;
  onLaunchClick: () => void;
  onCreateWallet: (x: number, y: number) => void;
  validation: Validation;
  funding: Funding;
  undo: () => void;
  redo: () => void;
}) {
  return (
    <ReactFlowProvider>
      <FlowInner {...props} />
    </ReactFlowProvider>
  );
}

function EdgeInspector({
  edge, graph, update, messages, onClose, onDelete,
}: {
  edge: GraphEdge;
  graph: FlowGraph;
  update: (fn: (draft: FlowGraph) => void) => void;
  messages: string[];
  onClose: () => void;
  onDelete: () => void;
}) {
  const patch = (fn: (e: GraphEdge) => void) => update((d) => { const e = d.edges.find((x) => x.id === edge.id); if (e) fn(e); });
  const name = (id: string) => (id === LAUNCH_NODE_ID ? "Launch" : graph.wallets.find((w) => w.id === id)?.label ?? id);
  return (
    <div className="pg-inspector panel">
      <div className="panel-head">
        <h2>{edge.kind === "buy" ? "Buy" : "Rotate"} · {name(edge.source)} → {name(edge.target)}</h2>
        <button className="icon-btn" title="Close" onClick={onClose}><X size={15} /></button>
      </div>
      <div className="panel-body">
        {messages.length > 0 && <div className="edge-issues">{messages.map((m, i) => <div key={i}>⛔ {m}</div>)}</div>}
        {edge.kind === "buy" ? (
          <div className="row">
            <div style={{ flex: 1 }}>
              <label className="lbl">Buy amount (SOL)</label>
              <input className="field" type="number" min="0" step="0.01" value={edge.sol} onChange={(e) => patch((x) => { x.sol = Math.max(0, Number(e.target.value) || 0); })} />
            </div>
            <div style={{ flex: 1 }}>
              <label className="lbl">{edge.bundleId ? "Wait (bundled)" : "Wait (seconds)"}</label>
              <input className="field" type="number" min="0" step="1" disabled={!!edge.bundleId} title={edge.bundleId ? "Bundled buys fire together in one slot" : "Seconds to wait before this buy fires"} value={edge.bundleId ? 0 : edge.waitSec ?? 2} onChange={(e) => patch((x) => { x.waitSec = Math.max(0, Number(e.target.value) || 0); })} />
            </div>
          </div>
        ) : (
          <div className="small muted" style={{ lineHeight: 1.5 }}>
            <b style={{ color: ROTATE_COLOR }}>Rotate (instant)</b> — {name(edge.source)} sells its full position, the SOL is swept to {name(edge.target)}, and {name(edge.target)} buys back immediately. No settings.
          </div>
        )}
        <div className="row" style={{ marginTop: 8, justifyContent: "space-between" }}>
          <span className="small muted">drag a line end to move it</span>
          <button className="btn btn-sm btn-danger btn-ghost" onClick={onDelete}><Trash2 size={12} /> Delete</button>
        </div>
      </div>
    </div>
  );
}

function SellInspector({
  sell, graph, update, messages, onClose, onDelete,
}: {
  sell: SellNode;
  graph: FlowGraph;
  update: (fn: (draft: FlowGraph) => void) => void;
  messages: string[];
  onClose: () => void;
  onDelete: () => void;
}) {
  const patch = (fn: (s: SellNode) => void) => update((d) => { const s = d.sells.find((x) => x.id === sell.id); if (s) fn(s); });
  const wallet = graph.wallets.find((w) => w.id === sell.walletId)?.label ?? "wallet";
  return (
    <div className="pg-inspector panel">
      <div className="panel-head">
        <h2>Sell · {wallet}</h2>
        <button className="icon-btn" title="Close" onClick={onClose}><X size={15} /></button>
      </div>
      <div className="panel-body">
        {messages.length > 0 && <div className="edge-issues">{messages.map((m, i) => <div key={i}>⛔ {m}</div>)}</div>}
        <label className="lbl">When to sell</label>
        <select className="field" style={{ marginTop: 6 }} value={sell.trigger}
          onChange={(e) => patch((s) => { const t = e.target.value as SellTrigger; s.trigger = t; s.value = t === "pct" ? Math.max(1, s.value || 100) : t === "time" ? Math.max(0, s.value || 30) : 0; })}>
          <option value="now">Immediately (after the buy flow)</option>
          <option value="time">After a delay</option>
          <option value="pct">At a gain target</option>
        </select>
        <div className="row" style={{ marginTop: 6 }}>
          {sell.trigger !== "now" && (
            <div style={{ flex: 1 }}>
              <label className="lbl">{sell.trigger === "pct" ? "Gain target (%)" : "Delay (seconds)"}</label>
              <input className="field" type="number" min={sell.trigger === "pct" ? 1 : 0} step={sell.trigger === "pct" ? 50 : 5} value={sell.value}
                onChange={(e) => patch((s) => { s.value = Math.max(0, Number(e.target.value) || 0); })} />
            </div>
          )}
          <div style={{ flex: 1 }}>
            <label className="lbl">Sell % of holdings</label>
            <input className="field" type="number" min="1" max="100" step="5" value={sell.pct} onChange={(e) => patch((s) => { s.pct = Math.max(0, Math.min(100, Number(e.target.value) || 0)); })} />
          </div>
        </div>
        {sell.trigger === "pct" && <div className="small muted" style={{ marginTop: 6 }}>⚠ Gain-target sells are <b>sim-only</b> — they shape the chart preview but need real market volume to fire, so live execution skips them.</div>}
        <div className="row" style={{ marginTop: 8, justifyContent: "flex-end" }}>
          <button className="btn btn-sm btn-danger btn-ghost" onClick={onDelete}><Trash2 size={12} /> Delete sell</button>
        </div>
      </div>
    </div>
  );
}

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return n.toFixed(0);
}
