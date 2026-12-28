/*
 * Authorize.net, standing in: the few calls Payments uses, with the rules that
 * matter here. JSON starts with a byte order mark, fields must come in the
 * schema's order, a declined or voided payment reports a settled amount of 0, a
 * held payment is only in the held list, and a void has the payment's own number.
 * Every value is synthetic.
 */
import { lock as stripeLock } from "./fake-stripe.js";

type Item = Record<string, unknown>;
export const LOGIN = "demo-login";
export const TRANSACTION_KEY = "demo-tx";
export const MERCHANT = "100001";
export const OTHER_MERCHANT = "100002";
export const LIVE_LOGIN = "demo-live";
/** 128 hex characters, like a real one, made at run time so no scanner takes it for a real key. */
export const hexKey = (byte: number) => [...new Uint8Array(64).fill(byte)].map(value => value.toString(16).padStart(2, "0")).join("");
export const SIGNATURE_KEY = hexKey(0x55);
export const OTHER_SIGNATURE_KEY = hexKey(0x66);
export const ANET_WEBHOOK_URL = "https://shop.example/webhooks/payments/authorize-net";

const HOSTS: Record<string, "test" | "live"> = { "https://apitest.authorize.net": "test", "https://api.authorize.net": "live" };
/** The order Authorize.net's schema gives the fields used here. It refuses every other order. */
const ORDER = ["merchantAuthentication", "refId", "batchId", "includeStatistics", "firstSettlementDate", "lastSettlementDate", "transId", "status",
  "sorting", "paging", "transactionRequest", "hostedPaymentSettings"];
const TRANSACTION_ORDER = ["transactionType", "amount", "payment", "refTransId", "order", "tax", "transactionSettings"];
const inOrder = (value: Item, order: string[]) => {
  const at = Object.keys(value).filter(key => value[key] !== undefined).map(key => order.indexOf(key));
  return at.every((position, index) => position >= 0 && (index === 0 || position > at[index - 1]));
};

export interface AnetRequest {
  /** The API call's name, or `GET webhooks`. */
  name: string;
  mode: "test" | "live";
  body: Item;
  redirect: string | undefined;
}
export interface Transaction {
  transId: string;
  status: string;
  type: string;
  code: number;
  invoice?: string;
  amount: number;
  /** When it differs from `amount`, which is then what settles. */
  authorized?: number;
  submittedAt: number;
  settledAt?: number;
  batchId?: string;
  refTransId?: string;
  card?: string;
}

