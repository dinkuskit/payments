import type { PluginContext } from "emdash/plugin";
import { AuthorizeNetError, authorizeNetMode } from "../authorize-net/checkout.js";
import { checkAuthorizeNetAccount } from "../authorize-net/config.js";
import { anetCode, ANET_WEBHOOK_PATH, createAnetClient, ensureAnetWebhook, extractPublicClientKey, UNSETTLED } from "./anet.js";
import { HOST_PROOF_KEY_SETTING, parseHostProofKeyRing } from "./evidence.js";
import {
  anetBinding, dedupeDraining, keyBinding, keyIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, sameAccountIdentity, serializeProviderKeys, wouldOverflowDraining,
  type AnetKeys, type DirectKey, type SavedKeys, type StripeKeys,
} from "./keys.js";
import { directStorage, unfinishedWorkFor } from "./ledger.js";
import {
  createStripeClient, ensureStripeWebhook, isWebhookSecret, publicWebhookUrl, StripeError, stripeKeyMode,
  STRIPE_WEBHOOK_PATH, type SavedWebhook, type StripeAccount,
} from "./stripe.js";
import type { DirectAttemptRecord, DirectProvider } from "./types.js";

type Context = Pick<PluginContext, "settings" | "storage" | "http" | "site">;
type Block = { type: string; [field: string]: unknown };
type Screen = { blocks: Block[] };
type Notice = { title: string; description: string; variant: "default" | "alert" | "error" };

const DASHBOARD_URL = "https://dashboard.stripe.com/";
const NAMES: Record<DirectProvider, string> = { stripe: "Stripe", authorize_net: "Authorize.net" };
const ACTIONS = {
  save: "save_stripe_key",
  check: "check_stripe",
  disconnect: "disconnect_stripe",
  disconnectAnyway: "disconnect_stripe_anyway",
  saveAnet: "save_authorize_net",
  checkAnet: "check_authorize_net",
  disconnectAnet: "disconnect_authorize_net",
  disconnectAnetAnyway: "disconnect_authorize_net_anyway",
} as const;

/** The first press warns about unfinished payments; the second goes ahead. */
const DISCONNECT: Record<DirectProvider, readonly [string, string]> = {
  stripe: [ACTIONS.disconnect, ACTIONS.disconnectAnyway],
  authorize_net: [ACTIONS.disconnectAnet, ACTIONS.disconnectAnetAnyway],
};
const REMOVE_DRAINING_PREFIX = "remove_draining:";
type Present = Exclude<SavedKeys, { state: "none" }>;
const providerOf = (saved: Exclude<SavedKeys, { state: "none" | "draining" }>): DirectProvider =>
  (saved.state === "saved" ? saved.keys.provider : saved.provider);
const drainingOf = (saved: SavedKeys): DirectKey[] =>
  saved.state === "saved" || saved.state === "draining" ? saved.draining : [];

/** Zero-secret draining account status banners + explicit Remove draining key danger override (D18). */
function drainingBlocks(draining: DirectKey[]): Block[] {
  const blocks: Block[] = [];
  for (const key of draining) {
    const id = keyIdentity(key);
    const label = `${id.provider} (${id.merchantAccountId}, ${id.mode})`;
    blocks.push({
      type: "banner",
      variant: "alert",
      title: `Draining outgoing key: ${label}`,
      description: "Retained so open checkouts, refunds, voids, and webhooks for this account finish safely. New checkouts use the active account only. It is removed automatically once open work reaches zero.",
    });
    blocks.push({
      type: "actions",
      elements: [{
        type: "button",
        label: "Remove draining key",
        style: "danger",
        action_id: `${REMOVE_DRAINING_PREFIX}${key.binding.slice(0, 16)}`,
        confirm: {
          title: `Remove draining key for ${label}?`,
          confirm: "Remove draining key",
          deny: "Keep draining",
          style: "danger",
          text: `Removing ${label} stops webhooks, cancels, refunds, and reconciliation for any remaining open work on this account.`,
        },
      }],
    });
  }
  return blocks;
}

const problem = (title: string, description: string): Notice => ({ title, description, variant: "error" });
const NOT_SAVED = "Nothing was saved.";

