import { useEffect, useMemo, useRef, useState } from "react";
import { Download, RotateCcw, Rocket, Upload, Undo2, Redo2 } from "lucide-react";
import { SimChartPanel } from "@/components/SimChartPanel";
import { Playground } from "@/components/Playground";
import { WalletsButton } from "@/components/WalletsButton";
import { LaunchPanel } from "@/components/LaunchPanel";
import { IntroModal } from "@/components/IntroModal";
import { LiveTape } from "@/components/LiveTape";
import { uid, type WalletLedger } from "@/lib/choreography";
import { makeSampleGraph, normalizeLoadedGraph, runGraph, type FlowGraph } from "@/lib/graph";
import { fetchFeeSchedule, type FeeSchedule } from "@/lib/pumpFees";
import { useBackend } from "@/lib/useBackend";
import { validateGraph } from "@/lib/validate";
import { walletFundNeeds } from "@/lib/fundNeeds";

// Two pages by URL: BASE = Demo (off-chain, deploys to domain); BASE+"alpha" =
// real execution (local only — alpha is gated off in the production build).
const BASE = import.meta.env.BASE_URL;
function routeMode(): "demo" | "alpha" {
  if (!import.meta.env.DEV) return "demo";
  const rel = window.location.pathname.slice(BASE.length).replace(/^\/+/, "");
  return rel.startsWith("alpha") ? "alpha" : "demo";
}

