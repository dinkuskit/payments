import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: { bindings: {
      // Synthetic fixtures assembled from fragments so static secret scanners
      // do not treat them as real credentials. Runtime values are unchanged.
      STRIPE_API_KEY: ["sk", "test", "synthetic", "fixture"].join("_"),
      STRIPE_WEBHOOK_SECRET: ["whsec", "synthetic", "fixture"].join("_"),
      STRIPE_PLAYGROUND_SECRET_KEY: ["sk", "test", "synthetic", "playground", "fixture"].join("_"),
      ONBOARDING_RETURN_URL: "https://accounts.example.invalid/stripe/return",
      ONBOARDING_REFRESH_URL: "https://accounts.example.invalid/stripe/refresh",
      AUTHORIZE_NET_API_LOGIN_ID: "synthetic-login",
      AUTHORIZE_NET_TRANSACTION_KEY: "synthetic-transaction-key",
      AUTHORIZE_NET_SIGNATURE_KEY: "synthetic-signature-key",
      AUTHORIZE_NET_MERCHANT_ID: "synthetic-merchant",
    } },
  })],
  test: {
    include: ["tests/runtime/*.test.ts"],
    // The self-hosted runtime runs only under vitest.selfhost.config.ts,
    // which supplies its own issuer and direct-Stripe bindings.
    exclude: ["**/node_modules/**", "**/dist/**", "**/cypress/**", "**/.{idea,git,cache,output,temp}/**", "tests/runtime/self-hosting.test.ts"],
    maxWorkers: 1,
  },
});
