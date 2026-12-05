import {
  SymbolStateResponse,
  BacktestListResponse,
  BacktestRunDetailSchema,
  ClosedTradesResponse,
  DashboardAggregateResponse,
  ErrorEnvelope,
  OnboardingStatus,
  ProfileArchiveListResponse,
  ProfileDashboardResponse,
  TradeArchiveDetailResponse,
} from '@app/contracts';
import { buildStrategyRegistry } from '@app/strategy-registry';
import { Decimal } from '@app/money';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { NOT_SIMULATED, demoApp } from '@/demo/server';
import { ACCOUNT_ID, TT_PROFILE_ID } from '@/demo/store';

import { startOffline } from './_engine';

const call = (path: string, method = 'GET', body?: unknown) =>
  demoApp.fetch(
    new Request(`http://localhost${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
  );
const get = (path: string) => call(path);
const prof = `/api/accounts/${ACCOUNT_ID}/profiles/${TT_PROFILE_ID}`;

describe('demo server', () => {
  // Offline on purpose: the engine falls back to the bundled frozen candles, so the whole suite replays real strategy code on fixed data with no network.
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await startOffline();
  }, 60_000);

  it('reports a signed-in demo so the app skips login and shows the banner', async () => {
    const res = await get('/api/auth/onboarding-status');
    expect(res.status).toBe(200);
    expect(OnboardingStatus.parse(await res.json())).toMatchObject({
      masterExists: true,
      demoMode: true,
    });
  });

  it('refuses a deny-listed path with a 403 contract error', async () => {
    const res = await call('/api/backup');
    expect(res.status).toBe(403);
    const { error } = ErrorEnvelope.parse(await res.json());
    expect(error.code).toBe('FORBIDDEN');
    expect(error.message).toBe('This is not available in the read-only demo.');
  });

  it('refuses every NOT_SIMULATED entry with the written 403', async () => {
    for (const [method, path] of NOT_SIMULATED) {
      const concrete = path.replace(/:\w+/g, 'x');
      const res = await call(`/api${concrete}`, method);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(ErrorEnvelope.parse(await res.json()).error.message).toBe(
        'Not available in the demo yet.',
      );
    }
  });

  it('answers an unregistered GET with 501, never 401 or 403, and logs it', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await call('/api/nope');
    expect(res.status).toBe(501);
    expect(ErrorEnvelope.parse(await res.json()).error.code).toBe('INTERNAL');
    expect(spy).toHaveBeenCalledWith('[demo] no handler for GET /api/nope');
    spy.mockRestore();
  });

  it('turns a throwing handler into a logged 500', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('boom');
    });
    const res = await get('/api/worker/crons');
    now.mockRestore();
    expect(res.status).toBe(500);
    expect(spy.mock.calls[0]?.[0]).toMatch(/^\[demo\] handler failed/);
    spy.mockRestore();
  });

  it('never answers a registered GET with a server error', async () => {
    for (const route of demoApp.routes) {
      if (route.method !== 'GET' || route.path.includes('*')) continue;
      const res = await get(
        route.path.replace(/:\w+/g, (name) =>
          name === ':accountId'
            ? ACCOUNT_ID
            : name === ':profileId'
              ? TT_PROFILE_ID
              : name === ':symbol'
                ? 'BTCUSDT'
                : 'x',
        ),
      );
      expect(res.status, route.path).toBeLessThan(500);
    }
  });

  it('serves an archived trade detail that passes its schema', async () => {
    const archive = (await (await get(`${prof}/trade-archive`)).json()) as {
      items: { id: string }[];
    };
    const res = await get(`${prof}/trade-archive/${archive.items[0]?.id}`);
    expect(res.status).toBe(200);
    expect(TradeArchiveDetailResponse.safeParse(await res.json()).success).toBe(true);
  });

  it('lists exactly the registered strategies', async () => {
    const names = ((await (await get('/api/strategies')).json()) as { name: string }[]).map(
      (s) => s.name,
    );
    expect(names).toEqual(
      buildStrategyRegistry()
        .list()
        .map((s) => s.name),
    );
  });

  it('serves one finished backtest per profile whose detail carries the replay result', async () => {
    const list = BacktestListResponse.parse(await (await get(`${prof}/backtests`)).json());
    expect(list.total).toBe(1);
    const [item] = list.items;
    expect(item?.status).toBe('done');
    const detail = BacktestRunDetailSchema.parse(
      await (await get(`${prof}/backtests/${item?.runId}`)).json(),
    );
    expect(detail.result?.roundTrips.length).toBeGreaterThan(0);
    expect(item?.totalReturnPct).toBe(detail.result?.metrics.totalReturnPct);
    expect(detail.matchesProfile).toBe(true);
    expect((await get(`${prof}/backtests/${TT_PROFILE_ID}`)).status).toBe(404);
  });

  it('answers an unknown archive id with a 404', async () => {
    expect((await get(`${prof}/trade-archive/nope`)).status).toBe(404);
    expect((await get(`${prof}/backtests/nope`)).status).toBe(404);
  });

  it('derives every aggregate from the one engine snapshot', async () => {
    const aggregate = DashboardAggregateResponse.parse(
      await (await get(`/api/accounts/${ACCOUNT_ID}/dashboard-aggregate`)).json(),
    ).profiles[0];
    const dashboard = ProfileDashboardResponse.parse(await (await get(`${prof}/dashboard`)).json());
    const held = dashboard.symbols.filter((s) => s.quantity !== null);
    expect(held.length).toBeGreaterThan(0);
    expect(aggregate?.openPositionCount).toBe(held.length);
    expect(aggregate?.positions.map((p) => p.symbol)).toEqual(held.map((s) => s.symbol));
    expect(aggregate?.openOrderCount).toBe(
      dashboard.symbols.reduce((n, s) => n + s.openOrders.length, 0),
    );

    const archive = ProfileArchiveListResponse.parse(
      await (await get(`${prof}/trade-archive`)).json(),
    );
    const all = ClosedTradesResponse.parse(
      await (await get(`${prof}/closed-trades?period=a`)).json(),
    );
    // The frozen window holds a closed trade, so these are real figures and not an empty agreement.
    expect(archive.items?.length).toBeGreaterThan(0);
    // The real closed-trades total is the archive's recorded profit, before fees, and unrounded.
    const recorded = (archive.items ?? []).reduce(
      (sum, row) => sum.plus(row.profit),
      new Decimal(0),
    );
    expect(new Decimal(all.totalProfit).equals(recorded)).toBe(true);
    expect(all.tradeCount).toBe(archive.items?.length);
    expect(dashboard.totalProfit).toBe(all.totalProfit);
    expect(archive.byIntent.reduce((n, r) => n + r.tradeCount, 0)).toBe(all.tradeCount);
  });

  it('sums the deployed quote over every profile of the account', async () => {
    const { profiles } = DashboardAggregateResponse.parse(
      await (await get(`/api/accounts/${ACCOUNT_ID}/dashboard-aggregate`)).json(),
    );
    const dashboards = await Promise.all(
      profiles.map(async (p) =>
        ProfileDashboardResponse.parse(
          await (await get(`/api/accounts/${ACCOUNT_ID}/profiles/${p.profileId}/dashboard`)).json(),
        ),
      ),
    );
    // Guards against a vacuous pass where only one profile holds anything.
    expect(profiles.filter((p) => p.openPositionCount > 0).length).toBeGreaterThanOrEqual(2);
    const total = profiles.reduce(
      (n, p) =>
        n.plus(
          p.positions.reduce(
            (m, pos) => m.plus(new Decimal(pos.avgEntryPrice).times(pos.quantity)),
            new Decimal(0),
          ),
        ),
      new Decimal(0),
    );
    // Positions on the wire are rounded to 8 places, so allow that much drift.
    for (const d of dashboards) {
      expect(new Decimal(d.deployedQuote).minus(total).abs().lt('0.0001')).toBe(true);
    }
  });

  it('reports every held position consistently on the symbol page', async () => {
    const dashboard = ProfileDashboardResponse.parse(await (await get(`${prof}/dashboard`)).json());
    for (const row of dashboard.symbols) {
      const state = SymbolStateResponse.parse(
        await (await get(`${prof}/symbols/${row.symbol}/state`)).json(),
      );
      expect(state.avgEntryPrice?.quantity ?? null).toBe(row.quantity);
      expect(state.openOrders).toHaveLength(row.openOrderCount);
    }
  });

  it('serves market reads from the loaded candles', async () => {
    const info = (await (await get(`${prof}/symbols/BTCUSDT/ticker`)).json()) as Record<
      string,
      string
    >;
    const rows = (await (await get(`${prof}/symbols/BTCUSDT/candles?interval=1h`)).json()) as {
      close: string;
    }[];
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.at(-1)?.close).toBeDefined();
    expect(Number(info['lastPrice'])).toBeGreaterThan(0);
    // A coarse interval is folded from loaded candles, so its last bar is no later than the finer series.
    const fourHour = (await (
      await get(`${prof}/symbols/BTCUSDT/candles?interval=4h`)
    ).json()) as unknown[];
    expect(fourHour.length).toBeGreaterThan(10);
    const trend = (await (await get('/api/market-trend')).json()) as {
      trend: { symbols: { regime: string }[] };
    };
    expect(trend.trend.symbols).toHaveLength(2);
    const exchange = (await (await get('/api/exchange-info')).json()) as { symbols: unknown[] };
    // Every symbol a seeded profile trades, with the two market symbols already among them.
    expect(exchange.symbols).toHaveLength(9);
  });

  it('serves both exports as ndjson attachments named like the API', async () => {
    for (const [path, stem] of [
      [`${prof}/trade-archive/export`, 'trades'],
      [`${prof}/logs/export`, 'logs'],
    ] as const) {
      const res = await get(path);
      expect(res.headers.get('content-type')).toBe('application/x-ndjson');
      expect(res.headers.get('content-disposition')).toBe(
        `attachment; filename="${stem}-Trailing_Trade.ndjson"`,
      );
      const lines = (await res.text()).trim().split('\n');
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});
