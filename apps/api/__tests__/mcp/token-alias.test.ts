// `/token` at the origin root is the default token endpoint an MCP client uses when it holds no authorization-server metadata. These tests pin that it lands on the real `/api/auth/oauth2/token` route with the body intact, even after `requestBodyLimit` has wrapped the request.

import { describe, expect, it, vi } from 'vitest';
import type { DI } from '../../src/di.js';
import type { Env } from '../../src/env.js';
import { requestBodyLimit } from '../../src/middleware/body-limit.js';
import { mountMcpRoutes } from '../../src/routes/mcp.js';
import { createApiHono } from '../../src/types.js';

const diWith = (mcpEnabled: boolean): DI =>
  ({
    env: {
      MCP_ENABLED: mcpEnabled,
      LIVE_DEMO: false,
      MCP_RESOURCE_URL: 'https://bot.example.com/api/mcp',
    } as Env,
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    redis: { raw: () => ({}) },
    auth: { handler: async () => new Response('{}'), $context: Promise.resolve({}) },
    demoOperatorId: null,
  }) as unknown as DI;

const build = (mcpEnabled: boolean) => {
  const app = createApiHono();
  app.use('*', requestBodyLimit());
  app.post('/api/auth/oauth2/token', async (c) =>
    c.json({
      path: c.req.path,
      method: c.req.method,
      contentType: c.req.header('content-type'),
      body: await c.req.text(),
    }),
  );
  mountMcpRoutes(app, diWith(mcpEnabled));
  return app;
};

const FORM = 'grant_type=refresh_token&refresh_token=abc';

describe('POST /token alias', () => {
  it('reaches the real token route with method, content-type and body intact', async () => {
    const res = await build(true).request('/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: FORM,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      path: '/api/auth/oauth2/token',
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: FORM,
    });
  });

  it('keeps the body when the request has no content-length and the limiter wraps the stream', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(FORM));
        controller.close();
      },
    });
    const res = await build(true).request(
      new Request('http://localhost/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { body: string }).body).toBe(FORM);
  });

  it('is not mounted while MCP_ENABLED is off', async () => {
    const app = build(false);
    expect(app.routes.some((r) => r.path === '/token')).toBe(false);
    const res = await app.request('/token', { method: 'POST', body: FORM });
    expect(res.status).toBe(404);
  });
});
