import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Principal } from "./connection.js";
import { PLAYGROUND_SITE_ID } from "../checkout/playground.js";
import { SITE_ID_PATTERN } from "./manifest.js";

type Scope = "payments:admin" | "payments:checkout";

/**
 * The owner-configured sign-in identity, validated before any pass is read.
 * A self-hosted deployment points this at its own pass service; the hosted
 * deployment leaves the account-service values in place. Anything that is
 * not an HTTPS URL without embedded credentials fails closed, never with a
 * low-level URL parsing error.
 */
export function assertIdentityConfiguration(config: { issuer: string; audience: string; jwksUrl: string }): void {
  for (const value of [config.issuer, config.jwksUrl]) {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error("invalid_identity_configuration"); }
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash) throw new Error("invalid_identity_configuration");
  }
  if (typeof config.audience !== "string" || !config.audience) throw new Error("invalid_identity_configuration");
}

export function createAccountAuthenticator(config: { issuer: string; audience: string; jwksUrl: string }, key?: JWTVerifyGetKey) {
  assertIdentityConfiguration(config);
  const resolveKey = key ?? createRemoteJWKSet(new URL(config.jwksUrl));
  return async (request: Request, scope: Scope | readonly Scope[]): Promise<Principal> => {
    const bearer = request.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!bearer) throw new Error("unauthorized");
    const { payload } = await jwtVerify(bearer, resolveKey, {
      issuer: config.issuer, audience: config.audience, algorithms: ["RS256", "ES256"], requiredClaims: ["exp", "iat", "sub"], maxTokenAge: "1h",
    });
    if (typeof payload.sub !== "string" || !payload.sub.trim() || payload.sub.length > 200 || typeof payload.site_id !== "string" || !SITE_ID_PATTERN.test(payload.site_id) || typeof payload.scope !== "string" || request.headers.get("x-dinkus-site") !== payload.site_id) throw new Error("unauthorized");
    const granted = payload.scope.split(" ");
    const matched = (typeof scope === "string" ? [scope] : scope).find(item => granted.includes(item));
    if (!matched) throw new Error("unauthorized");
    // The shared playground's pass is narrow: checkout only. A pass for the
    // playground site that also claims any other scope is rejected outright,
    // and site_id pins it to the playground's own Durable Object.
    if (payload.site_id === PLAYGROUND_SITE_ID && (matched !== "payments:checkout" || payload.scope !== "payments:checkout")) throw new Error("unauthorized");
    // Store passes carry the store's web address as DinkusKit.com checked it at Connect.
    const siteOrigin = payload.site_origin === undefined ? undefined : storeOrigin(payload.site_origin);
    if (siteOrigin === null) throw new Error("unauthorized");
    // Same canonical subject representation as the hosted Inventory boundary.
    return { accountId: JSON.stringify([config.issuer, payload.sub]), siteId: payload.site_id, ...(siteOrigin ? { siteOrigin } : {}) };
  };
}

/** An https origin exactly as URL.origin writes it, with no path, query or fragment; otherwise null. */
function storeOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value ? value : null; }
  catch { return null; }
}
