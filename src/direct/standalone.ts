import { validatePaymentRequest } from "../checkout/sessions.js";
import { CURRENT_PAYMENT_WINDOW, type CurrentPaymentRequest } from "../commerce/checkout-port.js";
import { isPositive, isText } from "./core.js";
import { QUERY_VALUES, sameSettlement, type DirectStorage } from "./ledger.js";
import { DIRECT_PROVIDERS, type SettlementIdentity } from "./types.js";

type Site = Pick<SettlementIdentity, "storeId" | "provider" | "merchantAccountId" | "mode"> & {
  commerce: "absent" | "connected" | "unknown";
};

interface Offer {
  id: string;
  revision: number;
  name: string;
  price: CurrentPaymentRequest["total"];
}

// Internal test-mode adapter. The host supplies fresh, authorized site state on
// every operation. A failed Commerce lookup must never mean "absent".
function enabled(site: Site | null): site is Site {
  return site?.commerce === "absent" && site.mode === "test" &&
    DIRECT_PROVIDERS.includes(site.provider) && isText(site.storeId) &&
    isText(site.merchantAccountId) && !site.merchantAccountId.includes(":");
}

// Issued and retained server-side, once per purchase. Reuse on every retry.
const validId = (id: string) => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id);
const attemptId = (id: string) => "buy-" + id;
const saleId = (id: string) => "sale-" + id;

export function buyButton(site: Site | null, offer: Offer | null) {
  if (!enabled(site) || !offer || !validId(offer.id) || !isPositive(offer.revision) ||
      !isText(offer.name) || offer.price?.currency !== "USD" ||
      typeof offer.price.minor !== "string" || !/^[1-9][0-9]{0,15}$/.test(offer.price.minor) ||
      !isPositive(Number(offer.price.minor))) return null;
  const cents = offer.price.minor.padStart(3, "0");
  return {
    label: "Buy " + offer.name + " for $" + cents.slice(0, -2) + "." + cents.slice(-2),
    value: offer.id + "." + offer.revision + "." + offer.price.minor,
  };
}

/**
 * Only the button value comes from the browser. Re-read the offer and site on
 * submit. The value detects a stale page and never supplies the price or provider.
 * The server supplies return URLs to the existing direct service separately.
 */
export function buyLock(site: Site | null, offer: Offer | null, purchaseId: string, value: unknown) {
  const button = buyButton(site, offer);
  if (!site || !offer || !button || button.value !== value || !validId(purchaseId)) return null;
  const total = { currency: offer.price.currency, minor: offer.price.minor };
  const payment: CurrentPaymentRequest = {
    attemptId: attemptId(purchaseId),
    bindingRef: "offer-" + offer.id + "." + offer.revision,
    lines: [{ catalogItemId: offer.id, name: offer.name, quantity: 1, unitPrice: total }],
    paymentMethods: ["card"], paymentWindow: CURRENT_PAYMENT_WINDOW, total,
  };
  validatePaymentRequest(payment);
  return {
    storeId: site.storeId, provider: site.provider, merchantAccountId: site.merchantAccountId, mode: site.mode,
    orderId: saleId(purchaseId), lockVersion: 1, payment,
  };
}

/**
 * Gross captures for one bounded page of server-issued purchase IDs. No second
 * order store, browser return or provider call. Null means unavailable, [] means
 * no matching sales. Refunds and disputes do not change the gross amount.
 */
export async function sales(
  site: Site | null,
  storage: Pick<DirectStorage, "attempts" | "ledger">,
  purchaseIds: readonly string[],
) {
  if (!enabled(site) || purchaseIds.length > QUERY_VALUES || !purchaseIds.every(validId)) return null;
  if (!purchaseIds.length) return [];
  const ids = [...new Set(purchaseIds)];
  const attempts = await storage.attempts.getMany(ids.map(attemptId));
  const paid = [];
  for (const id of ids) {
    const row = attempts.get(attemptId(id));
    if (!row || row.id !== attemptId(id) || row.orderId !== saleId(id) || row.lockVersion !== 1 ||
        (row.status !== "paid" && row.status !== "review") ||
        (row.status === "review" && row.paymentId === null) ||
        row.storeId !== site.storeId || row.provider !== site.provider ||
        row.mode !== site.mode || row.merchantAccountId !== site.merchantAccountId) continue;
    if (!isText(row.paymentId) || row.currency !== "USD" || !isPositive(row.amountMinor)) return null;
    const capture = [row.provider, row.merchantAccountId, row.mode, "capture", row.paymentId].join(":");
    paid.push({ row, capture });
  }
  if (!paid.length) return [];
  const captures = await storage.ledger.getMany(paid.map(item => item.capture));
  const result = [];
  for (const { row, capture } of paid) {
    const fact = captures.get(capture);
    if (!fact || fact.id !== capture || fact.operationType !== "capture" ||
        fact.providerOpId !== row.paymentId || !sameSettlement(fact, row)) return null;
    result.push({ id: row.orderId, grossMinor: row.amountMinor, currency: row.currency, recordedAt: fact.createdAt });
  }
  return result;
}