function describeAccountFailure(error: StripeError): Notice {
  if (error.status === 401) return problem("Stripe didn't accept this key", `Copy the key from your Stripe Dashboard again. ${NOT_SAVED}`);
  if (error.status === 403 || error.code === "account_unreadable") {
    return problem("This key can't read its own Stripe account",
      `Payments needs the account's ID to keep your payments apart from another account's. Use your secret key, or give the restricted key permission to read the account. ${NOT_SAVED}`);
  }
  return problem("Stripe couldn't be reached", `Try again in a minute. ${NOT_SAVED}`);
}

/** It never holds a saved value. */
function keyForm(label: string, replacing = false): Block {
  return {
    type: "form",
    block_id: "stripe-key",
    fields: [
      { type: "secret_input", action_id: "stripeKey", has_value: replacing,
        label: `${replacing ? "Replace the key: " : ""}Stripe secret key (starts with sk_) or restricted key (starts with rk_)` },
      { type: "secret_input", action_id: "webhookSecret",
        label: "Webhook signing secret (optional: only for a webhook you set up yourself, such as stripe listen on your computer)" },
    ],
    submit: { label, action_id: ACTIONS.save },
  };
}

/** Leaving a saved secret empty keeps it. Only the Merchant ID, which is not a secret, is filled in. */
function anetForm(label: string, saved?: AnetKeys): Block {
  const secret = (action_id: string, name: string) => ({ type: "secret_input", action_id, has_value: Boolean(saved), label: `${saved ? "Replace the " : ""}${name}` });
  return {
    type: "form",
    block_id: "authorize-net-keys",
    fields: [
      { type: "select", action_id: "mode", label: "Mode", initial_value: saved?.mode ?? "test",
        options: [{ label: "Test (sandbox account)", value: "test" }, { label: "Live (real cards)", value: "live" }] },
      { type: "text_input", action_id: "merchantId", initial_value: saved?.merchantId ?? "",
        label: "Merchant ID (optional: your Payment Gateway ID)" },
      secret("apiLoginId", "API Login ID"),
      secret("transactionKey", "Transaction Key"),
      secret("signatureKey", "Signature Key"),
    ],
    submit: { label, action_id: ACTIONS.saveAnet },
  };
}

const HEADER = { type: "header", text: "Payment setup" };
export const UNREADABLE: Screen = { blocks: [
  HEADER, { type: "banner", ...problem("Payment settings couldn't be read", "Reload this page to see what is saved before trying again.") },
] };

/** Nothing is saved: a new store, one that disconnected, or one that used DinkusKit Connect up to v0.6.1. */
const setup = (banners: Block[]): Screen => ({ blocks: [
  HEADER, ...banners,
  { type: "banner", variant: "default", title: "Connect your payment account", description: "Use your own Stripe or Authorize.net account. Your store talks to it directly, and the money goes straight to you. If this store used DinkusKit Connect before, save your own keys here instead." },
  { type: "section", text: "Stripe: paste one key. Payments reads your account and sets up payment updates for you." },
  keyForm("Save Stripe key"),
  { type: "divider" },
  { type: "section", text: "Authorize.net: paste three keys. They are in the Merchant Interface under Account > API Credentials & Keys." },
  anetForm("Save Authorize.net keys"),
] });

/** Money problems only the owner can settle. Money that never arrived is shown this long, because nothing can tell that it was dealt with. */
const ALERT_MS = 90 * 24 * 60 * 60 * 1000;
const orders = (rows: DirectAttemptRecord[], label: string) =>
  `${label}${rows.length > 1 ? "s" : ""} ${rows.slice(0, 5).map(row => row.orderId).join(", ")}${rows.length > 5 ? " and more" : ""}`;
