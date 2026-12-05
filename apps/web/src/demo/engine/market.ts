import { candleIntervalMs, projectSymbolFilters, type RawSymbolFilter } from '@app/contracts';
import { BREADTH_QUOTE, type BreadthTicker } from '@app/indicators/market-trend';
import type { Candle, SymbolInfo } from '@app/strategy-core';
import { z } from 'zod';

import {
  BINANCE_HOST,
  exchangeInfoUrl,
  limited,
  loadSeries,
  simpleFetch,
  type Fetch,
} from './candles';
import { MINUTE_MS } from './plan';

/** Everything the replay and the market reads need, from one source. */
export interface Market {
  readonly source: 'binance' | 'fallback';
  /** Exclusive end of the data: one millisecond after the newest closed one-minute candle. */
  readonly tipMs: number;
  readonly infos: readonly SymbolInfo[];
  /** The exchange rows as Binance returned them, kept so the snapshot script can freeze them. */
  readonly exchange: RawExchangeSymbols;
  /** Closed candles keyed `SYMBOL|interval`, ascending. */
  readonly series: Map<string, Candle[]>;
  /** The 24h change of every USDT pair, frozen with the fallback file; empty for a live market, whose tickers load apart (see `fetchBreadthTickers`). */
  readonly breadth: readonly BreadthTicker[];
}

const RawExchange = z.object({
  symbols: z.array(
    z.object({
      symbol: z.string(),
      baseAsset: z.string(),
      quoteAsset: z.string(),
      status: z.string(),
      filters: z.array(z.looseObject({ filterType: z.string() })),
    }),
  ),
});

/** One pair's 24h change as Binance's ticker endpoint reports it; parsing strips every other ticker field. */
const BreadthRow = z.object({ symbol: z.string(), priceChangePercent: z.string() });

/** The frozen candle file's shape: compact rows `[openTimeMs, open, high, low, close, volume]`, because a close time follows from the open and the interval. */
export const FallbackFile = z.object({
  tipMs: z.number().int(),
  /** Every USDT pair's 24h change as of when the file was generated, so the fallback's market breadth covers the exchange rather than the demo's few coins. */
  tickers: z.array(BreadthRow),
  exchange: RawExchange.shape.symbols,
  series: z.record(
    z.string(),
    z.array(z.tuple([z.number(), z.string(), z.string(), z.string(), z.string(), z.string()])),
  ),
});
export type FallbackFile = z.infer<typeof FallbackFile>;

export type RawExchangeSymbols = z.infer<typeof RawExchange>['symbols'];

// Spelled apart from the host for the same reason as the exchangeInfo path in candles.ts.
const TICKER_PATH = '/api/v3/ticker/24hr';

/**
 * Keeps only the pairs whose filters the strategies can trade on, so a pair with an unreadable filter never reaches a replay.
 *
 * @param exchange - Pairs as Binance's exchangeInfo lists them, filters still raw.
 * @returns One symbol info per pair whose filters project cleanly; the rest are dropped.
 */
export const toInfos = (exchange: RawExchangeSymbols): SymbolInfo[] =>
  exchange.flatMap((s) => {
    const filters = projectSymbolFilters(s.filters as unknown as RawSymbolFilter[]);
    return filters
      ? [
          {
            symbol: s.symbol,
            baseAsset: s.baseAsset,
            quoteAsset: s.quoteAsset,
            status: s.status,
            filters,
          },
        ]
      : [];
  });

/**
 * Reads every pair's 24h change from Binance's public host, the same all-symbols call (weight 80) the worker's market-trend cron makes, so the breadth is the exchange's and not the demo's handful of coins.
 *
 * @param realFetch - The fetch captured before the demo patched the global.
 * @returns The USDT pairs with their 24h change; rejects on a network, status or decode failure.
 */
export async function fetchBreadthTickers(realFetch: Fetch): Promise<BreadthTicker[]> {
  const res = await limited(() =>
    simpleFetch(realFetch)(`${BINANCE_HOST}${TICKER_PATH}`, {
      signal: AbortSignal.timeout(30_000),
    }),
  );
  if (!res.ok) throw new Error(`ticker/24hr: HTTP ${res.status}`);
  return z
    .array(BreadthRow)
    .parse(await res.json())
    .filter((t) => t.symbol.endsWith(BREADTH_QUOTE));
}

