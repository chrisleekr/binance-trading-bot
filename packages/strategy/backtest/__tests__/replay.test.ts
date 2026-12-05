import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BacktestParams } from '@app/contracts';
import type { Candle, SymbolInfo } from '@app/strategy-core';
import { trailingTrade } from '@app/strategy-trailing-trade';
import {
  BacktestCancelledError,
  TECHNICALS_SOURCE_CANDLE_LIMIT,
  replayPrepared,
  replaySeriesStarts,
  type Hasher,
  type ReplayPreparedInput,
} from '../src/index.js';

const MIN = 60_000;
const STEPS: Readonly<Record<string, number>> = {
  '1m': MIN,
  '5m': 5 * MIN,
  '1h': 60 * MIN,
  '1d': 1_440 * MIN,
};
const DAY = STEPS['1d'] as number;
// Far enough from epoch that every lookback stays non-negative.
const FROM = 2_000 * DAY;
const TO = FROM + 2 * 60 * MIN;
const HEX_64 = /^[0-9a-f]{64}$/;

const createStreamingHash = (): Hasher => {
  const h = createHash('sha256');
  return { update: (text) => void h.update(text), digest: () => h.digest('hex') };
};

// A deterministic wobble, since the Technicals rating needs prices that move.
const priceAt = (t: number): number => 100 + ((t / MIN) % 17) * 0.1;

const series = (interval: string, toMs: number): Candle[] => {
  const step = STEPS[interval] as number;
  const rows: Candle[] = [];
  for (let t = Math.ceil((FROM - 1_200 * step) / step) * step; t + step <= toMs; t += step) {
    const price = priceAt(t);
    rows.push({
      openTimeMs: t,
      closeTimeMs: t + step - 1,
      open: price.toFixed(2),
      high: (price + 0.5).toFixed(2),
      low: (price - 0.5).toFixed(2),
      close: price.toFixed(2),
      volume: '1000',
      isClosed: true,
    });
  }
  return rows;
};

const info: SymbolInfo = {
  symbol: 'BTCUSDT',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  filters: {
    minNotional: '0',
    tickSize: '0.01',
    stepSize: '0.00000001',
    minQty: '0',
    maxQty: '1000000',
    minPrice: '0',
    maxPrice: '1000000',
  },
} as SymbolInfo;

const config = { ...(trailingTrade.defaultConfig as object), candleInterval: '5m' };

const candlesFor = (toMs: number) =>
  new Map(Object.keys(STEPS).map((i) => [`BTCUSDT|${i}`, series(i, toMs)]));

const paramsOf = (over: Partial<BacktestParams> = {}): BacktestParams =>
  ({
    symbols: ['BTCUSDT'],
    strategyInterval: '5m',
    detailInterval: '1m',
    decisionInterval: '5m',
    fromMs: FROM,
    toMs: TO,
    fees: { makerBps: 0, takerBps: 0 },
    slippageBps: 0,
    spreadBps: 0,
    volumeCapPct: 10,
    initialQuoteBalance: '1000',
    discoveryMode: false,
    ...over,
  }) as BacktestParams;

const inputOf = (over: Partial<ReplayPreparedInput> = {}): ReplayPreparedInput => ({
  strategy: trailingTrade as never,
  config,
  params: paramsOf(),
  symbolInfos: [info],
  candlesByKey: candlesFor(TO),
  buildId: 'abc1234',
  createHash: createStreamingHash,
  yieldToLoop: async () => {},
  paceDataSource: (source) => source,
  ...over,
});

describe('replaySeriesStarts', () => {
  it('starts the detail series at the run and every native series one horizon earlier', () => {
    const starts = replaySeriesStarts(config, paramsOf());
    // The detail interval is also native, so it takes the earlier start: its warm-up window is read too.
    expect(starts.get('1m')).toBe(FROM - TECHNICALS_SOURCE_CANDLE_LIMIT * MIN);
    expect(starts.get('5m')).toBe(FROM - TECHNICALS_SOURCE_CANDLE_LIMIT * 5 * MIN);
    expect(starts.get('1d')).toBe(FROM - TECHNICALS_SOURCE_CANDLE_LIMIT * DAY);
  });

  it('starts a detail interval that is not native at the run itself', () => {
    const hourly = { ...config, candleInterval: '1h' };
    const starts = replaySeriesStarts(
      hourly,
      paramsOf({ strategyInterval: '1h', detailInterval: '5m' }),
    );
    expect(starts.get('5m')).toBe(FROM);
    expect(starts.get('1h')).toBe(FROM - TECHNICALS_SOURCE_CANDLE_LIMIT * 60 * MIN);
  });
});