async function alerts(ctx: Context): Promise<Block[]> {
  const { attempts } = directStorage(ctx.storage);
  const rows = async (options: Pick<Parameters<typeof attempts.query>[0], "where" | "orderBy">) =>
    (await attempts.query({ ...options, limit: 100 })).items.map(item => item.data);
  const twice = await rows({ where: { reason: "paid_twice" } });
  // Newest first, and only these: old ones stay in storage and must not push out new ones.
  const since = new Date(Date.now() - ALERT_MS).toISOString();
  const back = await rows({ where: { reason: { in: ["refund_failed", "refund_voided"] }, updatedAt: { gte: since } }, orderBy: { updatedAt: "desc" } });
  const unsettled = await rows({ where: { reason: { in: UNSETTLED.map(status => `payment_${status}`) }, updatedAt: { gte: since } }, orderBy: { updatedAt: "desc" } });

  // The store may have switched accounts since checkout. Group by the attempt's mode before shortening the order list.
  type Message = Pick<Notice, "title" | "description">;
  const warnings: Block[] = [], tests: Block[] = [];
  function add(group: DirectAttemptRecord[], live: Message, test: Message) {
    const liveRows = group.filter(row => row.mode === "live"), testRows = group.filter(row => row.mode === "test");
    if (liveRows.length) warnings.push({ type: "banner", variant: "alert", title: live.title,
      description: `${orders(liveRows, "Live order")}: ${live.description}` });
    if (testRows.length) tests.push({ type: "banner", variant: "default", title: test.title,
      description: `${orders(testRows, "Order")}: ${test.description} No real money moved.` });
  }
  add(twice, {
    title: "A checkout was paid twice",
    description: "the shopper paid more than once. Refund the extra payment in the Authorize.net Merchant Interface. Payments never does that by itself. This notice goes away once Payments sees the refund.",
  }, {
    title: "A test checkout was paid twice",
    description: "void or refund the extra test payment in the Authorize.net sandbox to clear this notice.",
  });
  add(unsettled, {
    title: "A payment never reached you",
    description: "the card was approved, then the payment failed to settle or was returned at Authorize.net, so you don't have the money. Commerce still shows it as paid. Don't ship before the shopper has paid another way. This notice goes away if the payment settles after all, or after 90 days.",
  }, {
    title: "A test payment failed or was returned",
    description: "Authorize.net approved the test card, but the payment failed to settle or was returned. Commerce still shows it as paid.",
  });
  for (const provider of ["stripe", "authorize_net"] as const) {
    add(back.filter(row => row.provider === provider), {
      title: "A refund didn't reach the shopper",
      description: `the refund was made, then failed or was cancelled at ${NAMES[provider]}, so the money is still yours. Commerce still shows it as refunded. Pay the shopper back another way. This notice stays for 90 days.`,
    }, {
      title: "A test refund didn't go through",
      description: `the test refund failed or was cancelled at ${NAMES[provider]}. Commerce still shows the refund.`,
    });
  }
  return [...warnings, ...tests];
}

const POLLED = "Payment updates: checked every minute, if your store is set up for it.";
const LOCAL = "updates to a public HTTPS address, and this store doesn't have one.";

function updatesText(webhook: SavedWebhook | null, siteUrl: string): string {
  const url = publicWebhookUrl(siteUrl);
  if (webhook?.endpointId === null) return "Payment updates: Stripe sends them through the webhook you set up.";
  // One made for an address this store no longer has reaches nobody here.
  if (webhook && webhook.url === url) return "Payment updates: Stripe sends them to your store as they happen.";
  return url
    ? `${POLLED} Payments couldn't set up a webhook in Stripe. To get updates at once, select Check Stripe to try again. If that doesn't help, give the key write access to Webhook Endpoints first.`
    : `${POLLED} Stripe can only send ${LOCAL}`;
}

function anetUpdatesText(webhook: AnetKeys["webhook"], siteUrl: string): string {
  const url = publicWebhookUrl(siteUrl, ANET_WEBHOOK_PATH);
  if (webhook && webhook.url === url) {
    return "Payment updates: Authorize.net sends them to your store. Authorize.net turns this off after 10 failed deliveries. Payments looks once a day and turns it back on; Check Authorize.net does it right away.";
  }
  return url
    ? `${POLLED} Payments couldn't set up a webhook in Authorize.net. Select Check Authorize.net to try again, or add one under Account > Webhooks for ${url}`
    : `${POLLED} Authorize.net can only send ${LOCAL}`;
}

async function hasProofKey(ctx: Context): Promise<boolean> {
  try {
    parseHostProofKeyRing(await ctx.settings.get<string>(HOST_PROOF_KEY_SETTING) ?? "");
    return true;
  } catch { return false; }
}

