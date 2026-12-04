import { replaySeriesStarts } from '@app/strategy-backtest';

import type { Needs } from './market';
import { candleIntervalOf, replayParams } from './plan';
import type { DemoProfile } from './seed';
import { defaultConfigOf, replayableStrategies } from './strategy';

/** Symbols read for the benchmark line and the market trend whatever the profiles hold, the worker's own trend proxies. */
export const MARKET_SYMBOLS: readonly string[] = ['BTCUSDT', 'ETHUSDT'];

/**
 * Every series the demo must hold: what each profile's replay reads, plus the market symbols. Each series is loaded from the earliest start any reader needs, so profiles share candles.
 *
 * @param profiles - Every profile in the world, so each symbol page has candles.
 * @param endMs - Exclusive end of the window.
 * @param windowDays - How many days of history the window covers.
 * @returns The first open time to load, keyed `SYMBOL|interval`.
 */
export function seriesNeeds(
  profiles: readonly DemoProfile[],
  endMs: number,
  windowDays: number,
): Needs {
  const needs = new Map<string, number>();
  const readers: { symbols: readonly string[]; config: unknown }[] = profiles.map((p) => ({
    symbols: p.symbols,
    config: p.config,
  }));
  const first = replayableStrategies()[0];
  if (first) readers.push({ symbols: MARKET_SYMBOLS, config: defaultConfigOf(first) });
  for (const { symbols, config } of readers) {
    if (symbols.length === 0) continue;
    const starts = replaySeriesStarts(
      config,
      replayParams(symbols, endMs, candleIntervalOf(config), windowDays, '1'),
    );
    for (const symbol of symbols) {
      for (const [seriesInterval, fromMs] of starts) {
        const key = `${symbol}|${seriesInterval}`;
        needs.set(key, Math.min(needs.get(key) ?? Infinity, fromMs));
      }
    }
  }
  return needs;
}
