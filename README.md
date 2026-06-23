<div align="center">

# Lily Algo Launcher

**A visual, node-based studio for designing and executing multi-wallet pump.fun launch strategies — with a 100% on-chain-accurate bonding-curve simulator.**

Design a launch the way you'd wire a flow in Figma: drop wallets on a canvas, connect buys, rotations, and timed sells, watch a live bonding-curve chart update as you build, then execute the exact choreography on-chain.

</div>

---

## Table of contents

- [Overview](#overview)
- [Two modes: Demo and Alpha](#two-modes-demo-and-alpha)
- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Step-by-step guide](#step-by-step-guide)
- [Project structure](#project-structure)
- [Security model](#security-model)
- [Commands](#commands)
- [Disclaimer](#disclaimer)

---

## Overview

Lily Algo Launcher turns a pump.fun launch into an editable graph. Each **wallet** is a node; **edges** describe what happens between them:

- **Buy** (green) — a wallet buys into the token.
- **Rotate** (blue, dashed) — a wallet sells its position and the proceeds are swept into another wallet, which immediately buys back. Used to relay a position across wallets.
- **Sell** (red, dashed) — a timed exit: sell *N%* of a wallet's holdings after *T* seconds.

As you build, a simulator computes a **live trade tape** and renders **candles** from it, so the chart always reflects the precise flow you've drawn — buy sizes, wait times, and exit timing included. When you're ready, the same flow is linearized into an execution plan and run on-chain.

## Two modes: Demo and Alpha

The app ships in two clearly separated modes, enforced at **compile time**:

| | **Demo** (`/`) | **Alpha** (`/alpha`) |
| --- | --- | --- |
| Wallets | Simulated, off-chain | Real Solana keypairs |
| Execution | None — pure simulator | Real on-chain transactions |
| Private keys | None | Stored locally in `.secrets/` |
| Where it runs | Public deploy | Local development only |

All execution, funding, and key-handling code is gated behind `import.meta.env.DEV`, so the **production (Demo) bundle contains zero execution, key, or backend-endpoint code** — it is tree-shaken out entirely. The public site is a safe, off-chain design tool.

## Features

- **Node-based canvas** — marquee/box select, multi-select, group move, copy/paste/duplicate, delete, undo/redo, pan/zoom, minimap. A familiar Figma-style editing model.
- **Bonding-curve simulator** — graph → live tape → candles, derived from a faithful pump.fun curve implementation.
- **Strategy primitives** — dev buy, follow buys (with per-buy wait times), rotation relays, and timed percentage sells.
- **Creator reward modes** — `creator`, `wallet`, `github`, `charity`, and `split` (multi-shareholder) routing.
- **Funding parity** — one shared formula computes each wallet's required SOL; the auto-fill, the on-screen meter, and the server-side dry-run all agree, so "fund all wallets" always satisfies the pre-flight check.
- **On-chain status checklist** — every action (create, buy, rotate, sell) is rendered as a verifiable row with a Solscan link.
- **Persistent launch history** — each run is saved and can be reopened with its full checklist.
- **Guardrails** — topology validation (one buy continuation per node, one branch per wallet, no cycles, no over-selling), spend caps, idempotent execution, and a creator-double-buy warning.

## Tech stack

**Client**
- [React 19](https://react.dev/) + [TypeScript](https://www.typescriptlang.org/)
- [Vite](https://vitejs.dev/) (build + dev server)
- [@xyflow/react](https://reactflow.dev/) (node canvas)
- [lightweight-charts](https://github.com/tradingview/lightweight-charts) (candles)
- [lucide-react](https://lucide.dev/) (icons)

**Backend (Alpha / local only)**
- Node.js HTTP server (no framework) bound to `127.0.0.1`
- [@solana/web3.js](https://github.com/solana-labs/solana-web3.js), [@solana/spl-token](https://github.com/solana-labs/solana-program-library)
- [@pump-fun/pump-sdk](https://www.npmjs.com/package/@pump-fun/pump-sdk)
- [tsx](https://github.com/privatenumber/tsx) runtime for TypeScript scripts

## Architecture

```
                          ┌──────────────────────── CLIENT (src/) ────────────────────────┐
   Canvas (React Flow)  → │  FlowGraph  ──► buildTape ──► simulate ──► candles  (preview)  │
       wallets / edges    │     │                                                           │
                          │     └────────► buildPlan ───────────────────┐                  │
                          └───────────────────────────────────────────────┼──────────────┘
                                                                           │  (Alpha only)
                          ┌──────────────────────── SERVER (server/) ──────▼──────────────┐
                          │  audit (dry-run: caps + funding) ──► execute ──► engine ──► Solana
                          │   create + dev buy → parallel buys → rotation relay → sells    │
                          └───────────────────────────────────────────────────────────────┘
```

- **`FlowGraph`** is the single source of truth: wallets, edges (buy/rotate), sell nodes, and launch config.
- **`buildTape`** assigns every action an absolute timestamp (dev buy at *t=0*; each buy after its wait; rotations and sells at their offsets), and **`simulate`** replays it through the curve to produce candles — so the chart is built strictly from the playground.
- **`buildPlan`** linearizes the same graph into an execution plan and pins the resolved creator wallet, so the server signs the launch with exactly the wallet the client funded.
- The **server** runs a dry-run audit (spend caps + per-wallet funding) before any signature, then executes: create + dev buy, **parallel** independent buys, a **sequential** rotation relay, and a timed-sell monitor — all as durable, idempotent background jobs.

## Getting started

### Prerequisites
- Node.js 20+
- npm

### Install
```bash
git clone https://github.com/Enrichdotfun/lily-algo-launcher.git
cd lily-algo-launcher
npm install
```

### Run the Demo (off-chain, safe)
```bash
npm run dev
# open http://127.0.0.1:5273
```

### Run Alpha (real on-chain execution, local only)
Alpha needs the local backend and a `.secrets/` directory (gitignored) with at least an RPC URL:

```bash
mkdir -p .secrets
echo "https://your-rpc-endpoint" > .secrets/rpc-url.txt   # a Solana mainnet RPC
# optional: jito-uuid.txt, jito-tip-sol.txt, pinata-jwt.txt

npm run server          # local execution backend on 127.0.0.1:8899
npm run dev             # client; then open http://127.0.0.1:5273/alpha
```

Wallets you create in Alpha are real keypairs written to `.secrets/wallets.json`. **Treat that file like cash.**

## Step-by-step guide

1. **Open `/alpha`** and create a few wallets (right-click the canvas → *Create wallet*, or the Wallets panel).
2. **Design the flow.** Drag the green **B** handle from the DEV (Wallet 1) box to a wallet to add a buy; chain wallet → wallet to extend the spine. Drag the red **S** handle to empty space for a timed sell, or onto another wallet for a rotation. Click a wallet or a line to edit amounts and timings. The chart and live tape update as you build.
3. **Fund.** Open the Wallets panel — each wallet's required SOL is auto-filled from the flow. Click **Fund all wallets** to distribute SOL from your Main wallet.
4. **Dry run.** On the Launch tab, set token name/ticker/image and a reward mode, then run **Dry run**. It confirms the plan and per-wallet funding; if a wallet is short it tells you exactly which.
5. **Execute.** Once the dry run passes, **Execute live**. Watch the on-chain checklist tick through create → buys → rotations → sells, each with a Solscan link, and find the completed run in **Launch history**.

## Project structure

```
src/
  components/      UI: the canvas, launch panel, wallet manager, chart, checklist
  lib/             logic: graph model, simulator, validation, funding math, plan builder, API clients
server/
  local-server.ts  127.0.0.1 HTTP API (CSRF / Host-guarded)
  execute.ts       dry-run audit + live execution orchestration
  jobs.ts          durable, idempotent job store
  engine/          on-chain engine: token creation, buys, reward configs
scripts/
  audit.ts         validation test harness (npm run check)
  fund.ts          top up wallets from the main wallet
  recover.ts       sell leftover positions and sweep SOL back to main
public/            static assets
```

## Security model

- **Secrets never enter the repo.** Private keys, RPC URLs, and API tokens live in `.secrets/` (gitignored) or environment variables and are read only at runtime.
- **Compile-time mode split.** The Demo / production bundle is statically stripped of all execution, funding, and key code.
- **Local backend.** The execution server binds to `127.0.0.1` only and rejects cross-origin requests via Host allow-listing and a required custom header.
- **Spend caps.** A dry-run audit enforces per-buy, dev-buy, total-spend, and slippage limits before any transaction is signed.

## Commands

```bash
npm run dev          # client dev server (:5273)
npm run server       # local execution backend (:8899, Alpha)
npm run build        # typecheck + production build
npm run check        # typecheck client + server + run the validation harness
```

## Disclaimer

This software interacts with live blockchains and can spend real funds when run in Alpha mode. It is provided **as-is, without warranty of any kind**. You are solely responsible for any transactions you execute, for securing your private keys, and for complying with all applicable laws and the terms of any third-party service. Nothing here is financial advice.