export function App() {
  const [graph, setGraph] = useState<FlowGraph>(() => makeSampleGraph());
  const [rightTab, setRightTab] = useState<"playground" | "launch">("playground");
  const fileRef = useRef<HTMLInputElement | null>(null);

  // undo/redo history (user edits via `update` snapshot; background effects use setGraph directly)
  const histPast = useRef<FlowGraph[]>([]);
  const histFuture = useRef<FlowGraph[]>([]);
  const update = (fn: (draft: FlowGraph) => void) =>
    setGraph((prev) => {
      const next = structuredClone(prev);
      fn(next);
      if (histPast.current[histPast.current.length - 1] !== prev) { // dedupe StrictMode double-invoke
        histPast.current.push(prev);
        if (histPast.current.length > 80) histPast.current.shift();
        histFuture.current = [];
      }
      return next;
    });
  // Read the LATEST committed state via the functional updater (not a stale `graph`
  // closure) so rapid ⌘Z/⌘Y and background edits can't corrupt the history stack.
  const undo = () => { const prev = histPast.current.pop(); if (prev === undefined) return; setGraph((cur) => { histFuture.current.push(cur); return prev; }); };
  const redo = () => { const nxt = histFuture.current.pop(); if (nxt === undefined) return; setGraph((cur) => { histPast.current.push(cur); return nxt; }); };

  const backend = useBackend(update);

  // DEMO = everything off-chain (the public deploy). ALPHA = real on-chain (local dev only).
  // Alpha is gated behind import.meta.env.DEV so the public bundle is demo-only.
  const [mode, setMode] = useState<"demo" | "alpha">(routeMode);
  // navigate between the two pages (distinct URLs) without a full reload
  const goMode = (m: "demo" | "alpha") => {
    window.history.pushState({}, "", m === "alpha" ? `${BASE}alpha` : BASE);
    setMode(m);
  };
  useEffect(() => {
    const onPop = () => setMode(routeMode());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // import.meta.env.DEV FIRST so prod folds `false && …` → false statically and the
  // whole alpha/execution surface tree-shakes out of the public (demo) bundle.
  const live = import.meta.env.DEV && mode === "alpha" && backend.online === true;

  // right-click → "Create wallet" at the cursor (real wallet in alpha, sim wallet in demo)
  const createWalletAt = (x: number, y: number) => {
    if (live) { void backend.createReal(1, { x, y }); return; }
    update((d) => { const i = d.wallets.length; d.wallets.push({ id: uid("w"), label: `Wallet ${i + 1}`, group: "core", fundingSol: 1, enabled: true, x, y }); });
  };

  // SOL price is ALWAYS the live price (read-only) — refreshed on load + every 60s
  useEffect(() => {
    let alive = true;
    const apply = () => import("@/lib/solPrice").then(({ fetchSolUsd }) => fetchSolUsd().then((v) => {
      if (alive && v) setGraph((d) => (d.solUsd === v ? d : { ...d, solUsd: v })); // bypass undo history
    }));
    apply();
    const t = setInterval(apply, 60_000);
    return () => { alive = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live, on-chain fee tiers for the sim (alpha only — needs the local backend). In
  // the demo build the fetch returns null and the sim falls back to the genesis tier.
  const [feeSchedule, setFeeSchedule] = useState<FeeSchedule | null>(null);
  useEffect(() => {
    if (!import.meta.env.DEV || mode !== "alpha") return;
    let alive = true;
    void fetchFeeSchedule().then((s) => { if (alive) setFeeSchedule(s); });
    return () => { alive = false; };
  }, [mode]);

  // On the Alpha page, load the REAL backend wallets (replace the demo/sim sample)
  // so what you see + copy are real keypairs/addresses, not placeholders.
  const alphaSyncedRef = useRef(false);
  useEffect(() => {
    if (mode !== "alpha") { alphaSyncedRef.current = false; return; }
    if (backend.online && !alphaSyncedRef.current && graph.wallets.some((w) => !w.publicKey)) {
      alphaSyncedRef.current = true;
      void backend.syncFromBackend();
    }
  }, [mode, backend, graph.wallets]);

  // Auto-fill each wallet's Fund SOL from the playground: the SOL it buys with +
  // (dev buy if it's the creator) + a gas buffer. Re-runs whenever the flow changes
  // so the fund amounts always track the buys/sells you've drawn.
  useEffect(() => {
    setGraph((prev) => {
      const needs = walletFundNeeds(prev); // SAME formula the dry-run audit uses
      let changed = false;
      const wallets = prev.wallets.map((w) => {
        const need = Math.round((needs.get(w.id) ?? 0) * 1000) / 1000; // ALWAYS auto-track the need
        if (Math.abs((w.fundingSol ?? 0) - need) > 1e-9) { changed = true; return { ...w, fundingSol: need }; }
        return w;
      });
      return changed ? { ...prev, wallets } : prev;
    });
  }, [graph.edges, graph.devBuySol, graph.launch.devWalletId, graph.launch.priorityFee, graph.wallets.length]);

  const sim = useMemo(() => runGraph(graph, feeSchedule), [graph, feeSchedule]);
  const validation = useMemo(() => validateGraph(graph), [graph]);
  const blocks = validation.issues.filter((i) => i.severity === "block").length;

  // live funding meter: SOL sitting in the wallets vs SOL the flow needs to run
  const funding = useMemo(() => {
    const needs = walletFundNeeds(graph); // per-wallet, matches the audit
    const needed = [...needs.values()].reduce((s, v) => s + v, 0);
    // progress = how much of each wallet's need is actually on-chain (capped at its need)
    const funded = live ? [...needs.entries()].reduce((s, [id, need]) => s + Math.min(need, backend.balances.get(id)?.sol ?? 0), 0) : 0;
    return { funded, needed, live };
  }, [graph, live, backend.balances]);
  const ledgers = useMemo(() => {
    const m = new Map<string, WalletLedger>();
    for (const l of sim.ledgers) m.set(l.walletId, l);
    return m;
  }, [sim]);

  function save() {
    const blob = new Blob([JSON.stringify(graph, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${graph.name.replace(/\s+/g, "-").toLowerCase() || "score"}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  // Replace the whole graph (load/reset) — clear undo history so ⌘Z can't jump back to
  // the previous, now-discarded graph.
  const replaceGraph = (g: FlowGraph) => { histPast.current = []; histFuture.current = []; setGraph(g); };

  function load(file: File) {
    file.text().then((t) => {
      try {
        replaceGraph(normalizeLoadedGraph(JSON.parse(t), graph.solUsd));
      } catch { alert("That file isn't a valid Lily score."); }
    }).catch(() => alert("Couldn't read that file."));
  }

  return (
    <div className="app2">
      <IntroModal />
      <div className="topbar2 panel">
        <div className="brand">
          <img src={`${import.meta.env.BASE_URL}assets/lily-launcher-logo.png`} alt="Lily" />
          <div>
            <strong>Lily Algo Launcher</strong>
            <span>Choreograph the chart</span>
          </div>
          {!live ? (
            <span className="sim-badge" title="Demo — everything is off-chain. No real funds, wallets, or private keys.">DEMO · off-chain</span>
          ) : (
            <span className="sim-badge alpha" title="Alpha — REAL on-chain execution with real SOL.">ALPHA · live</span>
          )}
        </div>

        <div className="analysis">
          <Stat v={fmtUsd(sim.marketCapUsd)} l="Market cap" />
          <Stat v={sim.finalState.complete ? "🎓 100%" : `${sim.bondingProgress.toFixed(1)}%`} l={sim.finalState.complete ? "Graduated" : "Bonding"} />
          <Stat v={`${sim.totalSolIn.toFixed(2)}`} l="SOL in" />
          <Stat v={`${sim.totalSolOut.toFixed(2)}`} l="SOL out" />
          <Stat v={`${graph.edges.length}`} l="Steps" />
          <Stat v={blocks > 0 ? `⛔ ${blocks}` : graph.edges.length ? "✓" : "—"} l={blocks > 0 ? "Blocked" : "Valid"} warn={blocks > 0} />
        </div>

        <div className="topbar-actions">
          {import.meta.env.DEV && (
            <div className="mode-toggle" title="Demo (/) = off-chain sim · Alpha (/alpha) = real on-chain">
              <button className={mode === "demo" ? "on" : ""} onClick={() => goMode("demo")}>Demo</button>
              <button className={mode === "alpha" ? "on alpha" : ""} onClick={() => goMode("alpha")}>Alpha</button>
            </div>
          )}
          <input className="field" style={{ width: 170 }} value={graph.name}
            onChange={(e) => update((d) => { d.name = e.target.value; })} />
          <WalletsButton graph={graph} ledgers={ledgers} update={update} backend={backend} live={live} />
          <button className="btn btn-sm btn-ink" onClick={() => setRightTab("launch")}><Rocket size={12} /> {live ? "Launch" : "Token setup"}</button>
          <button className="btn btn-sm btn-ghost" title="Undo (⌘Z)" onClick={undo}><Undo2 size={12} /></button>
          <button className="btn btn-sm btn-ghost" title="Redo (⌘⇧Z)" onClick={redo}><Redo2 size={12} /></button>
          <button className="btn btn-sm" onClick={save}><Download size={12} /> Save</button>
          <button className="btn btn-sm" onClick={() => fileRef.current?.click()}><Upload size={12} /> Load</button>
          <button className="btn btn-sm btn-ghost" title="Reset to sample" onClick={() => replaceGraph(makeSampleGraph())}><RotateCcw size={12} /></button>
          <input ref={fileRef} type="file" accept="application/json" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) load(f); e.target.value = ""; }} />
        </div>
      </div>

      <div className="main2">
        <div className="panel chart-panel">
          <div className="panel-head">
            <h2 title="A modeled preview of the pre-bond bonding curve — approximate, not a guarantee of on-chain fills.">Simulated chart <span className="small muted" style={{ fontWeight: 500 }}>· approximate</span></h2>
            <div className="row small">
              <label className="lbl" style={{ margin: 0 }}>dev buy (SOL)</label>
              <input className="field" style={{ width: 60 }} type="number" min="0" step="0.1" value={graph.devBuySol}
                onChange={(e) => update((d) => { d.devBuySol = Math.max(0, Number(e.target.value) || 0); })} />
              <span className="small muted" title="Live SOL price">SOL ${graph.solUsd.toFixed(2)}</span>
            </div>
          </div>
          <div className="chart-wrap">
            <SimChartPanel candles={sim.candles} markers={sim.markers} solUsd={graph.solUsd} title="" />
          </div>
          <LiveTape prints={sim.prints} />
        </div>

        <div className="rightcol">
          <div className="pg-tabs">
            <button className={rightTab === "playground" ? "on" : ""} onClick={() => setRightTab("playground")}>Playground</button>
            <button className={rightTab === "launch" ? "on" : ""} onClick={() => setRightTab("launch")}>Launch</button>
          </div>
          {rightTab === "playground" ? (
            <Playground graph={graph} ledgers={ledgers} update={update} onLaunchClick={() => setRightTab("launch")} onCreateWallet={createWalletAt} validation={validation} funding={funding} undo={undo} redo={redo} />
          ) : (
            <div className="panel launch-wrap"><LaunchPanel graph={graph} update={update} validation={validation} live={live} /></div>
          )}
        </div>
      </div>
    </div>
  );
}

function Stat({ v, l, warn }: { v: string; l: string; warn?: boolean }) {
  return (
    <div className={`astat ${warn ? "warn" : ""}`}>
      <div className="v">{v}</div>
      <div className="l">{l}</div>
    </div>
  );
}

function fmtUsd(n: number): string {
  if (!Number.isFinite(n)) return "$0";
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}
