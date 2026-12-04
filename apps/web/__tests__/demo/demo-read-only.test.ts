import {
  AccountList,
  DashboardAggregateResponse,
  ErrorEnvelope,
  ProfileDashboardResponse,
} from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TESTNET_ACCOUNT_ID, TT_PROFILE_ID } from '@/demo/engine/seed';
import { allStrategies, replayBlocker } from '@/demo/engine/strategy';

import { binanceStub } from './_binance-stub';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const prof = (id: string, account = ACCOUNT) => `/api/accounts/${account}/profiles/${id}`;

/** The ratchet's baseline: every row left in NOT_SIMULATED is a read the demo still refuses. */
const NOT_SIMULATED_COUNT = 1;

/** A clean engine, server and store with Binance served from the frozen candles, because the engine keeps module state. */
const started = async () => {
  vi.resetModules();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const engine = await import('@/demo/engine/engine');
  const server = await import('@/demo/server');
  const ready = new Promise<void>((resolve) => {
    const off = engine.subscribe((snap) => {
      if (snap.status === 'ready') {
        off();
        resolve();
      }
    });
  });
  engine.startEngine(binanceStub().fetch);
  await ready;
  await engine.whenIdle();
  const call = (path: string, method = 'GET') =>
    server.demoApp.fetch(new Request(`http://localhost${path}`, { method }));
  const json = async (path: string) => (await call(path)).json() as Promise<unknown>;
  const profileIdOf = (strategy: string, account = ACCOUNT) =>
    engine
      .getSnapshot()
      .world.profiles.find((p) => p.accountId === account && p.strategy === strategy)!.id;
  return { engine, server, call, json, profileIdOf };
};

afterEach(() => vi.restoreAllMocks());

describe('NOT_SIMULATED ratchet', () => {
  it('holds exactly the reads still refused; raising the count is a reviewed decision', async () => {
    vi.resetModules();
    const { NOT_SIMULATED } = await import('@/demo/server');
    // A new row here means a web read the demo cannot answer. Prefer building the handler. If a row is truly warranted, change this number in the same change and say why in the review, because every row is a visitor-facing hole in "the demo shows everything the product can do".
    expect(NOT_SIMULATED.length).toBe(NOT_SIMULATED_COUNT);
    expect(NOT_SIMULATED.every(([method]) => method === 'GET')).toBe(true);
  });
});

describe('read-only rule', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'refuses every %s with the same 403, whatever the path',
    async (method) => {
      vi.resetModules();
      const { demoApp } = await import('@/demo/server');
      const paths = [
        // A path that once had a handler, one the deny-list covers, one NOT_SIMULATED GET path, and one nothing registers.
        `${prof(TT_PROFILE_ID)}/stop`,
        '/api/auth/sign-in/email',
        `${prof(TT_PROFILE_ID)}/backtests/x/advisor/manual/prompt`,
        '/api/nope',
      ];
      for (const path of paths) {
        const res = await demoApp.fetch(new Request(`http://localhost${path}`, { method }));
        expect(res.status, `${method} ${path}`).toBe(403);
        const { error } = ErrorEnvelope.parse(await res.json());
        expect([error.code, error.message], `${method} ${path}`).toEqual([
          'FORBIDDEN',
          'This demo is read-only. Changes cannot be saved.',
        ]);
      }
    },
  );

  it('changes nothing a read shows', async () => {
    const { call, json } = await started();
    // `cachedAt` is a wall-clock stamp, not data.
    const dashboard = async () => ({
      ...ProfileDashboardResponse.parse(await json(`${prof(TT_PROFILE_ID)}/dashboard`)),
      cachedAt: '',
    });
    const before = await dashboard();
    expect((await call(`${prof(TT_PROFILE_ID)}/stop`, 'POST')).status).toBe(403);
    expect((await call(`${prof(TT_PROFILE_ID)}/symbols/BTCUSDT`, 'DELETE')).status).toBe(403);
    expect(await dashboard()).toEqual(before);
  }, 120_000);
});

describe('accounts and the shared wallet', () => {
  it('serves two accounts, each with only its own profiles', async () => {
    const { json, call, profileIdOf } = await started();
    const accounts = AccountList.parse(await json('/api/accounts'));
    expect(accounts.map((a) => [a.name, a.binanceMode])).toEqual([
      ['Main account', 'live'],
      ['Testnet account', 'test'],
    ]);
    const mainProfiles = (await json(`/api/accounts/${ACCOUNT}/profiles`)) as {
      strategyName: string;
    }[];
    expect(mainProfiles.map((p) => p.strategyName)).toEqual(allStrategies().map((s) => s.name));
    const testnetProfiles = (await json(
      `/api/accounts/${TESTNET_ACCOUNT_ID}/profiles`,
    )) as unknown[];
    expect(testnetProfiles).toHaveLength(1);
    const aggregate = DashboardAggregateResponse.parse(
      await json(`/api/accounts/${TESTNET_ACCOUNT_ID}/dashboard-aggregate`),
    );
    expect(aggregate.profiles).toHaveLength(1);
    // A profile is invisible through another account's path, as the API's ownership check makes it.
    const foreign = await call(prof(profileIdOf('trailing-trade', TESTNET_ACCOUNT_ID)));
    expect(foreign.status).toBe(404);
    expect((await call(`/api/accounts/${TT_PROFILE_ID}`)).status).toBe(404);
  }, 120_000);

  it('splits an account wallet evenly across its profiles and reconciles its balances', async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    const main = snap.world.profiles.filter((p) => p.accountId === ACCOUNT);
    const starts = main.map((p) => Number(snap.runs.get(p.id)?.result.params.initialQuoteBalance));
    expect(starts).toEqual(main.map(() => 30_000 / main.length));
    const dashboard = ProfileDashboardResponse.parse(
      await json(`${prof(TT_PROFILE_ID)}/dashboard`),
    );
    const usdt = dashboard.balances.find((b) => b.asset === 'USDT');
    const finals = main.map((p) => snap.runs.get(p.id)!.final.balances.balances['USDT']!.free);
    const expected = finals.reduce((a, b) => a.plus(b), finals[0]!.minus(finals[0]!));
    expect(Number(usdt?.free)).toBeCloseTo(expected.toNumber(), 6);
    // Every profile sees the same wallet, because real profiles of one account share it.
    const other = ProfileDashboardResponse.parse(await json(`${prof(main[1]!.id)}/dashboard`));
    expect(other.balances).toEqual(dashboard.balances);
  }, 120_000);
});

describe('strategies the demo cannot replay', () => {
  it('names why, so the seed skips them with a reason instead of a page that never fills', () => {
    const noInterval = {
      displayName: 'Odd',
      defaultConfig: {},
      configSchema: { parse: (v: unknown) => v },
    } as unknown as Parameters<typeof replayBlocker>[0];
    expect(replayBlocker(noInterval)).toBe(
      'Odd cannot be replayed in the demo: its config has no candle interval to replay on.',
    );
    for (const strategy of allStrategies()) expect(replayBlocker(strategy)).toBeNull();
  });
});
