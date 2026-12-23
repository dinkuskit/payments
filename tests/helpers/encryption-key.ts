import { env } from "cloudflare:test";

/** Made in memory for this test worker only. EmDash encrypts secret settings with it exactly as in a real store. */
export const encryptionKey = `emdash_enc_v1_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
process.env.EMDASH_ENCRYPTION_KEY = encryptionKey;
(env as unknown as Record<string, unknown>).EMDASH_ENCRYPTION_KEY = encryptionKey;
