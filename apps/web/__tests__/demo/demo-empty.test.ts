import { describe, expect, it } from 'vitest';

import { NOT_SIMULATED, demoApp } from '@/demo/server';
import { ACCOUNT_ID, TT_PROFILE_ID } from '@/demo/store';

// Nothing starts the engine in this file, so every read sees the snapshot as it is before the first candle or replay has landed.
const concrete = (path: string): string =>
  path.replace(/:\w+/g, (name) =>
    name === ':accountId'
      ? ACCOUNT_ID
      : name === ':profileId'
        ? TT_PROFILE_ID
        : name === ':symbol'
          ? 'BTCUSDT'
          : 'x',
  );

// A lookup by a made-up id is a 404 by design.
const MISSING_BY_ID = /\/(backtests|trade-archive|notify-providers)\/x$/;

describe('demo reads before the first engine result', () => {
  it('answers every GET with a valid 200, never a 500 or 501', async () => {
    const routes = demoApp.routes.filter((r) => r.method === 'GET' && !r.path.includes('*'));
    expect(routes.length).toBeGreaterThan(30);
    for (const route of routes) {
      const path = concrete(route.path);
      const res = await demoApp.fetch(new Request(`http://localhost${path}`));
      // The handlers run each payload through its contract schema and turn a failure into a 500, so a 200 here is a valid empty view.
      const declined = NOT_SIMULATED.some(
        ([m, p]) => m === 'GET' && p === route.path.replace('/api', ''),
      );
      expect(res.status, path).toBe(declined ? 403 : MISSING_BY_ID.test(path) ? 404 : 200);
    }
  });
});
