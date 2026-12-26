import type { Context, HonoRequest } from 'hono';

const deepestRouteIndex = new WeakMap<HonoRequest, number>();

/**
 * Hono 5 restores `c.req.routeIndex` once `next()` resolves, so a `'*'` middleware that reads `c.req.param()` or `routePath(c)` afterwards sees its own route, not the one that answered. The matched-route list cannot tell which one answered: endpoints may be registered with `all`, guards may be method-scoped, and the SPA static handler matches every path last. Hono writes `routeIndex` just before it runs each handler, so the highest index written is the last handler that ran.
 *
 * Call before `await next()`. Safe to call from several middlewares on one request; only the first call installs the recorder.
 *
 * @param c - The request context whose dispatch is recorded.
 */
export const trackAnsweringRoute = (c: Context): void => {
  const { req } = c;
  if (deepestRouteIndex.has(req)) return;
  let current = req.routeIndex;
  deepestRouteIndex.set(req, current);
  Object.defineProperty(req, 'routeIndex', {
    get: () => current,
    set: (index: number) => {
      current = index;
      if (index > (deepestRouteIndex.get(req) ?? 0)) deepestRouteIndex.set(req, index);
    },
  });
};

/**
 * Which route answered a request that {@link trackAnsweringRoute} recorded.
 *
 * @param c - The request context, read after `await next()` has resolved.
 * @returns The index of the last handler that ran, usable as `routePath(c, i)` or as `c.req.routeIndex`. For a 404 that is the last middleware the request reached, so the label stays one of the registered patterns.
 */
export const answeringRouteIndex = (c: Context): number =>
  deepestRouteIndex.get(c.req) ?? c.req.routeIndex;