describe('replayPrepared', () => {
  it('returns the wire result with SHA-256 fingerprints and the injected hook calls', async () => {
    const yieldToLoop = vi.fn(async () => undefined);
    const paceDataSource = vi.fn((source) => source);
    const onProgress = vi.fn();
    const onEquityMark = vi.fn();
    const { result, configFingerprint } = await replayPrepared(
      inputOf({ yieldToLoop, paceDataSource, onProgress, onEquityMark }),
    );
    expect(result.simulation?.dataFingerprint).toMatch(HEX_64);
    expect(result.simulation?.contextFingerprint).toMatch(HEX_64);
    expect(configFingerprint).toMatch(/^[0-9a-f]+$/);
    expect(yieldToLoop).toHaveBeenCalledTimes(1);
    expect(paceDataSource).toHaveBeenCalledTimes(1);
    expect(onEquityMark).toHaveBeenCalled();
    expect(onProgress).toHaveBeenLastCalledWith({ pct: 99, phase: 'finalize' });
  });

  it('reports the final state once and leaves the result untouched', async () => {
    const onFinalState = vi.fn();
    const baseline = await replayPrepared(inputOf());
    const observed = await replayPrepared(inputOf({ onFinalState }));
    expect(onFinalState).toHaveBeenCalledTimes(1);
    const final = onFinalState.mock.calls[0]?.[0];
    expect(final.states).toBeInstanceOf(Map);
    expect(final.states.has('BTCUSDT')).toBe(true);
    expect(Array.isArray(final.restingOrders)).toBe(true);
    expect(final.balances.balances.USDT).toBeDefined();
    expect(observed.result).toEqual(baseline.result);
    // The order history carries every fill the wire trade list has, so a host can show orders without a second source of truth.
    const ledgerFills = final.orders.flatMap((o: { fills: unknown[] }) => o.fills);
    expect(observed.result.trades.length).toBeGreaterThan(0);
    expect(ledgerFills).toHaveLength(observed.result.trades.length);
  });

  it('is deterministic and reacts to a changed candle', async () => {
    const first = await replayPrepared(inputOf());
    const second = await replayPrepared(inputOf());
    expect(second.result.simulation).toEqual(first.result.simulation);
    const edited = candlesFor(TO);
    const bars = edited.get('BTCUSDT|1m') as Candle[];
    const last = bars.length - 1;
    bars[last] = { ...(bars[last] as Candle), close: '1.00' };
    const repaired = await replayPrepared(inputOf({ candlesByKey: edited }));
    expect(repaired.result.simulation?.dataFingerprint).not.toBe(
      first.result.simulation?.dataFingerprint,
    );
  });

  it('fingerprints the data as SHA-256 over the concatenation of the streamed pieces', async () => {
    const pieces: string[][] = [];
    await replayPrepared(
      inputOf({
        createHash: () => {
          const inner = createStreamingHash();
          const own: string[] = [];
          pieces.push(own);
          return { update: (t) => (own.push(t), inner.update(t)), digest: () => inner.digest() };
        },
      }),
    );
    const joined = (pieces[0] ?? []).join('');
    expect(pieces).toHaveLength(2);
    expect(joined).toContain('BTCUSDT|1m\n');
    const { result } = await replayPrepared(inputOf());
    expect(result.simulation?.dataFingerprint).toBe(
      createHash('sha256').update(joined).digest('hex'),
    );
  });

  it('notes the missing spread and volume cap as data warnings', async () => {
    const { result } = await replayPrepared(
      inputOf({ params: paramsOf({ spreadBps: null, volumeCapPct: null } as never) }),
    );
    expect(result.dataWarnings.some((w) => w.includes('spreadBps'))).toBe(true);
    expect(result.dataWarnings.some((w) => w.includes('volumeCapPct'))).toBe(true);
  });

  it('notes equal detail and strategy intervals', async () => {
    const { result } = await replayPrepared(
      inputOf({ params: paramsOf({ detailInterval: '5m' }) }),
    );
    expect(result.modelNotes.some((n) => n.includes('detail interval equals'))).toBe(true);
  });

  it('rejects a window with no detail candles', async () => {
    await expect(replayPrepared(inputOf({ candlesByKey: new Map() }))).rejects.toThrow(
      /nothing to replay/,
    );
  });

  it('aborts with BacktestCancelledError when shouldCancel returns true', async () => {
    await expect(replayPrepared(inputOf({ shouldCancel: () => true }))).rejects.toBeInstanceOf(
      BacktestCancelledError,
    );
  });
});
