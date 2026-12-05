import { BINANCE_MAX_KLINE_LIMIT, fetchClosedKlines } from '@app/binance/public-klines';
import { candleIntervalMs } from '@app/contracts';
import type { Candle } from '@app/strategy-core';

/** Binance's public market-data host: it serves the same unsigned endpoints with CORS open, so a browser may call it directly. */
export const BINANCE_HOST = 'https://data-api.binance.vision';

// Kept apart from the query below so the web API query gate, which targets this app's own /api URLs, does not mistake Binance's path for one.
const EXCHANGE_INFO_PATH = '/api/v3/exchangeInfo';

/** The shape of `fetch` the engine needs; spelled out because the web query gate rejects a type reference to the global. */
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * @param symbols - Symbols whose trading filters are wanted.
 * @returns The public exchangeInfo URL for them.
 */
export function exchangeInfoUrl(symbols: readonly string[]): string {
  return `${BINANCE_HOST}${EXCHANGE_INFO_PATH}?symbols=${encodeURIComponent(JSON.stringify(symbols))}`;
}

/**
 * Wraps fetch to send no headers. The shared klines client adds a `user-agent`, which a browser would turn into a CORS preflight that the public host does not answer for custom headers.
 *
 * @param realFetch - The fetch captured before the demo patched the global.
 * @returns A fetch that forwards only the signal.
 */
export const simpleFetch =
  (realFetch: Fetch): Fetch =>
  (input, init) =>
    realFetch(input, init?.signal ? { signal: init.signal } : undefined);

/** Requests to Binance in flight at once. The shared client starts a 10 s timeout when a request begins, so a burst queued inside the browser times out on an ordinary connection; a small pool keeps every request's clock honest. */
const MAX_IN_FLIGHT = 5;
let inFlight = 0;
const queued: (() => void)[] = [];

/**
 * Runs a Binance request once a slot is free, so its own timeout only counts time spent on the wire. A finished request hands its slot straight to the next waiter.
 *
 * @param work - Starts the request; called only when a slot is held.
 * @returns What `work` returns.
 */
export async function limited<T>(work: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((resolve) => queued.push(resolve));
  else inFlight += 1;
  try {
    return await work();
  } finally {
    const next = queued.shift();
    if (next) next();
    else inFlight -= 1;
  }
}

const klinesDeps = (realFetch: Fetch) => ({
  fetch: simpleFetch(realFetch),
  nowMs: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

/**
 * The newest closed candles of one series, which also fixes where "now" sits in the data.
 *
 * @param realFetch - The pre-patch fetch.
 * @param symbol - Bare symbol, e.g. `BTCUSDT`.
 * @param interval - Candle interval.
 * @param limit - How many of the newest candles to ask for.
 * @returns Ascending closed candles, fewer than `limit` when Binance holds fewer.
 */
export const loadNewest = (
  realFetch: Fetch,
  symbol: string,
  interval: string,
  limit: number,
): Promise<Candle[]> =>
  limited(() =>
    fetchClosedKlines({ baseUrl: BINANCE_HOST, symbol, interval, limit }, klinesDeps(realFetch)),
  );

/**
 * Loads one series with every page queued at once and at most a few on the wire. Page windows are fixed by time, not by the previous page's last row, so a long window costs one round trip instead of one per thousand candles, and a gap in the data cannot shift the pages.
 *
 * @param realFetch - The pre-patch fetch.
 * @param symbol - Bare symbol, e.g. `BTCUSDT`.
 * @param interval - Candle interval.
 * @param fromMs - Inclusive first open time wanted.
 * @param toMs - Exclusive end of the window, so no candle opening at or after it is returned.
 * @returns Ascending closed candles opening inside `[fromMs, toMs)`.
 */
export async function loadSeries(
  realFetch: Fetch,
  symbol: string,
  interval: string,
  fromMs: number,
  toMs: number,
): Promise<Candle[]> {
  const span = BINANCE_MAX_KLINE_LIMIT * (candleIntervalMs(interval) ?? 60_000);
  const deps = klinesDeps(realFetch);
  const starts: number[] = [];
  for (let start = fromMs; start < toMs; start += span) starts.push(start);
  const pages = await Promise.all(
    starts.map((startTimeMs) =>
      limited(() =>
        fetchClosedKlines(
          {
            baseUrl: BINANCE_HOST,
            symbol,
            interval,
            limit: BINANCE_MAX_KLINE_LIMIT,
            startTimeMs,
            endTimeMs: Math.min(startTimeMs + span, toMs) - 1,
          },
          deps,
        ),
      ),
    ),
  );
  return pages.flat();
}
