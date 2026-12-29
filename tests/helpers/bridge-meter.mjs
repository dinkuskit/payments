export const BRIDGE_LIMIT = 30;

/**
 * Route-level preliminary bridge calls before invoking a direct service method:
 * - `start` / `webhook`: provider keys read + host proof key read (2 calls)
 * - `verify` / `cancel` / `submit` / `reverse`: provider keys read + `attempts.get` + host proof key read (3 calls)
 */
export const DEFAULT_SERVICE_INITIAL_CALLS = {
  start: 2,
  webhook: 2,
  verify: 3,
  cancel: 3,
  submit: 3,
  reverse: 3,
};

function resolveInitialCalls(initialCalls, method) {
  if (typeof initialCalls === "function") return initialCalls(method);
  if (typeof initialCalls === "number") return initialCalls;
  if (initialCalls && typeof initialCalls === "object") {
    return initialCalls[method] ?? DEFAULT_SERVICE_INITIAL_CALLS[method] ?? 2;
  }
  return DEFAULT_SERVICE_INITIAL_CALLS[method] ?? 2;
}

/**
 * Models EmDash's default 30-call sandbox bridge cap per route/hook/cron invocation.
 * Wraps mock `settings`, `kv`, `storage`, `http.fetch`, `email`, `cron`, `log`, `media`,
 * and `users`, throwing on the 31st call unless a custom limit is passed.
 */
export function createBridgeMeter(limit = BRIDGE_LIMIT, initialCalls = 0) {
  const calls = [];
  let overflowError = null;
  for (let i = 0; i < initialCalls; i += 1) calls.push("settings.pre");

  const take = label => {
    calls.push(label);
    if (calls.length > limit) {
      const error = new Error(`bridge call ${calls.length} exceeded ${limit}: ${label}`);
      if (!overflowError) overflowError = error;
      throw error;
    }
  };

  const wrapTarget = (target, kind) => target && typeof target === "object"
    ? new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (typeof value !== "function") return value;
        if (kind === "log") {
          return (...args) => {
            take(`${kind}.${String(key)}`);
            return value.apply(object, args);
          };
        }
        return async (...args) => {
          take(`${kind}.${String(key)}`);
          return await value.apply(object, args);
        };
      },
    })
    : target;

  const wrapFn = (fn, label) => async (...args) => {
    take(label);
    return await fn(...args);
  };

  const wrapStorage = storage => storage && typeof storage === "object"
    ? Object.fromEntries(Object.entries(storage).map(([name, col]) => [name, wrapTarget(col, `storage.${name}`)]))
    : storage;

  const wrapCtx = ctx => ({
    ...ctx,
    settings: wrapTarget(ctx.settings, "settings"),
    kv: wrapTarget(ctx.kv, "kv"),
    email: wrapTarget(ctx.email, "email"),
    cron: wrapTarget(ctx.cron, "cron"),
    log: wrapTarget(ctx.log, "log"),
    media: wrapTarget(ctx.media, "media"),
    users: wrapTarget(ctx.users, "users"),
    http: ctx.http && typeof ctx.http === "object" && typeof ctx.http.fetch === "function"
      ? { ...ctx.http, fetch: wrapFn(ctx.http.fetch.bind(ctx.http), "http.fetch") }
      : ctx.http,
    storage: wrapStorage(ctx.storage),
  });

  const assertWithinBudget = () => {
    if (overflowError) throw overflowError;
    if (calls.length > limit) {
      throw new Error(`bridge calls ${calls.length} exceeded ${limit}`);
    }
  };

  return {
    calls,
    get total() { return calls.length; },
    get exceeded() { return overflowError !== null || calls.length > limit; },
    get overflowError() { return overflowError; },
    take,
    wrapTarget,
    wrapFn,
    wrapStorage,
    wrapCtx,
    assertWithinBudget,
    reset(nextInitial = 0) {
      calls.length = 0;
      overflowError = null;
      for (let i = 0; i < nextInitial; i += 1) calls.push("settings.pre");
    },
  };
}

export function bridgeMeter(ctx, limit = BRIDGE_LIMIT, initialCalls = 0) {
  const meter = createBridgeMeter(limit, initialCalls);
  return Object.assign(meter, { ctx: meter.wrapCtx(ctx) });
}

export async function withBridgeBudget(ctx, fn, { limit = BRIDGE_LIMIT, initialCalls = 0 } = {}) {
  const meter = bridgeMeter(ctx, limit, initialCalls);
  try {
    return await fn(meter.ctx, meter);
  } finally {
    meter.assertWithinBudget();
  }
}

/** Wraps every route and hook handler on a plugin so each invocation resets to a 30-call budget. */
export function meterPlugin(rawPlugin, limit = BRIDGE_LIMIT) {
  const invoke = (fn, ctx, ...args) => withBridgeBudget(ctx, mCtx => fn(mCtx, ...args), { limit });
  return {
    ...rawPlugin,
    routes: Object.fromEntries(Object.entries(rawPlugin.routes ?? {}).map(([name, route]) => [
      name,
      { ...route, handler: (routeCtx, ctx, ...rest) => invoke(mCtx => route.handler(routeCtx, mCtx, ...rest), ctx) },
    ])),
    hooks: Object.fromEntries(Object.entries(rawPlugin.hooks ?? {}).map(([name, hook]) => [
      name,
      typeof hook === "function"
        ? (event, ctx, ...rest) => invoke(mCtx => hook(event, mCtx, ...rest), ctx)
        : { ...hook, handler: (event, ctx, ...rest) => invoke(mCtx => hook.handler(event, mCtx, ...rest), ctx) },
    ])),
  };
}

/**
 * Wraps a direct service builder so each method invocation (start/verify/cancel/submit/webhook/reverse)
 * gets a fresh 30-call bridge meter with accurate per-method route preliminary overhead and post-invocation
 * overflow assertion.
 */
export function meterService(buildService, { storage, fetch, initialCalls, limit = BRIDGE_LIMIT }) {
  // Snapshot collection references at construction time so test-local overrides on `storage.<col>` after `make()`
  // only affect subsequent `make()` instances, matching `directStorage(storage)`.
  const storageSnapshot = storage && typeof storage === "object" ? { ...storage } : storage;
  const probe = buildService({ storage: storageSnapshot, fetch });
  const runMethod = async (method, args) => {
    const meter = createBridgeMeter(limit, resolveInitialCalls(initialCalls, method));
    const service = buildService({
      storage: meter.wrapStorage(storageSnapshot),
      fetch: fetch ? meter.wrapFn(fetch, "http.fetch") : fetch,
    });
    try {
      return await service[method](...args);
    } finally {
      meter.assertWithinBudget();
    }
  };
  return Object.fromEntries(Object.entries(probe).map(([key, value]) => [
    key,
    typeof value === "function" ? (...args) => runMethod(key, args) : value,
  ]));
}
