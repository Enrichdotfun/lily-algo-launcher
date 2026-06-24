# Lily Algo Launcher — V2 (Jito Bundle + Extended Rotation Flow)

V2 turns the launcher into a real executor: an **atomic Jito-bundled launch** followed by
**multi-hop rotation chains**, all verified on-chain. Everything below was tested with real
SOL on mainnet and confirmed against the chain (not logs).

## What's new in V2

- **Real Jito bundling** — the launch (create + dev buy + buyers) lands **atomically in one
  slot** as a true Jito bundle (verified: contiguous tx indices in-block + Jito tip). The
  old build "looked" bundled but ran sequentially across 6 slots; V2 actually bundles.
- **Default 0.1◎ Jito tip** — lands on the first attempt. No congestion guessing, no knobs.
- **Auto-retry** — if a bundle ever fails to land, it rebuilds with a fresh blockhash and
  resubmits (up to 3×) instead of freezing.
- **Extended rotation flow** — each bundle wallet can rotate its position into a new wallet,
  which rotates into another, N hops deep. Each hop: sell → sweep SOL → re-buy.
- **Slippage-aware funding** — wallets are funded for the slippage-max cost so buys can't run
  out of SOL mid-flow. Rotation re-buys are sized to fit the swept amount.
- **One-click Recover → Main** — sells every wallet's bag and sweeps all SOL back to Main.
- **Fast landing detection** — `processed` commitment + tight polling, so create returns the
  instant the bundle lands.

## The ideal flow (what we tested in V2 — working)

```
            ┌─ DEV (Wallet 1): CREATE + optional dev buy ──┐  ← ATOMIC JITO BUNDLE
            │                                              │     (0.1◎ tip, 1 slot)
   BUNDLE   ├─ Wallet 2  buy ~1◎ ─┐                        │
  (4–5      ├─ Wallet 3  buy ~1◎ ─┤  all in the same       │
  buyers)   ├─ Wallet 4  buy ~1◎ ─┤  Jito bundle           │
            └─ Wallet 5  buy ~1◎ ─┘                        ┘

   ROTATE   each bundle wallet → a NEW wallet  (sell → sweep → re-buy)
   HOP 1    W2→W6   W3→W7   W4→W8   W5→W9

   ROTATE   each of those → ANOTHER new wallet
   HOP 2    W6→W11  W7→W12  W8→W13  W9→W14

   ROTATE   …and again, as deep as you want
   HOP 3    W11→W16 W12→W17 W13→W18 W14→W19
```

**In words:** a **4–5 wallet bundle** opens the coin atomically (paying the **0.1◎ Jito
tip**), then each of those wallets **rotates 5-into-5-into-5** — every wallet hands its
position to a fresh wallet, several hops deep. The result is a wide, organic-looking holder
spread that all originated from one atomic launch.

### Bundle size limit
A Jito bundle holds **max 5 transactions**: `create + dev buy + buyers (2 per tx)`. So one
launch bundle fits **up to 6 buyers with a dev buy, or 8 without**. Rotation wallets are *not*
in the bundle — they run as fast sequential hops after the launch.

## Stress test vs. production

The largest run we verified — **13 wallets, 4 chains × 3 rotation hops, 12 rotations** — is a
**stress test** to demonstrate capability. It landed clean on-chain: bundle atomic in one
slot, all 12 rotations executed, **0 failures**. Use it as proof the engine holds up.

For day-to-day launches, the **sweet spot is ~4–5 bundle wallets + 2–3 rotation hops** — fast,
reliable, and cheaper. Scale the depth up only when you want a wider spread.

## On-chain results (verified, real SOL)

- Bundle: **atomic, single slot**, Jito tip paid, contiguous in-block ordering.
- Rotations: **every hop landed, 0 failures** across all chains.
- Each rotation hop loses a little to fees + bonding-curve spread + slippage (**rotation
  decay**), so deeper leaves hold smaller bags than a single direct buy — expected behavior.
- `Recover → Main` cleanly sold all bags and swept SOL back to Main.

## Notes / known item

- The canvas can display a token amount higher than the wallet's true on-chain balance after
  multi-hop rotations (it doesn't fully reflect rotation decay). Execution is correct; the
  displayed number is being aligned to the chain.