async function render(ctx: Context, saved: Present, notices: Block[], unfinished = false): Promise<Screen> {
  if (saved.state === "draining") {
    return setup([...notices, ...drainingBlocks(saved.draining)]);
  }
  const provider = providerOf(saved);
  const name = NAMES[provider];
  const [now, anyway] = DISCONNECT[provider];
  const disconnect = {
    type: "button", label: unfinished ? "Disconnect anyway" : `Disconnect ${name}`, style: "danger",
    action_id: unfinished ? anyway : now,
    confirm: {
      title: `Disconnect ${name}?`, confirm: "Disconnect", deny: "Keep it", style: "danger",
      text: `Payments removes the saved key. Shoppers can't pay until you save one again, and refunds and disputes on earlier payments won't be recorded until then. Your ${name} account isn't changed.`,
    },
  };
  if (saved.state !== "saved") {
    return { blocks: [
      HEADER, ...notices,
      { type: "banner", variant: "error", title: `The saved ${name} key can't be used`, description: "It was changed outside this page, so Payments won't use it. Paste your key again." },
      provider === "stripe" ? keyForm("Save Stripe key") : anetForm("Save Authorize.net keys"),
      { type: "actions", elements: [disconnect] },
    ] };
  }

  const { keys } = saved;
  const { mode, ready } = keys;
  const live = mode === "live";
  const proofKey = await hasProofKey(ctx);
  const isAnet = keys.provider === "authorize_net";
  const banner = isAnet && !ready
    ? { variant: "alert", title: "Your Authorize.net account is in Test Mode", description: "It only pretends to take payments. Turn it off in the Merchant Interface under Account > Test Mode, then select Check Authorize.net. Checkout stays closed until then." }
    : !ready && live
      ? { variant: "alert", title: "Finish your Stripe account", description: "Stripe needs more from you before this account can take payments and pay them out. Open your Stripe Dashboard, finish what it lists, then select Check Stripe. Checkout stays closed until then." }
      : !proofKey
        ? { variant: "alert", title: `${name} is connected, but checkout is closed`, description: "Your store hasn't given Payments its proof key yet. The store sets it by itself, and checkout can't start without it." }
        : { variant: "default", title: `${name} connected: ${mode} mode`, description: live ? "Shoppers pay with real cards." : `Only ${name}'s test cards work. When you're ready to sell, disconnect it and save a live key.` };
  return { blocks: [
    HEADER, ...notices,
    { type: "banner", ...banner },
    { type: "fields", fields: [
      isAnet ? { label: "Merchant ID", value: keys.merchantId } : { label: "Stripe account", value: keys.accountId },
      { label: "Mode", value: live ? "Live" : "Test" },
      { label: "Key", value: "Saved and encrypted. It is never shown again." },
    ] },
    ...(!isAnet && !ready && !live ? [{ type: "section", text: "Test payments work now. Before you go live, finish setting up this account in your Stripe Dashboard." }] : []),
    { type: "section", text: isAnet ? anetUpdatesText(keys.webhook, ctx.site.url) : updatesText(keys.webhook, ctx.site.url) },
    ...drainingBlocks(saved.draining),
    isAnet ? anetForm("Save changes", keys) : keyForm("Save changes", true),
    { type: "actions", elements: [
      { type: "button", label: `Check ${name}`, action_id: isAnet ? ACTIONS.checkAnet : ACTIONS.check },
      isAnet
        ? { type: "link", label: "Open Merchant Interface", target: { kind: "external", url: live ? "https://account.authorize.net/" : "https://sandbox.authorize.net/" } }
        : { type: "link", label: "Open Stripe Dashboard", target: { kind: "external", url: DASHBOARD_URL } },
      disconnect,
    ] },
  ] };
}

const CHANGED = problem("Someone else changed this page", `Look at the current settings, then try again. ${NOT_SAVED}`);
const saveEnvelope = (ctx: Context, revision: string | null, active: DirectKey | null, draining: DirectKey[]) =>
  ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, revision, serializeProviderKeys(active, draining));

const DRAINING_FULL = problem(
  "Too many draining accounts",
  `Four outgoing accounts are already draining unfinished work. Wait for one to finish or select Remove draining key first. ${NOT_SAVED}`,
);