export function fakeAnet(now: () => number = Date.now) {
  let serial = 0;
  const utc = (time: number) => `${new Date(time).toISOString().slice(0, 19)}Z`;
  const anet = {
    accounts: new Map<string, Item>([
      [LOGIN, { transactionKey: TRANSACTION_KEY, mode: "test", gatewayId: MERCHANT }],
      ["demo-other", { transactionKey: TRANSACTION_KEY, mode: "test", gatewayId: OTHER_MERCHANT }],
      [LIVE_LOGIN, { transactionKey: TRANSACTION_KEY, mode: "live", gatewayId: MERCHANT }],
    ]),
    requests: [] as AnetRequest[],
    /** Calls to another address. They fail, but a page could hide that, so they are kept. */
    elsewhere: [] as string[],
    tokens: [] as Array<{ token: string; invoice: string; amount: number; at: number; body: Item }>,
    /** Most recent AcceptUI.js attempt started against this fake (fallback for `pay()` when no hosted token is minted). */
    lastAttempt: null as null | { invoice: string; amount: number },
    /** Optional scripted outcome for `createTransactionRequest` with `payment.opaqueData`. */
    nextChargeOutcome: "approved" as "approved" | "declined" | "held" | "error",
    /** Optional `publicClientKey` returned by `getMerchantDetailsRequest`. */
    publicClientKey: "demo-public-client-key-01" as string | null,
    /** Oldest first. */
    transactions: [] as Transaction[],
    webhooks: [] as Item[],
    /** The Transaction Details API, which the owner turns on. */
    detailsApi: true,
    /** The reference documents response codes as strings and shows numbers. */
    codesAsText: false,
    /** Runs before a request is served. An answer replaces Authorize.net's own; a throw is a lost connection. */
    before: undefined as undefined | ((request: AnetRequest) => Response | undefined),
    /** Runs after a request took effect. A throw loses the answer. */
    after: undefined as undefined | ((request: AnetRequest) => void),
    calls: () => anet.requests.map(request => request.name),
    count: (name: string) => anet.calls().filter(call => call === name).length,
    /** How many times a refund was asked for, whatever came of it. */
    sent: (type: string) => anet.requests.filter(({ body }) => (body.transactionRequest as Item | undefined)?.transactionType === type).length,
    find: (transId: string) => anet.transactions.find(item => item.transId === transId)!,
    error: (code: string, text = "synthetic private text") => reply({ messages: { resultCode: "Error", message: [{ code, text }] } }),
    add(changes: Partial<Transaction>): Transaction {
      const tx: Transaction = {
        transId: String(60_000_000_000 + ++serial), status: "capturedPendingSettlement", type: "authCaptureTransaction", code: 1,
        amount: 2500, submittedAt: now(), card: "XXXX1111", ...changes,
      };
      anet.transactions.push(tx);
      return tx;
    },
    /** The shopper submits a card on the newest form or AcceptUI.js attempt. */
    pay(changes: Partial<Transaction> = {}): Transaction {
      const form = anet.tokens.at(-1) ?? anet.lastAttempt;
      if (!form) throw new Error("no form token");
      return anet.add({ invoice: form.invoice, amount: form.amount, ...changes });
    },
    decline: () => anet.pay({ status: "declined", code: 2 }),
    hold: (status = "FDSPendingReview") => anet.pay({ status, code: 4 }),
    /** Everything captured or refunded so far settles in one new batch. */
    settle(batchId = String(7000 + ++serial)) {
      for (const tx of anet.transactions) {
        const next = ({ capturedPendingSettlement: "settledSuccessfully", refundPendingSettlement: "refundSettledSuccessfully", declined: "declined", voided: "voided" } as Record<string, string>)[tx.status];
        if (next && !tx.batchId) Object.assign(tx, { status: next, batchId, settledAt: now() });
      }
      return batchId;
    },
    /** A refund can be taken back in the Merchant Interface until it settles. */
    voidInInterface(transId: string) { anet.find(transId).status = "voided"; },
    refundInInterface: (transId: string, amount: number) =>
      anet.add({ type: "refundTransaction", status: "refundPendingSettlement", refTransId: transId, amount, invoice: undefined }),
    async fetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const mode = HOSTS[url.origin];
      if (!mode) {
        anet.elsewhere.push(url.origin);
        throw new Error(`reached ${url.origin}`);
      }
      const text = init.body === undefined || init.body === null ? "" : await new Response(init.body).text();
      const parsed = (text ? JSON.parse(text) : {}) as Item;
      const rest = url.pathname.startsWith("/rest/v1/webhooks");
      const name = rest ? `${init.method} webhooks` : Object.keys(parsed)[0];
      const request: AnetRequest = { name, mode, body: rest ? parsed : parsed[name] as Item, redirect: init.redirect };
      anet.requests.push(request);
      const early = anet.before?.(request);
      if (early) return early;
      const answer = rest ? serveWebhooks(init, url, parsed, mode) : serve(name, request.body, mode);
      anet.after?.(request);
      return answer;
    },
  };

  /** Authorize.net's JSON really does start this way. */
  const reply = (body: unknown, status = 200) => new Response(`﻿${JSON.stringify(body)}`, { status, headers: { "content-type": "application/json" } });
  const ok = (body: Item) => reply({ ...body, messages: { resultCode: "Ok", message: [{ code: "I00001", text: "Successful." }] } });
  const signedIn = (login: unknown, key: unknown, mode: string) => {
    const account = anet.accounts.get(String(login));
    return account && account.transactionKey === key && account.mode === mode ? account : null;
  };
  const isTaken = (tx: Transaction) => !["declined", "voided", "expired", "settlementError"].includes(tx.status);
  const isVoid = (tx: Transaction) => tx.status === "voided";
  const summary = (tx: Transaction): Item => ({
    transId: tx.transId, submitTimeUTC: utc(tx.submittedAt), transactionStatus: tx.status, ...(tx.invoice ? { invoiceNumber: tx.invoice } : {}),
    accountType: "Visa", accountNumber: tx.card, settleAmount: isTaken(tx) ? tx.amount / 100 : 0,
  });
  function list(items: Transaction[], body: Item): Response {
    const { limit, offset } = body.paging as { limit: number; offset: number };
    const sorted = [...items].sort((a, b) => b.submittedAt - a.submittedAt || Number(b.transId) - Number(a.transId));
    const page = sorted.slice((offset - 1) * limit, offset * limit);
    // With nothing to list there is no `transactions` field at all.
    return page.length ? ok({ transactions: page.map(summary), totalNumInResultSet: sorted.length })
      : reply({ messages: { resultCode: "Ok", message: [{ code: "I00004", text: "No records found." }] } });
  }

  function serve(name: string, body: Item, mode: string): Response {
    const auth = body.merchantAuthentication as Item;
    const account = signedIn(auth?.name, auth?.transactionKey, mode);
    if (!account) return anet.error("E00007");
    const payment = body.transactionRequest as Item | undefined;
    if (!inOrder(body, ORDER) || (payment && !inOrder(payment, TRANSACTION_ORDER))) return anet.error("E00003");
    const reports = ["getTransactionDetailsRequest", "getUnsettledTransactionListRequest", "getSettledBatchListRequest", "getTransactionListRequest"];
    if (reports.includes(name) && !anet.detailsApi) return anet.error("E00011", "Access denied. You do not have the appropriate permissions.");
    switch (name) {
      case "getMerchantDetailsRequest":
        return ok({
          isTestMode: false, merchantName: "Demo", currencies: ["USD"],
          ...(anet.publicClientKey ? { publicClientKey: anet.publicClientKey } : {}),
          ...account, transactionKey: undefined, mode: undefined,
        });
      case "getHostedPaymentPageRequest": {
        const { order, amount } = payment as { order: Item; amount: string };
        const token = `demo-form-token-${String(++serial).padStart(4, "0")}`;
        anet.tokens.push({ token, invoice: String(order.invoiceNumber), amount: Math.round(Number(amount) * 100), at: now(), body });
        return ok({ token });
      }
      case "getUnsettledTransactionListRequest": {
        const held = (tx: Transaction) => tx.status.startsWith("FDS");
        return list(anet.transactions.filter(tx => !tx.batchId && held(tx) === (body.status === "pendingApproval")), body);
      }
      case "getSettledBatchListRequest": {
        const from = Date.parse(String(body.firstSettlementDate)), to = Date.parse(String(body.lastSettlementDate));
        if (!(from < to) || to - from > 31 * 86_400_000) return anet.error("E00013");
        const batches = new Map(anet.transactions.filter(tx => tx.batchId && tx.settledAt! >= from && tx.settledAt! <= to + 999)
          .map(tx => [tx.batchId, { batchId: tx.batchId, settlementTimeUTC: utc(tx.settledAt!), settlementState: "settledSuccessfully" }]));
        return batches.size ? ok({ batchList: [...batches.values()].reverse() }) : reply({ messages: { resultCode: "Ok", message: [{ code: "I00004", text: "No records found." }] } });
      }
      case "getTransactionListRequest": return list(anet.transactions.filter(tx => tx.batchId === body.batchId), body);
      case "getTransactionDetailsRequest": {
        const tx = anet.find(String(body.transId));
        if (!tx) return anet.error("E00040");
        return ok({ transaction: {
          transId: tx.transId, ...(tx.refTransId ? { refTransId: tx.refTransId } : {}), submitTimeUTC: utc(tx.submittedAt),
          transactionType: tx.type, transactionStatus: tx.status, responseCode: anet.codesAsText ? String(tx.code) : tx.code, authAmount: (tx.authorized ?? tx.amount) / 100, settleAmount: isTaken(tx) ? tx.amount / 100 : 0,
          ...(tx.batchId ? { batch: { batchId: tx.batchId, settlementTimeUTC: Number.isNaN(tx.settledAt) ? undefined : utc(tx.settledAt!), settlementState: "settledSuccessfully" } } : {}),
          ...(tx.invoice ? { order: { invoiceNumber: tx.invoice } } : {}), payment: { creditCard: { cardNumber: tx.card, expirationDate: "XXXX", cardType: "Visa" } },
        } });
      }
      case "createTransactionRequest": {
        const refuse = (errorCode: string) => reply({
          transactionResponse: { responseCode: "3", transId: "0", errors: [{ errorCode, errorText: "synthetic private text" }] },
          messages: { resultCode: "Error", message: [{ code: "E00027", text: "The transaction was unsuccessful." }] },
        });
        const approve = (transId: string, refTransID: string) =>
          ok({ transactionResponse: { responseCode: "1", transId, refTransID, messages: [{ code: "1", description: "Approved." }] }, refId: body.refId });
        const { transactionType, refTransId, amount, payment: card, order } = payment as Item;
        // AcceptUI.js SAQ-A tokenized authCaptureTransaction
        if (transactionType === "authCaptureTransaction" && (card as Item)?.opaqueData) {
          const invoice = String((order as Item)?.invoiceNumber ?? "");
          const minor = Math.round(Number(amount) * 100);
          if (anet.nextChargeOutcome === "error") return refuse("6");
          if (anet.nextChargeOutcome === "declined") {
            const tx = anet.add({ type: "authCaptureTransaction", status: "declined", code: 2, amount: minor, invoice });
            return reply({
              transactionResponse: { responseCode: "2", transId: tx.transId, errors: [{ errorCode: "2", errorText: "Declined" }] },
              messages: { resultCode: "Ok", message: [{ code: "I00001", text: "Successful." }] },
            });
          }
          if (anet.nextChargeOutcome === "held") {
            const tx = anet.add({ type: "authCaptureTransaction", status: "FDSPendingReview", code: 4, amount: minor, invoice });
            return ok({ transactionResponse: { responseCode: "4", transId: tx.transId, messages: [{ code: "253", description: "Held for review." }] }, refId: body.refId });
          }
          const tx = anet.add({ type: "authCaptureTransaction", status: "capturedPendingSettlement", code: 1, amount: minor, invoice });
          return approve(tx.transId, "0");
        }
        const original = anet.find(String(refTransId));
        if (!original) return refuse("16");
        if (transactionType === "voidTransaction") {
          if (original.batchId || original.status === "voided") return refuse("310");
          original.status = "voided";
          return approve(original.transId, original.transId);
        }
        const minor = Math.round(Number(amount) * 100);
        const { cardNumber, expirationDate } = (card as Item).creditCard as Item;
        if (original.status !== "settledSuccessfully" || `XXXX${String(cardNumber)}` !== original.card || expirationDate !== "XXXX") return refuse("54");
        const before = anet.transactions.filter(tx => tx.refTransId === original.transId && !isVoid(tx)).reduce((sum, tx) => sum + tx.amount, 0);
        if (before + minor > original.amount) return refuse("55");
        const refund = anet.add({ type: "refundTransaction", status: "refundPendingSettlement", refTransId: original.transId, amount: minor, invoice: String((order as Item).invoiceNumber) });
        return approve(refund.transId, original.transId);
      }
      default: return anet.error("E00045");
    }
  }

  function serveWebhooks(init: RequestInit, url: URL, body: Item, mode: string): Response {
    const [login, key] = atob(new Headers(init.headers).get("authorization")!.replace(/^Basic /, "")).split(":");
    if (!signedIn(login, key, mode)) return reply({ status: 401, reason: "UNAUTHORIZED" }, 401);
    const id = url.pathname.split("/")[4];
    const found = anet.webhooks.find(item => item.webhookId === id);
    if (init.method === "GET") return reply(anet.webhooks);
    if (init.method === "POST") {
      const made = { webhookId: `demo-hook-${++serial}`, status: "active", ...body };
      anet.webhooks.push(made);
      return reply(made);
    }
    if (!found) return reply({ status: 404, reason: "NOT_FOUND" }, 404);
    if (init.method === "PUT") return reply(Object.assign(found, body));
    anet.webhooks.splice(anet.webhooks.indexOf(found), 1);
    // A delete answers 200 with no body.
    return new Response("", { status: 200 });
  }
  return anet;
}
export type FakeAnet = ReturnType<typeof fakeAnet>;

