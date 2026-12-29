export const BRIDGE_LIMIT = 30;

/**
 * Models EmDash's default 30-call sandbox bridge cap per route/hook/cron invocation.
 * Wraps mock `settings`, `kv`, `storage`, `http.fetch`, `email`, `cron`, `log`, `media`,
 * and `users`, throwing on the 31st call unless a custom limit is passed.
 */
export function createBridgeMeter(limit = BRIDGE_LIMIT, initialCalls = 0) {
  const calls = [];
  for (let i = 0; i < initialCalls; i += 1) calls.push("settings.pre");

  const take = label => {
    calls.push(label);
    if (calls.length > limit) {
      throw new Error(`bridge call ${calls.length} exceeded ${limit}: ${label}`);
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

  return {
    calls,
    get total() { return calls.length; },
    take,
    wrapTarget,
    wrapFn,
    wrapStorage,
    wrapCtx,
    reset(nextInitial = 0) {
      calls.length = 0;
      for (let i = 0; i < nextInitial; i += 1) calls.push("settings.pre");
    },
  };
}

export function bridgeMeter(ctx, limit = BRIDGE_LIMIT, initialCalls = 0) {
  const meter = createBridgeMeter(limit, initialCalls);
  return { ...meter, ctx: meter.wrapCtx(ctx) };
}

/** Wraps every route and hook handler on a plugin so each invocation resets to a 30-call budget. */
export function meterPlugin(rawPlugin, limit = BRIDGE_LIMIT) {
  const invoke = (fn, ctx, ...args) => fn(bridgeMeter(ctx, limit).ctx, ...args);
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
 * gets a fresh 30-call bridge meter (defaulting to 2 pre-counted calls for route settings reads).
 */
export function meterService(buildService, { storage, fetch, initialCalls = 2, limit = BRIDGE_LIMIT }) {
  // Snapshot collection references at construction time so test-local overrides on `storage.<col>` after `make()`
  // only affect subsequent `make()` instances, matching `directStorage(storage)`.
  const storageSnapshot = storage && typeof storage === "object" ? { ...storage } : storage;
  const probe = buildService({ storage: storageSnapshot, fetch });
  const runMethod = (method, args) => {
    const meter = createBridgeMeter(limit, initialCalls);
    const service = buildService({
      storage: meter.wrapStorage(storageSnapshot),
      fetch: fetch ? meter.wrapFn(fetch, "http.fetch") : fetch,
    });
    return service[method](...args);
  };
  return Object.fromEntries(Object.entries(probe).map(([key, value]) => [
    key,
    typeof value === "function" ? (...args) => runMethod(key, args) : value,
  ]));
}