async function nextDrainingForSwitch(ctx: Context, saved: SavedKeys, nextActive: DirectKey): Promise<{ ok: true; draining: DirectKey[] } | { ok: false; notice: Notice }> {
  const existing = drainingOf(saved).filter(item =>
    item.binding !== nextActive.binding && !sameAccountIdentity(keyIdentity(item), keyIdentity(nextActive)));
  if (saved.state !== "saved") return { ok: true, draining: existing };
  const cur = saved.active;
  if (sameAccountIdentity(keyIdentity(cur), keyIdentity(nextActive))) return { ok: true, draining: existing };
  // D18: retain outgoing key when open attempts, operations, or ledger rows remain for its account.
  if (await unfinishedWorkFor(directStorage(ctx.storage), keyIdentity(cur))) {
    if (wouldOverflowDraining(existing, cur, nextActive)) return { ok: false, notice: DRAINING_FULL };
    return { ok: true, draining: dedupeDraining([cur, ...existing], nextActive) };
  }
  return { ok: true, draining: existing };
}

async function deleteWebhookIfOurs(ctx: Context, key: DirectKey): Promise<boolean> {
  const ours = (path: string) => key.webhook?.url && key.webhook.url === publicWebhookUrl(ctx.site.url, path);
  const fetch = (url: string, init?: RequestInit) => ctx.http!.fetch(url, init);
  try {
    if (key.provider === "stripe" && key.webhook?.endpointId && ours(STRIPE_WEBHOOK_PATH)) {
      await createStripeClient(fetch, key.key).deleteWebhook(key.webhook.endpointId);
    } else if (key.provider === "authorize_net" && key.webhook && ours(ANET_WEBHOOK_PATH)) {
      await createAnetClient(fetch, key).webhooks("DELETE", key.webhook.webhookId);
    }
    return true;
  } catch {
    return false;
  }
}

/** Read the key's account, set up its webhook, then save both in one write (draining outgoing account if open work exists). */
async function connect(ctx: Context, saved: SavedKeys, key: string, pastedSecret: string): Promise<Notice> {
  const mode = stripeKeyMode(key);
  if (!mode) {
    return problem("That isn't a Stripe secret key", `Copy the secret key from Developers > API keys in your Stripe Dashboard. A publishable key won't work here. ${NOT_SAVED}`);
  }
  if (pastedSecret && !isWebhookSecret(pastedSecret)) {
    return problem("That isn't a webhook signing secret", `Copy it from the webhook in your Stripe Dashboard, or from stripe listen. ${NOT_SAVED}`);
  }
  const current = saved.state === "saved" && saved.keys.provider === "stripe" ? saved.keys : null;

  const stripe = createStripeClient((url, init) => ctx.http!.fetch(url, init), key);
  let account: StripeAccount;
  try {
    account = await stripe.account();
  } catch (error) {
    if (error instanceof StripeError) return describeAccountFailure(error);
    throw error;
  }
  let missing: string[];
  try {
    missing = await stripe.missingReads();
  } catch (error) {
    if (error instanceof StripeError) return describeAccountFailure(error);
    throw error;
  }
  if (missing.length > 0) {
    return problem("This key can't read your payments",
      `A shopper could pay and your store would never know. In your Stripe Dashboard, give the restricted key read access to: ${missing.join(", ")}. Then try again, or use your secret key. ${NOT_SAVED}`);
  }

  const sameCurrent = current !== null && current.mode === mode && current.accountId === account.id;
  const matchingDraining = drainingOf(saved).find(
    (item): item is StripeKeys => item.provider === "stripe" && item.mode === mode && item.accountId === account.id,
  ) ?? null;
  const prior = sameCurrent ? current : matchingDraining;
  const url = publicWebhookUrl(ctx.site.url);
  // Keep a webhook that still fits: one the owner pasted, or ours for this same address.
  let webhook = prior?.webhook && (prior.webhook.endpointId === null || prior.webhook.url === url) ? prior.webhook : null;
  let made: string | null = null;
  let stale: string[] = [];
  let lost = false;
  if (pastedSecret) {
    if (webhook?.endpointId) stale = [webhook.endpointId];
    webhook = { secret: pastedSecret, endpointId: null, url: null };
  } else if (url && webhook?.endpointId !== null) {
    try {
      const setup = await ensureStripeWebhook(stripe, url, webhook, `dinkus-webhook-${crypto.randomUUID()}`);
      webhook = setup.webhook;
      stale = setup.stale;
      if (setup.created) made = webhook?.endpointId ?? null;
      lost = webhook === null;
    } catch (error) {
      if (!(error instanceof StripeError)) throw error;
    }
  }

  const keys: StripeKeys = {
    provider: "stripe", key, mode, accountId: account.id, binding: await keyBinding(key, account.id), ready: account.ready, webhook,
  };
  const drainPlan = await nextDrainingForSwitch(ctx, saved, keys);
  const remove = (id: string) => stripe.deleteWebhook(id).catch(() => null);
  if (!drainPlan.ok) {
    if (made) await remove(made);
    return drainPlan.notice;
  }
  const nextDraining = drainPlan.draining;
  if (!(await saveEnvelope(ctx, saved.revision, keys, nextDraining)).applied) {
    if (made) await remove(made);
    return CHANGED;
  }
  // Only now is the new secret safe, so only now can the old endpoints go.
  for (const id of stale) await remove(id);
  if (saved.state === "saved" && !sameAccountIdentity(keyIdentity(saved.active), keyIdentity(keys)) &&
      !nextDraining.some(item => item.binding === saved.active.binding)) {
    await deleteWebhookIfOurs(ctx, saved.active);
  }
  if (lost) {
    return { variant: "alert", title: "Stripe stopped sending payment updates",
      description: "The webhook Payments made was turned off, changed or deleted in Stripe, and a new one couldn't be made. Your key is saved and still works. Select Check Stripe to try again." };
  }
  const drained = nextDraining.length > drainingOf(saved).length;
  return {
    variant: "default",
    title: "Stripe key saved",
    description: `Payments checked it with Stripe: account ${account.id}, ${mode} mode.${drained ? " Previous account retained in draining state until open work finishes." : ""}`,
  };
}