/** The series a set of profiles reads: the first open time to load, keyed `SYMBOL|interval`. */
export type Needs = ReadonlyMap<string, number>;

/**
 * Loads the series in `needs` from Binance's public host, every page queued and a few in flight at a time (see `limited`).
 *
 * @param realFetch - The fetch captured before the demo patched the global.
 * @param needs - Which series to load and from when.
 * @param endMs - Exclusive end of the window.
 * @returns The candles keyed like `needs`; rejects on any network, status or decode failure.
 */
export async function loadNeeds(
  realFetch: Fetch,
  needs: Needs,
  endMs: number,
): Promise<Map<string, Candle[]>> {
  const series = new Map<string, Candle[]>();
  await Promise.all(
    [...needs].map(async ([key, fromMs]) => {
      const [symbol = '', interval = ''] = key.split('|');
      series.set(key, await loadSeries(realFetch, symbol, interval, fromMs, endMs));
    }),
  );
  return series;
}

/**
 * Reads the trading rows for some symbols from Binance's public exchangeInfo.
 *
 * @param realFetch - The fetch captured before the demo patched the global.
 * @param symbols - Symbols whose rows are wanted; Binance refuses the whole request when any is unknown.
 * @returns The raw rows, and the response status so a caller can tell "unknown symbol" (400) from an outage.
 */
export async function fetchExchange(
  realFetch: Fetch,
  symbols: readonly string[],
): Promise<{ status: number; exchange: RawExchangeSymbols }> {
  const res = await limited(() =>
    simpleFetch(realFetch)(exchangeInfoUrl(symbols), { signal: AbortSignal.timeout(30_000) }),
  );
  return {
    status: res.status,
    exchange: res.ok ? RawExchange.parse(await res.json()).symbols : [],
  };
}

/**
 * Loads the replay window from Binance's public host. The window end comes from the clock rather than from a first "newest candle" request, which would add a full round trip before anything could load; the data's own newest minute then fixes where the market really ends.
 *
 * @param realFetch - The fetch captured before the demo patched the global.
 * @param symbols - Every symbol whose exchange filters are wanted.
 * @param needsFor - The series to load for a window ending at the given instant.
 * @param fixedEndMs - Pins the window end instead of reading the clock; the snapshot script uses it to regenerate a known window.
 * @returns The market; rejects on any network, status or decode failure so the caller can fall back.
 */
export async function loadLiveMarket(
  realFetch: Fetch,
  symbols: readonly string[],
  needsFor: (endMs: number) => Needs,
  fixedEndMs?: number,
): Promise<Market> {
  const endMs = fixedEndMs ?? Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
  const [series, { status, exchange }] = await Promise.all([
    loadNeeds(realFetch, needsFor(endMs), endMs),
    fetchExchange(realFetch, symbols),
  ]);
  if (status !== 200) throw new Error(`exchangeInfo: HTTP ${status}`);
  const infos = toInfos(exchange);
  // BTCUSDT is the clock because it is always loaded and the poll reads the same series; completion order would pick an arbitrary symbol.
  const last = series.get('BTCUSDT|1m')?.at(-1);
  if (!last || infos.length !== symbols.length) {
    throw new Error('Binance returned no usable market data');
  }
  return { source: 'binance', tipMs: last.closeTimeMs + 1, infos, exchange, series, breadth: [] };
}

/**
 * Builds a market from the bundled frozen candles, used when Binance cannot be reached.
 *
 * @param file - The parsed fallback file.
 * @returns The frozen market, with prices as of when the file was generated.
 */
export function marketFromFallback(file: FallbackFile): Market {
  const series = new Map<string, Candle[]>();
  for (const [key, rows] of Object.entries(file.series)) {
    const step = candleIntervalMs(key.split('|')[1] ?? '') ?? 0;
    series.set(
      key,
      rows.map(([openTimeMs, open, high, low, close, volume]) => ({
        openTimeMs,
        closeTimeMs: openTimeMs + step - 1,
        open,
        high,
        low,
        close,
        volume,
        isClosed: true as const,
      })),
    );
  }
  return {
    source: 'fallback',
    tipMs: file.tipMs,
    infos: toInfos(file.exchange),
    exchange: file.exchange,
    series,
    breadth: file.tickers,
  };
}
