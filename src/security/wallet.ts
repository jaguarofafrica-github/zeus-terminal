/**
 * Phase 7 — Live wallet key custody (devnet only).
 *
 * The bot generates ONE fresh devnet-only keypair for the owner. The
 * secret key is stored AES-256-GCM encrypted in the database; the
 * encryption key lives in .env (LIVE_WALLET_ENCRYPTION_KEY, gitignored)
 * and is NEVER logged, shown in Telegram, or included in diagnostics.
 * The secret key is decrypted in memory only for the duration of a
 * signing call. No seed phrases exist in this build; no import.
 */
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";

/** Generate a fresh 32-byte encryption key, hex-encoded (64 chars). */
export function generateEncryptionKeyHex(): string {
  return randomBytes(32).toString("hex");
}

/** Parse the encryption key from .env: 64 hex chars (or 32 raw bytes as
 * base64). Throws on anything else — a wrong-length key must fail
 * loudly at startup, never silently weaken encryption. */
export function parseEncryptionKey(value: string): Buffer {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (trimmed.length > 0) {
    try {
      const b = Buffer.from(trimmed, "base64");
      if (b.length === 32) return b;
    } catch {
      // fall through to the error below
    }
  }
  throw new Error(
    "LIVE_WALLET_ENCRYPTION_KEY must be 64 hex characters (32 bytes). " +
      "Generate one and put it in .env — never share it.",
  );
}

/**
 * Encrypt a 64-byte secret key. Output is a single base64 string of
 * IV (12 bytes) + ciphertext + GCM tag (16 bytes), concatenated.
 * A fresh random IV per encryption.
 */
export function encryptSecretKey(secretKey: Uint8Array, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secretKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString("base64");
}

/** Decrypt a value produced by encryptSecretKey. Throws on tampering. */
export function decryptSecretKey(encryptedBase64: string, key: Buffer): Uint8Array {
  const raw = Buffer.from(encryptedBase64, "base64");
  if (raw.length < 12 + 16 + 1) {
    throw new Error("Stored wallet key is corrupt (too short).");
  }
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

/** Generate a fresh devnet-only keypair. */
export function generateWalletKeypair(): Keypair {
  return Keypair.generate();
}

/** Public address of a keypair — the only wallet identifier ever shown. */
export function publicAddressOf(keypair: Keypair): string {
  return keypair.publicKey.toBase58();
}

/** Load a Keypair from raw secret-key bytes (decrypted in memory only). */
export function keypairFromSecretKey(secretKey: Uint8Array): Keypair {
  return Keypair.fromSecretKey(secretKey);
}

/** Validate a base58 address without throwing. */
export function isValidPublicKey(address: string): boolean {
  try {
    new PublicKey(address);
    return true;
  } catch {
    return false;
  }
}
