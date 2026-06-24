import { test } from "node:test";
import assert from "node:assert/strict";
import { validateGraph } from "@/lib/validate";
import { spineEdgeIds } from "@/lib/graph";
import { W, E, G, LAUNCH_NODE_ID } from "./helpers";

// spine: launch→a→b ; sub-branch off a rotate: a→c (rotate), c→d (buy)
function branchy() {
  return G(
    [W("a"), W("b"), W("c"), W("d")],
    [
      E("buy", LAUNCH_NODE_ID, "a", 0, { sol: 1 }),
      E("buy", "a", "b", 1, { sol: 1 }),
      E("rotate", "a", "c", 2, { sellPct: 100 }),
      E("buy", "c", "d", 3, { sol: 1 }),
    ],
  );
}

test("spineEdgeIds = the buy chain from Launch, excluding sub-branch buys", () => {
  const g = branchy();
  const spine = spineEdgeIds(g);
  const launchA = g.edges.find((e) => e.source === LAUNCH_NODE_ID)!;
  const ab = g.edges.find((e) => e.source === "a" && e.kind === "buy")!;
  const cd = g.edges.find((e) => e.source === "c")!;
  assert.ok(spine.has(launchA.id) && spine.has(ab.id));
  assert.ok(!spine.has(cd.id), "sub-branch buy is NOT on the spine");
});

test("bundling a sub-branch buy is blocked (Jito bundles are spine-only)", () => {
  const g = branchy();
  const cd = g.edges.find((e) => e.source === "c")!;
  cd.bundleId = "bx";
  const v = validateGraph(g);
  assert.ok(v.issues.some((i) => i.code === "bundle-offspine" && i.edgeId === cd.id));
  assert.equal(v.edge.get(cd.id), "block");
});

test("bundling consecutive spine buys is allowed (no offspine block)", () => {
  const g = branchy();
  const launchA = g.edges.find((e) => e.source === LAUNCH_NODE_ID)!;
  const ab = g.edges.find((e) => e.source === "a" && e.kind === "buy")!;
  launchA.bundleId = "bx";
  ab.bundleId = "bx";
  const v = validateGraph(g);
  assert.ok(!v.issues.some((i) => i.code === "bundle-offspine"));
});

test("bundling a rotate is blocked", () => {
  const g = branchy();
  const rot = g.edges.find((e) => e.kind === "rotate")!;
  rot.bundleId = "bx";
  const v = validateGraph(g);
  assert.ok(v.issues.some((i) => i.code === "rotate-bundled"));
});
