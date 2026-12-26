// A tick's latency is one number. When an order reaches the exchange seconds late, that number cannot say whether the bot was slow to decide or slow to act, so slow ticks carry the split.

import type { Job } from 'bullmq';
import type { MarketDataPort } from '@app/binance';
import { createRegistry, type Strategy, type SymbolInfo } from '@app/strategy-core';
import { asAccountId, asProfileId, asUserId } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';

// The entry-blocker on-change writer resolves a bound repo from the scope, so the
// binding is stubbed to keep the handler off a real database.
const appendSpy = vi.fn(async () => undefined);
vi.mock('@app/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@app/db')>();
  return { ...actual, profileRepoFromScope: () => ({ actionLogs: { append: appendSpy } }) };
});

import { createChainByKey } from '../../src/lib/chain-by-key.js';
import { createTickHandler, type TickHandlerDeps } from '../../src/tick/tick-handler.js';
import type { ProfileTickContext } from '../../src/tick/build-tick-input.js';
import type { TickJobData } from '../../src/queues/job-payloads.js';
import type { AuditEntry } from '../../src/audit-shipper/audit-shipper.js';

const OPERATOR = asUserId('11111111-1111-4111-8111-111111111111');
const ACCOUNT = asAccountId('33333333-3333-4333-8333-333333333333');
const PROFILE = asProfileId('22222222-2222-4222-8222-222222222222');
const SYMBOL = 'BTCUSDT';
const STRATEGY = 'stub-slow-tick';

const SYMBOL_INFO: SymbolInfo = {
  symbol: SYMBOL,
  status: 'TRADING',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  filters: {
    minQty: '0.00001',
    maxQty: '9000',
    stepSize: '0.00001',
    minNotional: '10',
    minPrice: '0.01',
    maxPrice: '1000000',
    tickSize: '0.01',
  },
};

/** Key-aware ioredis stub. Every queued GET answers a clean cache miss. */
const buildFakeRedis = (): import('ioredis').Redis => {
  const makePipeline = () => {
    const queued: string[] = [];
    const pipeline = {
      get(key: string) {
        queued.push(key);
        return pipeline;
      },
      exec: async () => queued.map(() => [null, null]),
    };
    return pipeline;
  };
  return {
    pipeline: () => makePipeline(),
    exists: async () => 0,
    get: async () => null,
    set: async () => 'OK',
    del: async () => 1,
  } as unknown as import('ioredis').Redis;
};

const marketDataPort = { loadWindow: async () => [] } as unknown as MarketDataPort;

/**
 * Runs one tick on a clock the stubs advance: the strategy spends `decideMs` reaching its decision and the executor spends `actMs` applying it.
 *
 * @param decideMs - Milliseconds the stub strategy takes, which is all the time before the decision here because the stub reads are instant.
 * @param actMs - Milliseconds the stub executor takes to apply the decisions.
 * @returns The audit payload the handler published for the tick.
 */
const run = async (decideMs: number, actMs: number): Promise<Record<string, unknown>> => {
  let now = 1_000_000;
  const published: AuditEntry[] = [];
  const strategy = {
    name: STRATEGY,
    version: '1.0.0',
    displayName: 'stub',
    description: 'stub',
    capabilities: {
      candleIntervals: ['1h'],
      needsUserDataStream: false,
      needsMiniTicker: false,
      bundleProviders: [],
      operatorActions: [],
    },
    initialState: () => ({ schemaVersion: '1.0.0' }),
    bundleSchema: { parse: (value: unknown) => value },
    tick: () => {
      now += decideMs;
      return { nextState: { schemaVersion: '1.0.0' }, decisions: [], logs: [], metrics: [] };
    },
  } as unknown as Strategy;
  const registry = createRegistry();
  registry.register(strategy);

  const profile = {
    operatorId: OPERATOR,
    accountId: ACCOUNT,
    profileId: PROFILE,
    scope: { operatorId: OPERATOR, accountId: ACCOUNT, profileId: PROFILE },
    symbol: SYMBOL,
    strategyName: STRATEGY,
    strategyVersion: '1.0.0',
    config: {},
    bundleProvider: async () => ({ bundle: {} }),
    binanceMode: 'test',
    quoteAsset: 'USDT',
    weightLimit1m: 1200,
    candleInterval: '1h',
    technicalsConfig: { useOnlyWithinMin: 2, ifExpires: 'do-not-buy', intervals: [] },
    needsAccountDeployedQuote: false,
  } as unknown as ProfileTickContext;

  const deps = {
    redis: buildFakeRedis(),
    registry,
    clock: { nowMs: () => now },
    executor: {
      applyAll: vi.fn(async () => {
        now += actMs;
        return [];
      }),
    },
    chain: createChainByKey(),
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    coldLoad: {
      loadAccount: async () => ({ balances: {} }),
      loadAccountDeployedQuote: async () => '0',
      loadOpenOrders: async () => [],
      loadSymbolState: async () => null,
    },
    symbolInfoCache: { get: async () => SYMBOL_INFO },
    statePort: {
      loadForTick: async () => ({
        state: { schemaVersion: '1.0.0' },
        commit: async () => undefined,
      }),
    },
    marketDataPort,
    resolveProfile: async () => profile,
    auditShipper: {
      publish: async (e: AuditEntry) => {
        published.push(e);
      },
    },
    settleOverrideAction: vi.fn(async () => {}),
  } as unknown as TickHandlerDeps;

  const job = {
    data: {
      userId: String(OPERATOR),
      accountId: String(ACCOUNT),
      profileId: String(PROFILE),
      symbol: SYMBOL,
      event: 'resync',
      enqueuedAtMs: 0,
      payload: {},
    } satisfies TickJobData,
  } as unknown as Job<TickJobData>;

  await createTickHandler(deps)(job);
  expect(published).toHaveLength(1);
  expect(published[0]?.latencyMs).toBe(decideMs + actMs);
  return published[0]?.payload ?? {};
};

describe('tick handler: slow-tick timing on the audit payload', () => {
  it('splits a slow tick into the time to decide and the time to act', async () => {
    expect((await run(40, 15_000))['timing']).toEqual({ decidedMs: 40, executeMs: 15_000 });
    // Slow to decide is told apart from slow to act.
    expect((await run(2_500, 10))['timing']).toEqual({ decidedMs: 2_500, executeMs: 10 });
  });

  it('starts at exactly one second and leaves an ordinary tick without the field', async () => {
    expect((await run(400, 600))['timing']).toEqual({ decidedMs: 400, executeMs: 600 });
    expect(Object.keys(await run(400, 599))).not.toContain('timing');
  });
});
