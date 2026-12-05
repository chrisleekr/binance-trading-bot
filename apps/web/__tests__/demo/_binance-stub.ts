import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { FallbackFile } from '@/demo/engine/market';

/** The bundled frozen candles, the same file the demo falls back to and CI serves as Binance. */
export const FROZEN = JSON.parse(
  readFileSync(join(process.cwd(), 'src/demo/engine/fallback-candles.json'), 'utf8'),
) as FallbackFile;

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/**
 * A fetch that answers Binance's public klines, exchangeInfo and all-symbols 24h tickers from the frozen file, with Binance's own paging rules: a start time returns the first rows from it, no start time the newest rows.
 *
 * @param status - Answer everything with this HTTP status instead, to simulate an outage.
 * @param padBack - Answer a range that starts before the frozen candles with flat candles at the first frozen close, so a window longer than the frozen one is fully covered.
 * @returns The stub plus the URLs it was asked for.
 */
export const binanceStub = (status = 200, padBack = false) => {
  const urls: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    urls.push(url.href);
    if (status !== 200) return new Response('down', { status });
    if (url.pathname.endsWith('/ticker/24hr')) return json(FROZEN.tickers);
    if (url.pathname.endsWith('/exchangeInfo')) {
      const wanted = JSON.parse(url.searchParams.get('symbols') ?? '[]') as string[];
      const rows = FROZEN.exchange.filter((row) => wanted.includes(row.symbol));
      // Binance refuses the whole request when any requested symbol is unknown.
      if (rows.length !== wanted.length) {
        return new Response(JSON.stringify({ code: -1121, msg: 'Invalid symbol.' }), {
          status: 400,
        });
      }
      return json({ symbols: rows });
    }
    const q = url.searchParams;
    const key = `${q.get('symbol')}|${q.get('interval')}`;
    const step = { '1m': 60_000, '1h': 3_600_000, '1d': 86_400_000 }[q.get('interval') ?? ''] ?? 0;
    const start = q.has('startTime') ? Number(q.get('startTime')) : -Infinity;
    const end = q.has('endTime') ? Number(q.get('endTime')) : Infinity;
    const limit = Number(q.get('limit') ?? 500);
    const frozen = FROZEN.series[key] ?? [];
    const first = frozen[0];
    const flat: typeof frozen = [];
    if (padBack && first && q.has('startTime') && start < first[0]) {
      for (let t = Math.ceil(start / step) * step; t < first[0] && t <= end; t += step) {
        flat.push([t, first[1], first[1], first[1], first[1], '0']);
      }
    }
    const inRange = [...flat, ...frozen].filter(([t]) => t >= start && t <= end);
    const rows = q.has('startTime') ? inRange.slice(0, limit) : inRange.slice(-limit);
    return json(
      rows.map(([t, o, h, l, c, v]) => [t, o, h, l, c, v, t + step - 1, '0', 0, '0', '0', '0']),
    );
  }) as typeof fetch;
  return { fetch: fetchStub, urls };
};