function describeAnetFailure(error: unknown): Notice {
  const code = anetCode(error);
  if (code === "E00007") {
    return problem("Authorize.net didn't accept these keys", `Copy the API Login ID and Transaction Key again. A sandbox account's keys work only in test mode. ${NOT_SAVED}`);
  }
  if (code === "E00011") {
    return problem("Turn on the Transaction Details API", `Payments needs it to see whether a shopper paid. In the Authorize.net Merchant Interface, open Account > Transaction Details API and enable it, then save again. (E00011) ${NOT_SAVED}`);
  }
  return problem("Authorize.net couldn't be reached", `Try again in a minute. (${code}) ${NOT_SAVED}`);
}

/** Read the keys' own account, discover `publicClientKey`, prove its payments can be looked up, set up its webhook, then save it all in one write. */
async function connectAnet(ctx: Context, saved: SavedKeys, values: Record<string, unknown>): Promise<Notice> {
  const current = saved.state === "saved" && saved.keys.provider === "authorize_net" ? saved.keys : null;
  const mode = authorizeNetMode(values.mode);
  const apiLoginId = text(values.apiLoginId) || (current?.mode === mode ? current.apiLoginId : "");
  const transactionKey = text(values.transactionKey) || (current?.mode === mode ? current.transactionKey : "");
  const signatureKey = text(values.signatureKey) || (current?.mode === mode ? current.signatureKey : "");
  if (!apiLoginId || !transactionKey || !signatureKey) {
    return problem("Paste all three keys", NOT_SAVED);
  }
  if (!/^[0-9A-Fa-f]{128}$/.test(signatureKey)) {
    return problem("That isn't a Signature Key", `It has 128 characters, only digits and A to F. ${NOT_SAVED}`);
  }

  const anet = createAnetClient((url, init) => ctx.http!.fetch(url, init), { mode, apiLoginId, transactionKey });
  let ready: boolean, gatewayId: string, currencies: unknown, clientKey: string | null;
  try {
    const merchant = await anet.merchant();
    ({ currencies } = merchant);
    gatewayId = String(merchant.gatewayId);
    clientKey = extractPublicClientKey(merchant);
    ready = merchant.isTestMode !== true && merchant.isTestMode !== "true";
    // It is part of every payment record, so an unreadable one is an error and never a placeholder.
    if (!/^\d{1,20}$/.test(gatewayId)) throw new AuthorizeNetError("account_unreadable");
    await anet.transactions({}, 1, 1);
  } catch (error) {
    return describeAnetFailure(error);
  }
  const merchantId = text(values.merchantId) || gatewayId;
  if (merchantId !== gatewayId) return problem("That Merchant ID doesn't match", `Authorize.net says these keys belong to account ${gatewayId}. Enter that number, or leave the field empty. ${NOT_SAVED}`);
  if (!Array.isArray(currencies) || !currencies.includes("USD")) return problem("This account doesn't take US dollars", `Checkout is in US dollars only. ${NOT_SAVED}`);
  const facts = { provider: "authorize_net" as const, mode, merchantId, apiLoginId, transactionKey, signatureKey };
  try { checkAuthorizeNetAccount(facts); } catch { return problem("Those keys don't fit together", `Copy each one into its own field again. ${NOT_SAVED}`); }

  const sameCurrent = current !== null && current.mode === mode && current.merchantId === merchantId;
  const url = publicWebhookUrl(ctx.site.url, ANET_WEBHOOK_PATH);
  let webhook = sameCurrent && current?.webhook?.url === url ? current.webhook : null;
  let lost = false;
  if (url) {
    try {
      const { webhook: working } = await ensureAnetWebhook(anet, url);
      lost = webhook !== null && working === null;
      webhook = working;
    } catch (error) {
      anetCode(error);
    }
  }
  const resolvedClientKey = clientKey ?? (sameCurrent ? current?.clientKey ?? null : null);
  const keys: AnetKeys = {
    ...facts, ...(resolvedClientKey ? { clientKey: resolvedClientKey } : {}), binding: await anetBinding(facts), ready, webhook,
  };
  const drainPlan = await nextDrainingForSwitch(ctx, saved, keys);
  if (!drainPlan.ok) return drainPlan.notice;
  const nextDraining = drainPlan.draining;
  if (!(await saveEnvelope(ctx, saved.revision, keys, nextDraining)).applied) return CHANGED;
  if (saved.state === "saved" && !sameAccountIdentity(keyIdentity(saved.active), keyIdentity(keys)) &&
      !nextDraining.some(item => item.binding === saved.active.binding)) {
    await deleteWebhookIfOurs(ctx, saved.active);
  }
  if (lost) {
    return { variant: "alert", title: "Authorize.net stopped sending payment updates",
      description: "Its webhook was turned off, changed or deleted, and couldn't be repaired. Your keys are saved and still work. Select Check Authorize.net to try again." };
  }
  const drained = nextDraining.length > drainingOf(saved).length;
  return {
    variant: "default",
    title: "Authorize.net keys saved",
    description: `Account ${merchantId}, ${mode} mode.${drained ? " Previous account retained in draining state until open work finishes." : ""}`,
  };
}

