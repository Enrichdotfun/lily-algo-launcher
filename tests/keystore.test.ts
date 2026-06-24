import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { encryptWallets, decryptWallets, readWalletsFile, writeWalletsFile } from "../server/keystore";

const sample = [{ id: "w1", label: "Wallet 1", publicKey: "PUB", secretKeyBase58: "SUPERSECRET_KEY_abcdefghijklmnopqrstuvwxyz", createdAt: "t" }];

test("encrypt → decrypt round-trips and never leaks plaintext", () => {
  const env = encryptWallets(sample, "correct horse battery staple");
  assert.equal(env.encrypted, true);
  assert.ok(!JSON.stringify(env).includes("SUPERSECRET"), "ciphertext must not contain the key");
  const back = decryptWallets<typeof sample[0]>(env, "correct horse battery staple");
  assert.deepEqual(back, sample);
});

test("wrong passphrase is rejected", () => {
  const env = encryptWallets(sample, "right-pass");
  assert.throws(() => decryptWallets(env, "wrong-pass"), /decryption failed/i);
});

test("tampered ciphertext is rejected (GCM auth)", () => {
  const env = encryptWallets(sample, "p");
  const flip = env.ciphertext[0] === "A" ? "B" : "A";
  const tampered = { ...env, ciphertext: flip + env.ciphertext.slice(1) };
  assert.throws(() => decryptWallets(tampered, "p"), /decryption failed/i);
});

test("file write encrypts when a passphrase is set; read round-trips", async () => {
  const f = join(tmpdir(), `lily-ks-${process.pid}.json`);
  process.env.LILY_KEYSTORE_PASSPHRASE = "file-pass";
  try {
    await writeWalletsFile(f, sample);
    const raw = readFileSync(f, "utf8");
    assert.ok(raw.includes("encrypted") && !raw.includes("SUPERSECRET"), "on-disk file must be encrypted");
    assert.deepEqual(await readWalletsFile<typeof sample[0]>(f), sample);
  } finally {
    delete process.env.LILY_KEYSTORE_PASSPHRASE;
    rmSync(f, { force: true });
  }
});

test("legacy plaintext file still reads when no passphrase is set", async () => {
  const f = join(tmpdir(), `lily-ks-plain-${process.pid}.json`);
  delete process.env.LILY_KEYSTORE_PASSPHRASE;
  try {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(f, JSON.stringify({ wallets: sample }));
    assert.deepEqual(await readWalletsFile<typeof sample[0]>(f), sample);
  } finally {
    rmSync(f, { force: true });
  }
});

test("encrypted file without passphrase throws (not silently empty)", async () => {
  const f = join(tmpdir(), `lily-ks-enc-${process.pid}.json`);
  process.env.LILY_KEYSTORE_PASSPHRASE = "enc-pass";
  await writeWalletsFile(f, sample);
  delete process.env.LILY_KEYSTORE_PASSPHRASE;
  try {
    await assert.rejects(() => readWalletsFile(f), /passphrase is not set/i);
  } finally {
    rmSync(f, { force: true });
  }
});
