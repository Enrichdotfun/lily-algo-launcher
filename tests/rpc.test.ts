import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRpcUrls } from "../server/execute";

test("merges env CSV + file lines, trims, dedupes", () => {
  assert.deepEqual(
    parseRpcUrls("https://a , https://b", "https://b\nhttps://c\n"),
    ["https://a", "https://b", "https://c"],
  );
});

test("ignores blank lines and whitespace", () => {
  assert.deepEqual(parseRpcUrls("", "  \n https://x \n\n"), ["https://x"]);
});

test("defaults to public mainnet when nothing is configured", () => {
  assert.deepEqual(parseRpcUrls("", ""), ["https://api.mainnet-beta.solana.com"]);
});
