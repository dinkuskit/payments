import Stripe from "stripe";
import { createStripeClient } from "./onboarding.js";
import type { Mode, OnboardingProvider } from "../hosted/connection.js";

const validId = (value: unknown): value is string => typeof value === "string" && /^acct_[A-Za-z0-9]{1,200}$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Self-hosted "I already have Stripe": the Worker secret key belongs to the
 * receiving account itself, so there is no Connect platform to create or
 * link through. Binding reads back the account the key owns; every checkout
 * and webhook call goes direct, without a Stripe-Account header.
 */
export function createStripeDirectOnboarding(options: { apiKey: string; mode: Mode; httpClient?: Stripe.HttpClient }): OnboardingProvider {
  if (!options.apiKey.startsWith(options.mode === "test" ? "sk_test_" : "sk_live_")) throw new Error("stripe_mode_mismatch");
  const stripe = createStripeClient(options.apiKey, options.mode, options.httpClient);
  // Cached per provider instance (one key, one Worker): resolve the key's own
  // account once; a failure clears the cache so a retry can re-resolve.
  let ownAccountPromise: Promise<string> | null = null;
  const resolveOwnAccount = (): Promise<string> => {
    if (!ownAccountPromise) {
      ownAccountPromise = (async () => {
        const account = await stripe.accounts.retrieveCurrent();
        if (!record(account) || account.object !== "account" || !validId(account.id)) throw new Error("invalid_direct_account");
        return account.id;
      })();
      // A transient resolve failure must not poison later checks.
      ownAccountPromise.catch(() => { ownAccountPromise = null; });
    }
    return ownAccountPromise;
  };
  return {
    async createAccount() {
      return resolveOwnAccount();
    },
    async accountStatus(accountId) {
      // Verify the key's own account before reporting readiness on any other
      // account. A stored Connect binding to a different account (e.g. acct_A)
      // must never be reported ready when the key belongs to acct_P.
      const own = await resolveOwnAccount();
      if (own !== accountId) throw new Error("stripe_account_binding_mismatch");
      const account = await stripe.accounts.retrieve(accountId);
      const fields: Record<string, unknown> = record(account) ? account : {};
      if (fields.object !== "account" || fields.id !== accountId) throw new Error("invalid_account_status");
      const requirements: Record<string, unknown> = record(fields.requirements) ? fields.requirements : {};
      const due = (Array.isArray(requirements.currently_due) ? requirements.currently_due.length : 0) +
        (Array.isArray(requirements.past_due) ? requirements.past_due.length : 0);
      const disabled = requirements.disabled_reason !== null && requirements.disabled_reason !== undefined;
      const capabilities: Record<string, unknown> = record(fields.capabilities) ? fields.capabilities : {};
      const ready = fields.charges_enabled === true && fields.payouts_enabled === true &&
        capabilities.card_payments === "active" && fields.details_submitted === true && !disabled && due === 0;
      return { id: accountId, ready, actionRequired: disabled || due > 0 };
    },
    async createLink() {
      // A direct account finishes any missing verification in its own Stripe Dashboard.
      throw new Error("stripe_direct_onboarding_link_unavailable");
    },
  };
}