/** Is a checkout, refund or payment record still waiting for something? */
async function unfinishedWork(ctx: Context): Promise<boolean> {
  const { attempts, operations, ledger } = directStorage(ctx.storage);
  for (const rows of [attempts, operations, ledger]) {
    const { items } = await rows.query({ where: { dueAt: { lte: "9999" } }, limit: 1 });
    if (items.length > 0) return true;
  }
  return false;
}

async function disconnect(ctx: Context, saved: Exclude<Present, { state: "draining" }>): Promise<Notice> {
  const keys = saved.state === "saved" ? saved.keys : null;
  const name = NAMES[providerOf(saved)];
  const existingDraining = saved.state === "saved" ? saved.draining : [];
  const shouldDrain = keys !== null && await unfinishedWorkFor(directStorage(ctx.storage), keyIdentity(keys));
  if (shouldDrain && keys) {
    if (wouldOverflowDraining(existingDraining, keys, null)) return DRAINING_FULL;
    const nextDraining = dedupeDraining([keys, ...existingDraining], null);
    if (!(await saveEnvelope(ctx, saved.revision, null, nextDraining)).applied) {
      return problem("Someone else changed this page", "Look at the current settings, then try again. Nothing was disconnected.");
    }
    const id = keyIdentity(keys);
    return {
      variant: "alert",
      title: `${name} disconnected (draining open work)`,
      description: `New checkouts are closed. Key for ${id.provider} (${id.merchantAccountId}, ${id.mode}) and its webhook are retained until open payments, refunds, and records finish.`,
    };
  }
  if (existingDraining.length > 0) {
    if (!(await saveEnvelope(ctx, saved.revision, null, existingDraining)).applied) {
      return problem("Someone else changed this page", "Look at the current settings, then try again. Nothing was disconnected.");
    }
  } else if (!(await ctx.settings.compareAndDelete(PROVIDER_KEYS_SETTING, saved.revision)).applied) {
    return problem("Someone else changed this page", "Look at the current settings, then try again. Nothing was disconnected.");
  }
  const done: Notice = { variant: "default", title: `${name} disconnected`, description: "The saved key was removed from this store." };
  if (keys && !(await deleteWebhookIfOurs(ctx, keys))) {
    const where = name === "Stripe" ? "in your Stripe Dashboard; delete it under Developers > Webhooks" : "in the Merchant Interface; delete it under Account > Webhooks";
    return { ...done, variant: "alert", description: `${done.description} Its webhook is still ${where}.` };
  }
  return done;
}

