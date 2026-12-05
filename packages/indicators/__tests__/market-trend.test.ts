// Regime classification and breadth math: pure, real sma/ema, no network.

import { describe, expect, it } from 'vitest';
import type { Candle } from '@app/strategy-core';

import { classifyTrend, computeBreadth, MIN_CANDLES } from '../src/market-trend.js';

const candle = (close: number, i: number): Candle => ({
  openTimeMs: i,
  closeTimeMs: i + 1,
  open: String(close),
  high: String(close),
  low: String(close),
  close: String(close),
  volume: '1',
  isClosed: true,
});
const series = (closes: readonly number[]): Candle[] => closes.map((c, i) => candle(c, i));
const ramp = (n: number, start = 100): number[] => Array.from({ length: n }, (_, i) => start + i);

const BULL = series(ramp(160)); // 100..259 rising
const BEAR = series([...ramp(160)].reverse()); // 259..100 falling
// Rises for 149 bars then the last close drops below the 50-day SMA while the
// fast EMA stays above the slow EMA — the two signals disagree → neutral.
const NEUTRAL = series([...ramp(149), 150]);

describe('classifyTrend', () => {
  it('classifies a sustained uptrend as bull', () => {
    const r = classifyTrend('BTCUSDT', BULL);
    expect(r?.regime).toBe('bull');
    expect(r?.symbol).toBe('BTCUSDT');
    expect(r?.price).toBe('259');
  });

  it('classifies a sustained downtrend as bear', () => {
    expect(classifyTrend('ETHUSDT', BEAR)?.regime).toBe('bear');
  });

  it('classifies disagreeing signals as neutral', () => {
    expect(classifyTrend('BTCUSDT', NEUTRAL)?.regime).toBe('neutral');
  });

  it('returns null when the window is shorter than the slow-EMA warmup', () => {
    expect(classifyTrend('BTCUSDT', series(ramp(MIN_CANDLES - 1)))).toBeNull();
  });
});

describe('computeBreadth', () => {
  it('counts only the quote universe that closed green', () => {
    const r = computeBreadth([
      { symbol: 'BTCUSDT', priceChangePercent: '1.2' },
      { symbol: 'ETHUSDT', priceChangePercent: '-0.4' },
      { symbol: 'SOLUSDT', priceChangePercent: '0' },
      { symbol: 'FOOBTC', priceChangePercent: '5' }, // non-USDT, excluded
    ]);
    expect(r).toEqual({ upCount: 1, total: 3, percentUp: 33.3 });
  });

  it('returns null on an empty universe', () => {
    expect(computeBreadth([{ symbol: 'FOOBTC', priceChangePercent: '5' }])).toBeNull();
  });
});