let notices = 0;
/** What Authorize.net posts, as its webhooks guide shows it. */
export const anetNotice = (event: string, tx: Pick<Transaction, "transId"> & Partial<Transaction>, changes: Item = {}): Item => ({
  notificationId: `demo-notice-${++notices}`, eventType: `net.authorize.payment.${event}`, eventDate: "2026-12-22T10:00:00.0000000Z", webhookId: "demo-hook",
  payload: { responseCode: tx.code ?? 1, ...(tx.invoice ? { merchantReferenceId: tx.invoice } : {}), authAmount: (tx.amount ?? 0) / 100, entityName: "transaction", id: tx.transId },
  ...changes,
});

/** Sign bytes the way Authorize.net documents it, without this plugin's own code. */
export async function anetSignature(payload: string | Uint8Array, key = SIGNATURE_KEY): Promise<string> {
  const encoder = new TextEncoder();
  const bytes = typeof payload === "string" ? encoder.encode(payload) : new Uint8Array(payload);
  const hmac = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  return `sha512=${[...new Uint8Array(await crypto.subtle.sign("HMAC", hmac, bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export const anetInput = (changes: Item = {}, payment: Item = {}) => ({
  lock: stripeLock({ provider: "authorize_net", merchantAccountId: MERCHANT, ...changes }, payment),
  successUrl: "https://shop.example/checkout/return", cancelUrl: "https://shop.example/checkout",
});
