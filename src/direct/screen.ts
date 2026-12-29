import type { PluginContext } from "emdash/plugin";
import { AuthorizeNetError, authorizeNetMode } from "../authorize-net/checkout.js";
import { checkAuthorizeNetAccount } from "../authorize-net/config.js";
import { anetCode, ANET_WEBHOOK_PATH, createAnetClient, ensureAnetWebhook, extractPublicClientKey, UNSETTLED } from "./anet.js";
import { HOST_PROOF_KEY_SETTING, parseHostProofKeyRing } from "./evidence.js";
import {
  anetBinding, dedupeDraining, findKeyForIdentity, keyBinding, keyIdentity, PROVIDER_KEYS_SETTING, readProviderKeys, sameAccountIdentity, serializeProviderKeys, wouldOverflowDraining,
  type AnetKeys, type AnetSecrets, type DirectKey, type SavedKeys, type StripeKeys,
} from "./keys.js";
import { directStorage, unfinishedWorkFor } from "./ledger.js";
import { deleteOwnedWebhook } from "./reconcile.js";
import {
  createStripeClient, ensureStripeWebhook, isWebhookSecret, publicWebhookUrl, StripeError, stripeKeyMode,
  type SavedWebhook, type StripeAccount,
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

const ban = (variant: Notice["variant"], title: string, description: string): Block => ({ type: "banner", variant, title, description });
const sec = (text: string): Block => ({ type: "section", text });
const acts = (...elements: Block[]): Block => ({ type: "actions", elements });
const btn = (action_id: string, label: string, extra: Record<string, unknown> = {}): Block => ({ type: "button", action_id, label, ...extra });
const dangerBtn = (id: string, label: string, title: string, confirm: string, deny: string, text: string) =>
  btn(id, label, { style: "danger", confirm: { title, confirm, deny, style: "danger", text } });

const keyLabel = (key: DirectKey) => { const id = keyIdentity(key); return `${id.provider} (${id.merchantAccountId}, ${id.mode})`; };
/** Zero-secret draining account status banners + explicit Remove draining key danger override (D18). */
function drainingBlocks(draining: DirectKey[]): Block[] {
  const blocks: Block[] = [];
  for (const key of draining) {
    const label = keyLabel(key);
    blocks.push(
      ban("alert", `Draining outgoing key: ${label}`,
        "Retained so open checkouts, refunds, voids, and webhooks for this account finish safely. New checkouts use the active account only. It is removed automatically once open work reaches zero."),
      acts(dangerBtn(`${REMOVE_DRAINING_PREFIX}${key.binding.slice(0, 16)}`, "Remove draining key",
        `Remove draining key for ${label}?`, "Remove draining key", "Keep draining",
        `Removing ${label} stops webhooks, cancels, refunds, and reconciliation for any remaining open work on this account.`)),
    );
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

const secret = (action_id: string, label: string, has_value: boolean) => ({ type: "secret_input", action_id, has_value, label });
const formBlock = (block_id: string, fields: Block[], label: string, action_id: string): Block =>
  ({ type: "form", block_id, fields, submit: { label, action_id } });

/** It never holds a saved value. */
const keyForm = (label: string, replacing = false): Block => formBlock("stripe-key", [
  secret("stripeKey", `${replacing ? "Replace the key: " : ""}Stripe secret key (starts with sk_) or restricted key (starts with rk_)`, replacing),
  secret("webhookSecret", "Webhook signing secret (optional: only for a webhook you set up yourself, such as stripe listen on your computer)", false),
], label, ACTIONS.save);

/** Leaving a saved secret empty keeps it. Only the Merchant ID, which is not a secret, is filled in. */
function anetForm(label: string, saved?: AnetKeys): Block {
  const secField = (id: string, name: string) => secret(id, `${saved ? "Replace the " : ""}${name}`, Boolean(saved));
  return formBlock("authorize-net-keys", [
    { type: "select", action_id: "mode", label: "Mode", initial_value: saved?.mode ?? "test",
      options: [{ label: "Test (sandbox account)", value: "test" }, { label: "Live (real cards)", value: "live" }] },
    { type: "text_input", action_id: "merchantId", initial_value: saved?.merchantId ?? "",
      label: "Merchant ID (optional: your Payment Gateway ID)" },
    secField("apiLoginId", "API Login ID"),
    secField("transactionKey", "Transaction Key"),
    secField("signatureKey", "Signature Key"),
  ], label, ACTIONS.saveAnet);
}

const HEADER = { type: "header", text: "Payment setup" };
export const UNREADABLE: Screen = { blocks: [HEADER, ban("error", "Payment settings couldn't be read", "Reload this page to see what is saved before trying again.")] };

/** Nothing is saved: a new store, one that disconnected, or one that used DinkusKit Connect up to v0.6.1. */
const setup = (banners: Block[]): Screen => ({ blocks: [
  HEADER, ...banners,
  ban("default", "Connect your payment account", "Use your own Stripe or Authorize.net account. Your store talks to it directly, and the money goes straight to you. If this store used DinkusKit Connect before, save your own keys here instead."),
  sec("Stripe: paste one key. Payments reads your account and sets up payment updates for you."),
  keyForm("Save Stripe key"),
  { type: "divider" },
  sec("Authorize.net: paste three keys. They are in the Merchant Interface under Account > API Credentials & Keys."),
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
  const since = new Date(Date.now() - ALERT_MS).toISOString(), recent = { updatedAt: { gte: since } }, desc = { updatedAt: "desc" as const };
  const back = await rows({ where: { reason: { in: ["refund_failed", "refund_voided"] }, ...recent }, orderBy: desc });
  const unsettled = await rows({ where: { reason: { in: UNSETTLED.map(status => `payment_${status}`) }, ...recent }, orderBy: desc });

  // The store may have switched accounts since checkout. Group by the attempt's mode before shortening the order list.
  type Message = Pick<Notice, "title" | "description">;
  const warnings: Block[] = [], tests: Block[] = [];
  function add(group: DirectAttemptRecord[], live: Message, test: Message) {
    const liveRows = group.filter(row => row.mode === "live"), testRows = group.filter(row => row.mode === "test");
    if (liveRows.length) warnings.push(ban("alert", live.title, `${orders(liveRows, "Live order")}: ${live.description}`));
    if (testRows.length) tests.push(ban("default", test.title, `${orders(testRows, "Order")}: ${test.description} No real money moved.`));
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
  const disconnect = dangerBtn(unfinished ? anyway : now, unfinished ? "Disconnect anyway" : `Disconnect ${name}`,
    `Disconnect ${name}?`, "Disconnect", "Keep it",
    `Payments removes the saved key. Shoppers can't pay until you save one again, and refunds and disputes on earlier payments won't be recorded until then. Your ${name} account isn't changed.`);
  if (saved.state !== "saved") {
    return { blocks: [
      HEADER, ...notices,
      ban("error", `The saved ${name} key can't be used`, "It was changed outside this page, so Payments won't use it. Paste your key again."),
      provider === "stripe" ? keyForm("Save Stripe key") : anetForm("Save Authorize.net keys"),
      acts(disconnect),
    ] };
  }

  const { keys } = saved, { mode, ready } = keys, live = mode === "live", proofKey = await hasProofKey(ctx), isAnet = keys.provider === "authorize_net";
  const [bv, bt, bd]: [Notice["variant"], string, string] = isAnet && !ready
    ? ["alert", "Your Authorize.net account is in Test Mode", "It only pretends to take payments. Turn it off in the Merchant Interface under Account > Test Mode, then select Check Authorize.net. Checkout stays closed until then."]
    : !ready && live
      ? ["alert", "Finish your Stripe account", "Stripe needs more from you before this account can take payments and pay them out. Open your Stripe Dashboard, finish what it lists, then select Check Stripe. Checkout stays closed until then."]
      : !proofKey
        ? ["alert", `${name} is connected, but checkout is closed`, "Your store hasn't given Payments its proof key yet. The store sets it by itself, and checkout can't start without it."]
        : ["default", `${name} connected: ${mode} mode`, live ? "Shoppers pay with real cards." : `Only ${name}'s test cards work. When you're ready to sell, disconnect it and save a live key.`];
  const fld = (label: string, value: string) => ({ label, value });
  return { blocks: [
    HEADER, ...notices, ban(bv, bt, bd),
    { type: "fields", fields: [
      isAnet ? fld("Merchant ID", keys.merchantId) : fld("Stripe account", keys.accountId),
      fld("Mode", live ? "Live" : "Test"),
      fld("Key", "Saved and encrypted. It is never shown again."),
    ] },
    ...(!isAnet && !ready && !live ? [sec("Test payments work now. Before you go live, finish setting up this account in your Stripe Dashboard.")] : []),
    sec(isAnet ? anetUpdatesText(keys.webhook, ctx.site.url) : updatesText(keys.webhook, ctx.site.url)),
    ...drainingBlocks(saved.draining),
    isAnet ? anetForm("Save changes", keys) : keyForm("Save changes", true),
    acts(
      btn(isAnet ? ACTIONS.checkAnet : ACTIONS.check, `Check ${name}`),
      { type: "link", label: isAnet ? "Open Merchant Interface" : "Open Stripe Dashboard",
        target: { kind: "external", url: isAnet ? (live ? "https://account.authorize.net/" : "https://sandbox.authorize.net/") : DASHBOARD_URL } },
      disconnect,
    ),
  ] };
}

const staleNotice = (tail: string) => problem("Someone else changed this page", `Look at the current settings, then try again. ${tail}`);
const CHANGED = staleNotice(NOT_SAVED);
const writeEnvelope = (ctx: Context, revision: string | null, active: DirectKey | null, draining: DirectKey[]) =>
  !active && !draining.length && revision !== null ? ctx.settings.compareAndDelete(PROVIDER_KEYS_SETTING, revision)
    : ctx.settings.compareAndSet(PROVIDER_KEYS_SETTING, revision, serializeProviderKeys(active, draining));

const DRAINING_FULL = problem(
  "Too many draining accounts",
  `Four outgoing accounts are already draining unfinished work. Wait for one to finish or select Remove draining key first. ${NOT_SAVED}`,
);

const sameKey = (a: DirectKey, b: DirectKey) => sameAccountIdentity(keyIdentity(a), keyIdentity(b));
async function nextDrainingForSwitch(ctx: Context, saved: SavedKeys, nextActive: DirectKey): Promise<{ ok: true; draining: DirectKey[] } | { ok: false; notice: Notice }> {
  const existing = drainingOf(saved).filter(item => item.binding !== nextActive.binding && !sameKey(item, nextActive));
  if (saved.state !== "saved") return { ok: true, draining: existing };
  const cur = saved.active;
  if (sameKey(cur, nextActive)) return { ok: true, draining: existing };
  // D18: retain outgoing key when open attempts, operations, or ledger rows remain for its account.
  if (await unfinishedWorkFor(directStorage(ctx.storage), keyIdentity(cur))) {
    if (wouldOverflowDraining(existing, cur, nextActive)) return { ok: false, notice: DRAINING_FULL };
    return { ok: true, draining: dedupeDraining([cur, ...existing], nextActive) };
  }
  return { ok: true, draining: existing };
}

const httpFetch = (ctx: Context) => (url: string, init?: RequestInit) => ctx.http!.fetch(url, init);
const deleteWebhookIfOurs = (ctx: Context, key: DirectKey) =>
  deleteOwnedWebhook(httpFetch(ctx), ctx.site.url, key);

async function finishSwitch(ctx: Context, saved: SavedKeys, keys: DirectKey, rollback?: () => Promise<unknown>): Promise<{ ok: true; drained: boolean } | { ok: false; notice: Notice }> {
  const drainPlan = await nextDrainingForSwitch(ctx, saved, keys);
  if (!drainPlan.ok) { await rollback?.(); return drainPlan; }
  const nextDraining = drainPlan.draining;
  if (!(await writeEnvelope(ctx, saved.revision, keys, nextDraining)).applied) { await rollback?.(); return { ok: false, notice: CHANGED }; }
  if (saved.state === "saved" && !sameKey(saved.active, keys) &&
      !nextDraining.some(item => item.binding === saved.active.binding)) {
    await deleteWebhookIfOurs(ctx, saved.active);
  }
  return { ok: true, drained: nextDraining.length > drainingOf(saved).length };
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

  const stripe = createStripeClient(httpFetch(ctx), key);
  let account: StripeAccount, missing: string[];
  try {
    account = await stripe.account();
    missing = await stripe.missingReads();
  } catch (error) {
    if (error instanceof StripeError) return describeAccountFailure(error);
    throw error;
  }
  if (missing.length > 0) {
    return problem("This key can't read your payments",
      `A shopper could pay and your store would never know. In your Stripe Dashboard, give the restricted key read access to: ${missing.join(", ")}. Then try again, or use your secret key. ${NOT_SAVED}`);
  }

  const prior = findKeyForIdentity(saved, { provider: "stripe", mode, merchantAccountId: account.id }) as StripeKeys | null;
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
  const remove = (id: string) => stripe.deleteWebhook(id).catch(() => null);
  const sw = await finishSwitch(ctx, saved, keys, made ? () => remove(made) : undefined);
  if (!sw.ok) return sw.notice;
  for (const id of stale) await remove(id);
  return savedNotice(lost, sw.drained, "Stripe", "The webhook Payments made was turned off, changed or deleted in Stripe, and a new one couldn't be made. Your key is saved and still works. Select Check Stripe to try again.",
    "Stripe key saved", `Payments checked it with Stripe: account ${account.id}, ${mode} mode.`);
}

const savedNotice = (lost: boolean, drained: boolean, name: string, lostDesc: string, okTitle: string, okDesc: string): Notice => lost
  ? { variant: "alert", title: `${name} stopped sending payment updates`, description: lostDesc }
  : { variant: "default", title: okTitle, description: `${okDesc}${drained ? " Previous account retained in draining state until open work finishes." : ""}` };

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
  const val = (k: keyof AnetSecrets) => text(values[k]) || (current?.mode === mode ? current[k] : "");
  const apiLoginId = val("apiLoginId"), transactionKey = val("transactionKey"), signatureKey = val("signatureKey");
  if (!apiLoginId || !transactionKey || !signatureKey) {
    return problem("Paste all three keys", NOT_SAVED);
  }
  if (!/^[0-9A-Fa-f]{128}$/.test(signatureKey)) {
    return problem("That isn't a Signature Key", `It has 128 characters, only digits and A to F. ${NOT_SAVED}`);
  }

  const anet = createAnetClient(httpFetch(ctx), { mode, apiLoginId, transactionKey });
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
  const sw = await finishSwitch(ctx, saved, keys);
  if (!sw.ok) return sw.notice;
  return savedNotice(lost, sw.drained, "Authorize.net", "Its webhook was turned off, changed or deleted, and couldn't be repaired. Your keys are saved and still work. Select Check Authorize.net to try again.",
    "Authorize.net keys saved", `Account ${merchantId}, ${mode} mode.`);
}

async function disconnect(ctx: Context, saved: Exclude<Present, { state: "draining" }>): Promise<Notice> {
  const keys = saved.state === "saved" ? saved.keys : null;
  const name = NAMES[providerOf(saved)];
  const existingDraining = saved.state === "saved" ? saved.draining : [];
  const shouldDrain = keys !== null && await unfinishedWorkFor(directStorage(ctx.storage), keyIdentity(keys));
  const notDisc = () => staleNotice("Nothing was disconnected.");
  if (shouldDrain && keys) {
    if (wouldOverflowDraining(existingDraining, keys, null)) return DRAINING_FULL;
    const nextDraining = dedupeDraining([keys, ...existingDraining], null);
    if (!(await writeEnvelope(ctx, saved.revision, null, nextDraining)).applied) return notDisc();
    return {
      variant: "alert",
      title: `${name} disconnected (draining open work)`,
      description: `New checkouts are closed. Key for ${keyLabel(keys)} and its webhook are retained until open payments, refunds, and records finish.`,
    };
  }
  const cleared = await writeEnvelope(ctx, saved.revision, null, existingDraining);
  if (!cleared.applied) return notDisc();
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
  if (!(await writeEnvelope(ctx, saved.revision, active, nextDraining)).applied) return CHANGED;
  const sharedWithActive = active !== null && sameKey(active, target);
  if (!sharedWithActive) await deleteWebhookIfOurs(ctx, target);
  return {
    variant: "default",
    title: "Draining key removed",
    description: `Removed ${keyLabel(target)} from draining keys.`,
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

  const checkNotice = async (run: Promise<Notice>, title: string) => {
    const n = await run;
    return n.variant === "default" ? { ...n, title } : n;
  };
  const sKey = saved.state === "saved" ? saved.keys : null;
  if (isRemoveDraining) {
    notice = await removeDrainingKey(ctx, saved, action.slice(REMOVE_DRAINING_PREFIX.length));
  } else if (action === ACTIONS.save) {
    // With a key saved, the form can add just the signing secret.
    const secret = text(values.webhookSecret);
    const key = text(values.stripeKey) || (secret && sKey?.provider === "stripe" ? sKey.key : "");
    notice = await connect(ctx, saved, key, secret);
  } else if (action === ACTIONS.saveAnet) {
    notice = await connectAnet(ctx, saved, values);
  } else if (action === ACTIONS.check && sKey?.provider === "stripe") {
    notice = await checkNotice(connect(ctx, saved, sKey.key, ""), "Stripe checked");
  } else if (action === ACTIONS.checkAnet && sKey?.provider === "authorize_net") {
    notice = await checkNotice(connectAnet(ctx, saved, { mode: sKey.mode }), "Authorize.net checked");
  } else if (saved.state !== "none" && saved.state !== "draining" && typeof action === "string" && DISCONNECT[providerOf(saved)].includes(action)) {
    unfinished = action === DISCONNECT[providerOf(saved)][0] && await unfinishedWorkFor(directStorage(ctx.storage));
    notice = unfinished
      ? { variant: "alert", title: "Some payments aren't finished", description: "A checkout, refund or payment record is still open. If you disconnect now, Payments retains this account's key in draining state until open work finishes. Wait for it, or select Disconnect anyway." }
      : await disconnect(ctx, saved);
  }

  const latest = handled ? await readProviderKeys(ctx.settings) : saved;
  const banners = [...(notice ? [ban(notice.variant, notice.title, notice.description)] : []), ...await alerts(ctx)];
  return latest.state === "none" ? setup(banners) : render(ctx, latest, banners, unfinished);
}
