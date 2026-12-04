// Serves Binance's public klines, exchangeInfo and all-symbols 24h tickers from the same frozen file the demo bundles as its offline fallback, so the browser walk needs no network and always replays the same candles.

import { readFileSync } from 'node:fs';

import type { Page } from '@playwright/test';

export interface Frozen {
  tipMs: number;
  tickers: { symbol: string; priceChangePercent: string }[];
  exchange: { symbol: string }[];
  series: Record<string, [number, string, string, string, string, string][]>;
}

export const FROZEN: Frozen = JSON.parse(
  readFileSync(
    new URL('../../apps/web/src/demo/engine/fallback-candles.json', import.meta.url),
    'utf8',
  ),
) as Frozen;

export const BINANCE_HOST: RegExp = /^https?:\/\/([^/]*\.)?binance\.(com|vision)\//;
const STEP_MS: Record<string, number> = { '1m': 60_000, '1h': 3_600_000, '1d': 86_400_000 };
const CORS = { 'access-control-allow-origin': '*' };

/**
 * Answers every Binance request from the frozen candles, with Binance's paging rules: a start time returns the first rows from it, otherwise the newest rows. The clock starts half a minute after the frozen window ends, because the demo asks for candles up to the current minute.
 *
 * @param page - The page to stub; call before `goto`.
 * @param status - Answer every Binance request with this HTTP status instead, to simulate an outage.
 * @returns The URLs requested, so a test can prove Binance was reached only through the stub.
 */
export async function stubBinance(page: Page, status = 200): Promise<string[]> {
  const urls: string[] = [];
  // Shifts Date only. Playwright's page.clock also replaces `performance`, which would drop the engine's timing marks.
  await page.addInitScript((target: number) => {
    const offset = target - Date.now();
    const RealDate = Date;
    class ShiftedDate extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [RealDate.now() + offset]) as [number]));
      }
      static override now(): number {
        return RealDate.now() + offset;
      }
    }
    window.Date = ShiftedDate as DateConstructor;
  }, FROZEN.tipMs + 30_000);
  await page.route(BINANCE_HOST, (route) => {
    const url = new URL(route.request().url());
    urls.push(url.href);
    if (status !== 200) return route.fulfill({ status, headers: CORS, body: 'down' });
    if (url.pathname.endsWith('/ticker/24hr')) {
      return route.fulfill({ headers: CORS, json: FROZEN.tickers });
    }
    if (url.pathname.endsWith('/exchangeInfo')) {
      const wanted = JSON.parse(url.searchParams.get('symbols') ?? '[]') as string[];
      const rows = FROZEN.exchange.filter((row) => wanted.includes(row.symbol));
      // Binance refuses the whole request when any requested symbol is unknown.
      if (rows.length !== wanted.length) {
        return route.fulfill({
          status: 400,
          headers: CORS,
          json: { code: -1121, msg: 'Invalid symbol.' },
        });
      }
      return route.fulfill({ headers: CORS, json: { symbols: rows } });
    }
    const q = url.searchParams;
    const step = STEP_MS[q.get('interval') ?? ''] ?? 0;
    const start = q.has('startTime') ? Number(q.get('startTime')) : -Infinity;
    const end = q.has('endTime') ? Number(q.get('endTime')) : Infinity;
    const inRange = (FROZEN.series[`${q.get('symbol')}|${q.get('interval')}`] ?? []).filter(
      ([t]) => t >= start && t <= end,
    );
    const limit = Number(q.get('limit') ?? 500);
    const rows = q.has('startTime') ? inRange.slice(0, limit) : inRange.slice(-limit);
    return route.fulfill({
      headers: CORS,
      json: rows.map(([t, o, h, l, c, v]) => [
        t,
        o,
        h,
        l,
        c,
        v,
        t + step - 1,
        '0',
        0,
        '0',
        '0',
        '0',
      ]),
    });
  });
  return urls;
}
