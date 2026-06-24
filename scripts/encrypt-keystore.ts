// Encrypt (or re-encrypt) .secrets/wallets.json at rest.
//
//   LILY_KEYSTORE_PASSPHRASE='your strong passphrase' npx tsx scripts/encrypt-keystore.ts
//
// Reads the current keystore (plaintext OR already-encrypted), writes a timestamped
// backup of the raw file, then writes it back ENCRYPTED with AES-256-GCM under a
// scrypt-derived key. After this, every reader/writer that has the passphrase in its
// environment works transparently; without it, the file is unreadable.
//
// Keep LILY_KEYSTORE_PASSPHRASE in the same place you run `npm run server` (e.g. an
// .env.local that is gitignored). Losing it means losing access to these wallets.
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { readWalletsFile, writeWalletsFile } from "../server/keystore";

const FILE = ".secrets/wallets.json";

(async () => {
  if (!process.env.LILY_KEYSTORE_PASSPHRASE?.trim()) {
    console.error("Set LILY_KEYSTORE_PASSPHRASE before running (it is the key to your wallets).");
    process.exit(1);
  }
  if (!existsSync(FILE)) { console.error(`No ${FILE} found.`); process.exit(1); }

  const alreadyEncrypted = (() => {
    try { return JSON.parse(readFileSync(FILE, "utf8"))?.encrypted === true; } catch { return false; }
  })();

  const wallets = await readWalletsFile<Record<string, unknown>>(FILE); // decrypts if needed
  if (!wallets.length) { console.error("Keystore has no wallets — nothing to do."); process.exit(1); }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = FILE.replace(/\.json$/, `-preencrypt-${stamp}.json`);
  copyFileSync(FILE, backup);

  await writeWalletsFile(FILE, wallets); // passphrase set → writes encrypted envelope
  console.log(`${alreadyEncrypted ? "Re-encrypted" : "Encrypted"} ${wallets.length} wallets → ${FILE}`);
  console.log(`Raw backup: ${backup}  (delete it once you've confirmed decryption works)`);
})().catch((e) => { console.error("encrypt-keystore failed:", e); process.exit(1); });
