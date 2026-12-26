import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createMetricsRegistry } from '@app/observability';

import { httpMetrics } from '../src/middleware/metrics.js';
import { healthRouter } from '../src/routes/health.js';
import type { DI } from '../src/di.js';
import type { Env } from '../src/types.js';

describe('httpMetrics middleware', () => {
  const buildApp = () => {
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    app.get('/ok', (c) => c.text('ok'));
    app.get('/boom', () => {
      throw new Error('boom');
    });
    app.onError((_err, c) => c.text('handled', 500));
    return { app, registry };
  };

  it('records http_requests_total with method, route and status labels', async () => {
    const { app, registry } = buildApp();
    await app.request('/ok');
    const body = await registry.metrics();
    expect(body).toContain('http_requests_total');
    expect(body).toMatch(
      /http_requests_total\{[^}]*method="GET"[^}]*route="\/ok"[^}]*status="200"/,
    );
  });

  it('records a latency histogram for the request', async () => {
    const { app, registry } = buildApp();
    await app.request('/ok');
    const body = await registry.metrics();
    expect(body).toContain('http_request_duration_seconds');
    expect(body).toMatch(/http_request_duration_seconds_count\{[^}]*route="\/ok"/);
  });

  it('counts a thrown handler error with the onError-mapped status', async () => {
    const { app, registry } = buildApp();
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/boom"[^}]*status="500"/);
  });

  it('labels a mounted sub-app param route with the bounded pattern', async () => {
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    const sub = new Hono<Env>();
    sub.get('/profiles/:id', (c) => c.text(c.req.param('id')));
    app.route('/api', sub);
    await app.request('/api/profiles/abc-123-uuid');
    const body = await registry.metrics();
    // The route label must be the pattern, not the concrete id, or a
    // UUID path param would explode series cardinality.
    expect(body).not.toContain('abc-123-uuid');
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/api\/profiles\/:id"/);
  });

  it('labels the endpoint, not a catch-all registered after it', async () => {
    // Production registers the SPA static handler on '*' after every API route, so the last matched route is that catch-all, not the endpoint that answered.
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    app.get('/ok', (c) => c.text('ok'));
    app.use('*', async (_c, next) => {
      await next();
    });
    await app.request('/ok');
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/ok"[^}]*status="200"/);
  });

  it('labels the endpoint that answered when a later pattern also matches', async () => {
    // An endpoint never calls next(), so of two matching endpoints only the first registered one runs.
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    app.get('/profiles/summary', (c) => c.text('summary'));
    app.get('/profiles/:id', (c) => c.text(c.req.param('id')));
    await app.request('/profiles/summary');
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/profiles\/summary"/);
    expect(body).not.toContain('route="/profiles/:id"');
  });

  it('labels an endpoint registered for all methods', async () => {
    // The auth gateway and the MCP endpoint answer every method, so the method alone cannot mark them as endpoints.
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    app.use('/api/*', async (_c, next) => {
      await next();
    });
    app.all('/api/auth/*', (c) => c.text('ok'));
    app.use('*', async (_c, next) => {
      await next();
    });
    await app.request('/api/auth/sign-in', { method: 'POST' });
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/api\/auth\/\*"/);
  });

  it('labels the endpoint, not a method-scoped guard that ran before it', async () => {
    // The demo guards are registered per method, and one of their patterns also matches a sibling static route.
    const registry = createMetricsRegistry({ service: 'api-test' }).registry;
    const app = new Hono<Env>();
    app.use('*', httpMetrics(registry));
    app.on('POST', '/advisor/:variant', async (_c, next) => {
      await next();
    });
    app.post('/advisor/manual', (c) => c.text('ok'));
    app.post('/advisor/:variant', (c) => c.text('ok'));
    await app.request('/advisor/manual', { method: 'POST' });
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/advisor\/manual"/);
    expect(body).not.toContain('route="/advisor/:variant"');
  });

  it('records an unmatched 404 request without throwing', async () => {
    const { app, registry } = buildApp();
    const res = await app.request('/no-such-path');
    expect(res.status).toBe(404);
    // Hono reports the wildcard middleware path for unmatched requests,
    // so the route label is a bounded string and prom-client never sees
    // an undefined label value.
    const body = await registry.metrics();
    expect(body).toMatch(/http_requests_total\{[^}]*route="\/\*"[^}]*status="404"/);
  });

  it('accumulates the counter across repeated requests', async () => {
    const { app, registry } = buildApp();
    await app.request('/ok');
    await app.request('/ok');
    const body = await registry.metrics();
    const line = body
      .split('\n')
      .find((l) => l.startsWith('http_requests_total{') && l.includes('route="/ok"'));
    expect(line?.trim().endsWith(' 2')).toBe(true);
  });
});

describe('GET /metrics', () => {
  const di = {
    metrics: createMetricsRegistry({ service: 'api' }),
  } as unknown as DI;

  it('serves the Prometheus exposition, not the old placeholder', async () => {
    const { router } = healthRouter(di);
    const res = await router.request('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const body = await res.text();
    expect(body).not.toContain('not yet wired');
    // A real prom-client exposition carries HELP lines and the default
    // process metrics registered by createMetricsRegistry.
    expect(body).toContain('# HELP');
    expect(body).toContain('process_cpu_seconds_total');
  });
});
