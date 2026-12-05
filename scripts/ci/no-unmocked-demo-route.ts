import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { scanEveryWebCall, type WebCall } from './no-web-api-query-drift.ts';

const CATCH_ALL = ['*', '/*', '/api/*'];
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// Both halves read GUARD_ROOT (the web scan in no-web-api-query-drift.ts, the demo server import here) so a self-test fixture supplies both.
const guardRoot = resolve(process.env['GUARD_ROOT'] ?? repoRoot);

interface DemoRoute {
  readonly method: string;
  readonly path: string;
  readonly handler?: { readonly length: number };
}

/**
 * Compares a web call with one demo route, where a Hono `:param` segment is a canonical `{}` segment and a trailing `*` swallows the rest.
 * @param route - Route registered on the demo app, with the `/api` prefix.
 * @param call - Canonical web call; `{}` marks a runtime path segment.
 * @returns Whether the demo route answers the call, with `ALL` covering every method.
 */
// A route parameter answers any value, literal or runtime, as Hono's router does.
const matches = (pattern: string, actual: string | undefined): boolean =>
  pattern === '{}' || pattern === actual;

const answers = (route: DemoRoute, call: WebCall): boolean => {
  // A bare catch-all (the demo's write rule and read hold) must never make a read look handled.
  if (CATCH_ALL.includes(route.path)) return false;
  // Hono lists use() middleware among the routes as ALL; it takes (c, next) and answers nothing itself, so a scoped one must not cover its prefix.
  if ((route.handler?.length ?? 0) >= 2) return false;
  if (route.method !== 'ALL' && route.method !== call.method) return false;
  const pattern = route.path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '{}' : segment));
  const actual = call.path.split('/');
  if (pattern.at(-1) === '*') {
    const prefix = pattern.slice(0, -1);
    return (
      actual.length >= prefix.length && prefix.every((segment, i) => matches(segment, actual[i]))
    );
  }
  return (
    pattern.length === actual.length && pattern.every((segment, i) => matches(segment, actual[i]))
  );
};

const { calls, violations } = await scanEveryWebCall();
const server = (await import(
  pathToFileURL(join(guardRoot, 'apps/web/src/demo/server.ts')).href
)) as {
  demoApp: { routes: readonly DemoRoute[] };
};
const routes = server.demoApp.routes;

if (calls.length === 0) violations.push('zero web API call sites found');
if (routes.length === 0) violations.push('the demo app registers zero routes');
// A GET catch-all would answer every read and make this comparison pass by construction; unmatched calls belong in notFound, which is not a route. A catch-all for other methods is the read-only rule.
for (const route of routes) {
  if (CATCH_ALL.includes(route.path) && route.method === 'GET') {
    violations.push(
      `${route.method} ${route.path} is a catch-all route; use notFound for unmatched calls`,
    );
  }
}
// Every non-GET is answered by the demo's single read-only rule, so only reads need a route.
const reads = calls.filter((call) => call.method === 'GET');
for (const call of reads) {
  if (!routes.some((route) => answers(route, call))) {
    violations.push(
      `${call.file}:${call.line} ${call.method} ${call.path} has no demo route; add a read handler, a LIVE_DEMO_DENIED_ROUTES entry, or a NOT_SIMULATED entry in apps/web/src/demo/server.ts`,
    );
  }
}

if (violations.length > 0) {
  console.error('Web calls the demo does not handle:');
  for (const violation of [...new Set(violations)].sort()) console.error(violation);
  process.exit(1);
}
console.log(
  `no-unmocked-demo-route: web API call sites: ${calls.length} (${reads.length} reads checked, ${calls.length - reads.length} writes covered by the read-only rule); demo routes: ${routes.length}`,
);
