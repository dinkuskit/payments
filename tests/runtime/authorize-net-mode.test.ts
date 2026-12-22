import { env } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { createAuthorizeNetGateway } from "../../src/authorize-net/checkout";
import worker from "../../src/cloudflare/worker";

const service = "https://payments.example.invalid";

afterEach(() => vi.restoreAllMocks());

/** Intercepts every fetch, so nothing here reaches the network. */
function interceptFetch(respond: () => Response) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // Building the Request in workerd also proves it accepts the redirect option.
    requests.push(new Request(input, init));
    return respond();
  });
  return requests;
}

function transactionLookup(mode: "test" | "live") {
  return createAuthorizeNetGateway({
    mode, merchantCurrency: "USD", apiLoginId: "fixture-login", transactionKey: "fixture-transaction",
  }).getTransaction("101");
}

test("each mode calls only its own API host, without following redirects", async () => {
  const requests = interceptFetch(() => Response.json({
    messages: { resultCode: "Ok" },
    transaction: { transId: "101", responseCode: 1, transactionStatus: "settledSuccessfully", authAmount: "12.00" },
  }));
  expect((await transactionLookup("live")).id).toBe("101");
  expect((await transactionLookup("test")).id).toBe("101");
  expect(requests.map(({ url, redirect }) => ({ url, redirect }))).toEqual([
    { url: "https://api.authorize.net/xml/v1/request.api", redirect: "manual" },
    { url: "https://apitest.authorize.net/xml/v1/request.api", redirect: "manual" },
  ]);
});

test("a redirect answer is refused after one call", async () => {
  const requests = interceptFetch(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example.invalid/" } }));
  await expect(transactionLookup("live")).rejects.toThrow("authorize_net_transport");
  expect(requests).toHaveLength(1);
});

test("the hosted Worker still refuses every mode but test before any provider call", async () => {
  const requests = interceptFetch(() => Response.json({}));
  const configured = (mode: string) => ({
    ...env, PAYMENT_PROVIDER: "authorize_net", AUTHORIZE_NET_MODE: mode, ACCOUNT_ISSUER: "https://accounts.example.invalid",
    ACCOUNT_AUDIENCE: "payments-runtime", ACCOUNT_JWKS_URL: "https://accounts.example.invalid/jwks",
  }) as unknown as Env;
  const payPage = `${service}/v1/pay/authorize-net/store/${"a".repeat(32)}.attempt`;
  for (const mode of ["live", "LIVE", "sandbox", ""]) {
    const response = await worker.fetch(new Request(payPage), configured(mode));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "payments_service_unconfigured" });
  }
  expect((await worker.fetch(new Request(payPage), configured("test"))).status).toBe(404);
  expect(requests).toHaveLength(0);
});
