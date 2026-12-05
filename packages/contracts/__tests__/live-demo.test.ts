import { describe, expect, it } from 'vitest';
import { LIVE_DEMO_DENIED_ROUTES } from '../src/live-demo.js';

describe('LIVE_DEMO_DENIED_ROUTES', () => {
  it('lists unique METHOD /api/path entries', () => {
    expect(LIVE_DEMO_DENIED_ROUTES.length).toBeGreaterThan(0);
    expect(new Set(LIVE_DEMO_DENIED_ROUTES).size).toBe(LIVE_DEMO_DENIED_ROUTES.length);
    for (const entry of LIVE_DEMO_DENIED_ROUTES) {
      expect(entry).toMatch(/^(ALL|GET|POST|PUT|PATCH|DELETE) \/api\//);
    }
  });
});
