import { test } from "node:test";
import assert from "node:assert/strict";
import { mapLimit } from "../server/execute";

test("mapLimit caps in-flight count and preserves output order", async () => {
  let inFlight = 0, maxInFlight = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3, 0, async (n) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1; return n * 2;
  });
  assert.ok(maxInFlight <= 3, `max in-flight ${maxInFlight} must be ≤ 3`);
  assert.deepEqual(out.map((r) => (r.status === "fulfilled" ? r.value : null)), [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
});

test("mapLimit captures per-item rejections without throwing the batch", async () => {
  const out = await mapLimit([1, 2, 3], 2, 0, async (n) => { if (n === 2) throw new Error("boom"); return n; });
  assert.equal(out[0].status, "fulfilled");
  assert.equal(out[1].status, "rejected");
  assert.equal(out[2].status, "fulfilled");
});

test("mapLimit handles empty input", async () => {
  assert.deepEqual(await mapLimit([], 4, 0, async () => 1), []);
});

test("mapLimit with stagger still caps concurrency + preserves order", async () => {
  let inFlight = 0, maxInFlight = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, 30, async (n) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 3));
    inFlight -= 1; return n;
  });
  assert.ok(maxInFlight <= 2, `staggered max in-flight ${maxInFlight} must be ≤ 2`);
  assert.deepEqual(out.map((r) => (r.status === "fulfilled" ? r.value : null)), [1, 2, 3, 4, 5, 6]);
});
