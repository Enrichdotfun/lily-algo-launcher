// Encrypted-at-rest keystore for wallet secret keys.
//
// Default (no passphrase): reads/writes PLAINTEXT wallets.json exactly as before —
// fully backward compatible, with a one-time warning so the risk is visible.
//
// With LILY_KEYSTORE_PASSPHRASE set: secret keys are encrypted at rest with
// AES-256-GCM under a scrypt-derived key. The file becomes an opaque envelope; a
// stolen wallets.json is useless without the passphrase. Reading still accepts a
// legacy plaintext file (so an existing install isn't locked out) — the next WRITE
// (or `npx tsx scripts/encrypt-keystore.ts`) migrates it to the encrypted form.
//
// Server-only (uses node:crypto). Never imported by the client bundle.

import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, scryptSync, createCipheriv, createDecipheriv } from "node:crypto";

export type EncryptedEnvelope = {
  encrypted: true;
  kdf: "scrypt";
  n: number; r: number; p: number;
  salt: string; iv: string; authTag: string; ciphertext: string;
  updatedAt?: string;
};
type PlainFile<T> = { wallets?: T[]; updatedAt?: string };

const SCRYPT = { N: 1 << 14, r: 8, p: 1 }; // ~16MB — under node's 32MB default maxmem
let warnedPlaintext = false;

function passphrase(): string {
  return process.env.LILY_KEYSTORE_PASSPHRASE?.trim() ?? "";
}
function deriveKey(pass: string, salt: Buffer, n = SCRYPT.N, r = SCRYPT.r, p = SCRYPT.p): Buffer {
  return scryptSync(pass, salt, 32, { N: n, r, p });
}
function isEncrypted(v: unknown): v is EncryptedEnvelope {
  return !!v && typeof v === "object" && (v as EncryptedEnvelope).encrypted === true;
}

export function encryptWallets<T>(wallets: T[], pass: string): EncryptedEnvelope {
  if (!pass) throw new Error("Cannot encrypt without a passphrase");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(pass, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(wallets), "utf8")), cipher.final()]);
  return {
    encrypted: true, kdf: "scrypt", n: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString("base64"), iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"), ciphertext: ct.toString("base64"),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptWallets<T>(env: EncryptedEnvelope, pass: string): T[] {
  if (!pass) throw new Error("Keystore is encrypted but LILY_KEYSTORE_PASSPHRASE is not set");
  const key = deriveKey(pass, Buffer.from(env.salt, "base64"), env.n, env.r, env.p);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  decipher.setAuthTag(Buffer.from(env.authTag, "base64"));
  let out: Buffer;
  try {
    out = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "base64")), decipher.final()]);
  } catch {
    throw new Error("Keystore decryption failed — wrong LILY_KEYSTORE_PASSPHRASE?");
  }
  return JSON.parse(out.toString("utf8")) as T[];
}

/** Read wallet records from a file, transparently handling plaintext or encrypted. */
export async function readWalletsFile<T>(filePath: string): Promise<T[]> {
  if (!existsSync(filePath)) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(filePath, "utf8")); } catch { return []; }
  if (isEncrypted(parsed)) return decryptWallets<T>(parsed, passphrase());
  const plain = parsed as PlainFile<T>;
  if (!passphrase() && (plain.wallets?.length ?? 0) > 0 && !warnedPlaintext) {
    warnedPlaintext = true;
    console.warn("[keystore] wallets.json is PLAINTEXT. Set LILY_KEYSTORE_PASSPHRASE and run `npx tsx scripts/encrypt-keystore.ts` to encrypt keys at rest.");
  }
  return plain.wallets ?? [];
}

/** Write wallet records — encrypted when a passphrase is set, else plaintext (compat). */
export async function writeWalletsFile<T>(filePath: string, wallets: T[]): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const pass = passphrase();
  const body = pass
    ? JSON.stringify(encryptWallets(wallets, pass), null, 2)
    : JSON.stringify({ updatedAt: new Date().toISOString(), wallets }, null, 2);
  // Atomic write: a crash mid-write must NOT corrupt the only copy of the keys. Write a
  // sibling temp file, then rename (atomic on the same filesystem).
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmp, body, { mode: 0o600 });
  await rename(tmp, filePath);
}

export function keystoreEncrypted(): boolean { return passphrase() !== ""; }