async function removeDrainingKey(ctx: Context, saved: SavedKeys, bindingPrefix: string): Promise<Notice> {
  if (saved.state !== "saved" && saved.state !== "draining") return CHANGED;
  const target = saved.draining.find(item => item.binding.startsWith(bindingPrefix));
  if (!target) return CHANGED;
  const active = saved.state === "saved" ? saved.active : null;
  const nextDraining = saved.draining.filter(item => item.binding !== target.binding);
  if (!active && nextDraining.length === 0) {
    if (!(await ctx.settings.compareAndDelete(PROVIDER_KEYS_SETTING, saved.revision)).applied) return CHANGED;
  } else if (!(await saveEnvelope(ctx, saved.revision, active, nextDraining)).applied) {
    return CHANGED;
  }
  const sharedWithActive = active !== null && sameAccountIdentity(keyIdentity(active), keyIdentity(target));
  if (!sharedWithActive) await deleteWebhookIfOurs(ctx, target);
  const id = keyIdentity(target);
  return {
    variant: "default",
    title: "Draining key removed",
    description: `Removed ${id.provider} (${id.merchantAccountId}, ${id.mode}) from draining keys.`,
  };
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Handle one request to the settings page and draw it. */
export async function directScreen(ctx: Context, input: Record<string, unknown>): Promise<Screen> {
  const saved = await readProviderKeys(ctx.settings);
  const action = input.type === "form_submit" || input.type === "block_action" ? input.action_id : undefined;
  const values = typeof input.values === "object" && input.values !== null ? input.values as Record<string, unknown> : {};
  let notice: Notice | undefined;
  let unfinished = false;
  const isRemoveDraining = typeof action === "string" && action.startsWith(REMOVE_DRAINING_PREFIX);
  const handled = isRemoveDraining || Object.values(ACTIONS).some(known => known === action);

  if (isRemoveDraining) {
    notice = await removeDrainingKey(ctx, saved, action.slice(REMOVE_DRAINING_PREFIX.length));
  } else if (action === ACTIONS.save) {
    // With a key saved, the form can add just the signing secret.
    const secret = text(values.webhookSecret);
    const key = text(values.stripeKey) || (secret && saved.state === "saved" && saved.keys.provider === "stripe" ? saved.keys.key : "");
    notice = await connect(ctx, saved, key, secret);
  } else if (action === ACTIONS.saveAnet) {
    notice = await connectAnet(ctx, saved, values);
  } else if (action === ACTIONS.check && saved.state === "saved" && saved.keys.provider === "stripe") {
    notice = await connect(ctx, saved, saved.keys.key, "");
    if (notice.variant === "default") notice = { ...notice, title: "Stripe checked" };
  } else if (action === ACTIONS.checkAnet && saved.state === "saved" && saved.keys.provider === "authorize_net") {
    notice = await connectAnet(ctx, saved, { mode: saved.keys.mode });
    if (notice.variant === "default") notice = { ...notice, title: "Authorize.net checked" };
  } else if (saved.state !== "none" && saved.state !== "draining" && typeof action === "string" && DISCONNECT[providerOf(saved)].includes(action)) {
    unfinished = action === DISCONNECT[providerOf(saved)][0] && await unfinishedWork(ctx);
    notice = unfinished
      ? { variant: "alert", title: "Some payments aren't finished", description: "A checkout, refund or payment record is still open. If you disconnect now, Payments retains this account's key in draining state until open work finishes. Wait for it, or select Disconnect anyway." }
      : await disconnect(ctx, saved);
  }

  const latest = handled ? await readProviderKeys(ctx.settings) : saved;
  const banners = [...(notice ? [{ type: "banner", ...notice }] : []), ...await alerts(ctx)];
  return latest.state === "none" ? setup(banners) : render(ctx, latest, banners, unfinished);
}
