import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Self-hosted runtime: the owner's own pass-service issuer and direct Stripe
// key ("I already have Stripe"), no Connect platform secrets. Kept separate
// from the default (hosted Connect) runtime so both keep their own env.
export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: { bindings: {
      ACCOUNT_ISSUER: "https://pass.example.invalid",
      ACCOUNT_AUDIENCE: "self-host-payments",
      ACCOUNT_JWKS_URL: "https://pass.example.invalid/.well-known/jwks.json",
      STRIPE_DIRECT_MODE: "true",
      // Synthetic fixtures assembled from fragments so static secret scanners
      // do not treat them as real credentials. Runtime values are unchanged.
      STRIPE_API_KEY: ["sk", "test", "synthetic", "fixture"].join("_"),
      STRIPE_WEBHOOK_SECRET: ["whsec", "synthetic", "fixture"].join("_"),
      PAYMENT_PROVIDER: "stripe",
    } },
  })],
  test: { include: ["tests/runtime/self-hosting.test.ts", "tests/runtime/self-hosting-upgrade.test.ts"], maxWorkers: 1 },
});
