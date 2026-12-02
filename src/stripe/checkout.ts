import Stripe from "stripe";
import { createStripeClient } from "./onboarding.js";
import { NotCreatedError } from "../checkout/sessions.js";
import type { CheckoutProvider, LatestCharge, ProviderPaymentIntent, ProviderSession } from "../checkout/sessions.js";
import { createPricedChargeLines } from "../checkout/charge-lines.js";
import type { Mode } from "../hosted/connection.js";

function asSession(session: Stripe.Checkout.Session): ProviderSession {
  const paymentIntent = session.payment_intent;
  return {
    id: session.id,
    url: session.url,
    status: session.status ?? "",
    paymentStatus: session.payment_status,
    amountTotal: session.amount_total ?? -1,
    currency: session.currency ?? "",
    created: session.created,
    expiresAt: session.expires_at,
    livemode: session.livemode,
    // null only when Stripe says there is none; a missing field is not that answer.
    paymentIntentId: paymentIntent === undefined ? undefined : typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id ?? null,
    metadata: session.metadata ?? {},
    paymentMethodTypes: session.payment_method_types ?? [],
  };
}

/**
 * Stripe validates deterministically BEFORE creating a Checkout Session, so
 * HTTP 400 `amount_too_small` (an amount below the currency minimum) proves
 * no session exists under the idempotency key. This narrow code is the only
 * pre-creation rejection treated as conclusive; its value comes from the
 * provider, never from a hard-coded minimum here.
 */
function isConclusivePreCreationRejection(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeError && error.statusCode === 400 && error.code === "amount_too_small";
}

function latestCharge(intent: Stripe.PaymentIntent): LatestCharge {
  if (!Object.hasOwn(intent, "latest_charge")) return { state: "unknown" };
  const charge = intent.latest_charge;
  if (charge === null) return { state: "absent" };
  if (typeof charge === "string") return { state: "unknown" };
  if (charge && typeof charge === "object" && typeof charge.status === "string") {
    return { state: "known", status: charge.status };
  }
  return { state: "unknown" };
}

/** Shown on every TEST Checkout page; live sessions carry no custom text. */
export const TEST_MODE_CARD_MESSAGE =
  "Test mode, no real charge: pay with card 4242 4242 4242 4242, any future expiry date and any CVC.";

export function createStripeCheckout(options: {
  apiKey: string;
  mode: Mode;
  httpClient?: Stripe.HttpClient;
  /**
   * When the key belongs to the receiving account itself (the playground
   * sandbox), calls for that account go direct, without a Stripe-Account header.
   */
  ownAccountId?: string;
  /**
   * Self-hosted direct mode (docs/self-hosting.md): the key is the receiving
   * account's own secret key, so no call carries a Stripe-Account header.
   * Connect mode (the hosted default) always sends one for the bound account.
   */
  direct?: boolean;
}): CheckoutProvider {
  if (!options.apiKey.startsWith(options.mode === "test" ? "sk_test_" : "sk_live_")) throw new Error("stripe_mode_mismatch");
  const accountOption = (stripeAccountId: string) =>
    options.direct === true || (options.ownAccountId !== undefined && stripeAccountId === options.ownAccountId) ? {} : { stripeAccount: stripeAccountId };
  const stripe = createStripeClient(options.apiKey, options.mode, options.httpClient);
  // Direct mode guard: resolve the key's own account once (GET /v1/account)
  // and reject a persisted binding to any other account BEFORE any checkout
  // session create/read I/O. The stored recipient is never overwritten.
  let ownAccountPromise: Promise<string> | null = null;
  const assertDirectBinding = async (stripeAccountId: string): Promise<void> => {
    if (options.direct !== true) return;
    if (!ownAccountPromise) {
      ownAccountPromise = (async () => {
        const account = await stripe.accounts.retrieveCurrent();
        if (!account || (account as { object?: unknown }).object !== "account" ||
            typeof (account as { id?: unknown }).id !== "string" ||
            !/^acct_[A-Za-z0-9]{1,200}$/.test((account as { id: string }).id)) {
          throw new Error("invalid_direct_account");
        }
        return (account as { id: string }).id;
      })();
      ownAccountPromise.catch(() => { ownAccountPromise = null; });
    }
    const own = await ownAccountPromise;
    if (own !== stripeAccountId) throw new Error("stripe_account_binding_mismatch");
  };
  return {
    async createSession(input) {
      await assertDirectBinding(input.stripeAccountId);
      const priced = input.pricing ? createPricedChargeLines(input.lines, input.pricing, input.total.minor, input.mappingVersion) : undefined;
      if (input.chargeLines && JSON.stringify(input.chargeLines) !== JSON.stringify(priced)) throw new Error("invalid_pricing_mapping");
      const lineItems = priced
        ? (input.chargeLines ?? priced).map(line => ({ quantity: line.quantity, price_data: {
          currency: "usd", unit_amount: Number(line.amountMinor), product_data: { name: line.name, ...(line.description ? { description: line.description } : {}) },
        } }))
        : input.lines.map(line => ({
          quantity: line.quantity,
          price_data: {
            currency: "usd",
            unit_amount: Number(line.unitPrice.minor),
            product_data: { name: line.name, ...(line.options ? { description: line.options } : {}) },
          },
        }));
      if (lineItems.length > 100) throw new Error("stripe_line_item_limit");
      // Preserve the pre-migration card-only Checkout contract on the pinned v1 API.
      const params: Stripe.Checkout.SessionCreateParams & { payment_method_types: ["card"] } = {
        mode: "payment",
        payment_method_types: ["card"],
        expires_at: input.expiresAtSeconds,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        client_reference_id: input.attemptId,
        metadata: { dinkus_attempt: input.attemptId, dinkus_binding: input.bindingRef, dinkus_site: input.siteId },
        payment_intent_data: { metadata: { dinkus_attempt: input.attemptId, dinkus_binding: input.bindingRef, dinkus_site: input.siteId } },
        line_items: lineItems,
        // Stripe shows this beside its Pay button, so a shopper on a test store knows which card works.
        // Only attempts claimed with it pinned get it, so a same-key retry of an older attempt is unchanged.
        ...(options.mode === "test" && input.testCardMessage === true ? { custom_text: { submit: { message: TEST_MODE_CARD_MESSAGE } } } : {}),
      };
      let session: Stripe.Checkout.Session;
      try {
        session = await stripe.checkout.sessions.create(params, { ...accountOption(input.stripeAccountId), idempotencyKey: input.idempotencyKey });
      } catch (error) {
        // A conclusive pre-creation rejection proves no session was created;
        // anything else (lost response, 5xx, generic 4xx) stays ambiguous and
        // keeps the caller's idempotency claim for a same-key retry.
        if (isConclusivePreCreationRejection(error)) throw new NotCreatedError("amount_too_small");
        throw error;
      }
      return asSession(session);
    },
    async retrieveSession(sessionId, stripeAccountId) {
      await assertDirectBinding(stripeAccountId);
      return asSession(await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent"] }, accountOption(stripeAccountId)));
    },
    async retrievePaymentIntent(paymentIntentId, stripeAccountId): Promise<ProviderPaymentIntent> {
      await assertDirectBinding(stripeAccountId);
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] }, accountOption(stripeAccountId));
      return {
        id: intent.id,
        status: intent.status,
        amount: intent.amount,
        currency: intent.currency,
        latestCharge: latestCharge(intent),
      };
    },
  };
}
