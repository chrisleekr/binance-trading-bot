import type { Context } from 'hono';
import { matchedRoutes } from 'hono/route';

/**
 * Hono 5 restores `c.req.routeIndex` once `next()` resolves, so a `'*'` middleware that reads `c.req.param()` or `routePath(c)` after `next()` sees its own route, not the endpoint that answered. `routePath(c, -1)` is no substitute here: the SPA static handler is registered on `'*'` after every API route, so the last matched route is that catch-all. Middleware is registered with `use` (method `ALL`), every endpoint with a concrete method, and an endpoint never calls `next()`, so the first matched non-`ALL` route is the one that answered.
 *
 * @param c - The request context, read after `await next()` has resolved.
 * @returns The answering endpoint's index into `matchedRoutes(c)`, usable as `routePath(c, i)` or as `c.req.routeIndex`; -1 when no endpoint matched the request (a 404).
 */
export const endpointRouteIndex = (c: Context): number =>
  matchedRoutes(c).findIndex((route) => route.method !== 'ALL');
