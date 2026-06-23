import { useState } from "react";
import { Boxes, LineChart, Target, Wand2, X } from "lucide-react";

const SEEN_KEY = "lily-intro-seen-v1";

export function IntroModal() {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(SEEN_KEY) !== "1"; } catch { return true; }
  });
  if (!open) return null;
  const close = () => {
    try { localStorage.setItem(SEEN_KEY, "1"); } catch { /* ignore */ }
    setOpen(false);
  };

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div className="modal panel intro-modal" onMouseDown={(e) => e.stopPropagation()}>
        <button className="icon-btn intro-x" onClick={close}><X size={16} /></button>
        <div className="intro-body">
          <img className="intro-logo" src={`${import.meta.env.BASE_URL}assets/lily-launcher-logo.png`} alt="Lily" />
          <h1>Design your pump.fun launch — before you launch it.</h1>
          <p className="intro-lede">
            Lily Algo Launcher lets you choreograph an entire orchestra of wallets — buys, rotations,
            bundles and per-wallet exit plans — and watch exactly how they’d shape your coin’s chart,
            live, as you build the flow.
          </p>

          <div className="intro-bullets">
            <div><Wand2 size={16} /> <span>Wire wallets into one clean launch flow — buys & rotations</span></div>
            <div><Boxes size={16} /> <span>Group transactions into bundles that land in the same block</span></div>
            <div><Target size={16} /> <span>Give every wallet an exit: ladder, dump, or take-profit at 2× / 5×</span></div>
            <div><LineChart size={16} /> <span>A pump.fun bonding-curve chart updates in real time as you tweak</span></div>
          </div>

          <div className="intro-note">
            <strong>Heads up:</strong> the chart and every number model the <strong>pre-bond bonding curve only</strong>
            {" "}— pump.fun’s bonding phase, up to graduation (~$30k market cap). What happens <em>after</em> a coin
            bonds (graduates to an AMM) isn’t shown here.
          </div>

          <button className="btn btn-ink intro-cta" onClick={close}>Start designing →</button>
        </div>
      </div>
    </div>
  );
}
