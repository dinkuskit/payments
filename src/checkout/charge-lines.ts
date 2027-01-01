import type { CheckoutLine, CheckoutPricingSnapshot } from "../commerce/checkout-port.js";

/** Transport representation only; Commerce already allocated every amount. */
export interface CheckoutChargeLine {
  quantity: 1;
  amountMinor: string;
  name: string;
  /** Stripe's grey line under the name: the shopper's choices ("Size: M"), or none. */
  description?: string;
}

/**
 * v1: "Hat (quantity 2)" with "Original catalog quantity: 2", kept exactly for attempts claimed before v2,
 * since a same-key retry must resend the original parameters. v2: "Hat × 2" with the line's options (omitted
 * $0.00 merchandise lines). v3: keeps $0.00 merchandise lines so Stripe matches Commerce's order item-for-item.
 */
export type ChargeLineMapping = "stripe-whole-line-v1" | "stripe-whole-line-v2" | "stripe-whole-line-v3";
export const CURRENT_CHARGE_LINE_MAPPING: ChargeLineMapping = "stripe-whole-line-v3";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const nonNegSafe = (minor: string | undefined) => {
  const v = BigInt(minor ?? 0);
  if (v < 0n || v > MAX_SAFE) throw new Error("invalid_pricing_mapping");
  return v;
};

export function createPricedChargeLines(lines: readonly CheckoutLine[], pricing: CheckoutPricingSnapshot, requestTotal: string,
  mapping: ChargeLineMapping = CURRENT_CHARGE_LINE_MAPPING): CheckoutChargeLine[] {
  const items: CheckoutChargeLine[] = [];
  let total = 0n;
  for (const [index, line] of pricing.lines.entries()) {
    const net = nonNegSafe(line.netAmount.minor);
    if (net === 0n && mapping !== "stripe-whole-line-v3") continue;
    const original = lines[index];
    // One charge per line at its net total, so the name carries the quantity: "Tee", or "Tee × 2".
    items.push(mapping === "stripe-whole-line-v1"
      ? { quantity: 1, amountMinor: line.netAmount.minor, name: `${original.name} (quantity ${original.quantity})`,
        description: `Original catalog quantity: ${original.quantity}` }
      : { quantity: 1, amountMinor: line.netAmount.minor,
        name: original.quantity === 1 ? original.name : `${original.name} × ${original.quantity}`,
        ...(original.options ? { description: original.options } : {}) });
    total += net;
  }
  const shipping = nonNegSafe(pricing.shipping.charge.minor);
  if (shipping > 0n) {
    items.push({ quantity: 1, amountMinor: pricing.shipping.charge.minor, name: "Shipping", description: "Flat shipping" });
    total += shipping;
  }
  // Sales tax, one line after shipping, as Commerce worked it out (dinkuskit/tax ledger tax-picks-rate-commerce-does-math).
  const tax = nonNegSafe(pricing.tax?.minor);
  if (tax > 0n) {
    items.push({ quantity: 1, amountMinor: pricing.tax!.minor, name: "Sales tax" });
    total += tax;
  }
  if (items.length > 100) throw new Error("stripe_line_item_limit");
  if (total <= 0n || total !== BigInt(pricing.finalTotal.minor) || pricing.finalTotal.minor !== requestTotal) throw new Error("invalid_pricing_mapping");
  return items;
}
