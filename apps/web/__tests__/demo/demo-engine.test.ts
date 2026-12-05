import { createHash } from 'node:crypto';

import { BacktestListResponse } from '@app/contracts';
import type { MarketDataSource } from '@app/strategy-backtest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSeries } from '@/demo/engine/candles';
import { fetchExchange, loadLiveMarket, loadNeeds } from '@/demo/engine/market';
import { DAY_MS, EXTENDED_WINDOW_DAYS, createSha256 } from '@/demo/engine/plan';
import { paceDataSource, yieldToBrowser } from '@/demo/engine/replay';
import { TT_PROFILE_ID } from '@/demo/engine/seed';
import { allStrategies } from '@/demo/engine/strategy';

import { FROZEN, binanceStub } from './_binance-stub';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const prof = `/api/accounts/${ACCOUNT}/profiles/${TT_PROFILE_ID}`;

/** A clean engine, server and store, because the engine keeps module state. */
const fresh = async () => {
  vi.resetModules();
  const engine = await import('@/demo/engine/engine');
  const { demoApp } = await import('@/demo/server');
  const ready = new Promise<void>((resolve) => {
    const off = engine.subscribe((snap) => {
      if (snap.status === 'ready') {
        off();
        resolve();
      }
    });
  });
  const call = (path: string) => demoApp.fetch(new Request(`http://localhost${path}`));
  return { engine, ready, call };
};

// Each startEngine creates a real 60 s interval that resetModules never clears.
const intervalIds: ReturnType<typeof setInterval>[] = [];
const realSetInterval = globalThis.setInterval;
beforeEach(() => {
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((
    ...args: Parameters<typeof setInterval>
  ) => {
    const id = realSetInterval(...args);
    intervalIds.push(id);
    return id;
  }) as typeof setInterval);
});
afterEach(() => {
  for (const id of intervalIds.splice(0)) clearInterval(id);
  vi.restoreAllMocks();
});

describe('candle loading', () => {
  it('asks for each page by time, with no request headers, and joins them in order', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const step = 60_000;
    const base = 1_700_000_000_000 - (1_700_000_000_000 % step);
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url: url.href, init });
      const start = Number(url.searchParams.get('startTime'));
      const end = Number(url.searchParams.get('endTime'));
      const rows = [];
      for (let t = start; t <= end && rows.length < 1000; t += step) {
        rows.push([t, '1', '2', '0.5', '1.5', '10', t + step - 1, '0', 0, '0', '0', '0']);
      }
      return new Response(JSON.stringify(rows));
    }) as typeof fetch;
    const candles = await loadSeries(stub, 'BTCUSDT', '1m', base, base + 2_500 * step);
    expect(candles).toHaveLength(2_500);
    expect(calls).toHaveLength(3);
    // A custom header would turn every call into a CORS preflight Binance's public host does not answer.
    for (const call of calls) expect(call.init?.headers).toBeUndefined();
    expect(candles.map((c) => c.openTimeMs)).toEqual(
      [...candles.map((c) => c.openTimeMs)].sort((a, b) => a - b),
    );
    expect(calls[1]?.url).toContain(`startTime=${base + 1_000 * step}`);
  });
});

describe('request pool', () => {
  it('keeps only a few requests on the wire, so none times out waiting in the browser queue', async () => {
    let active = 0;
    let peak = 0;
    const stub = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      const start = Number(url.searchParams.get('startTime'));
      return new Response(
        JSON.stringify([
          [start, '1', '2', '0.5', '1.5', '10', start + 59_999, '0', 0, '0', '0', '0'],
        ]),
      );
    }) as typeof fetch;
    const needs = new Map(
      ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'].map((s) => [`${s}|1m`, 0] as const),
    );
    // 5 series x 3 pages = 15 requests queued at once.
    const series = await loadNeeds(stub, needs, 3 * 1_000 * 60_000);
    expect([...series.values()].every((rows) => rows.length === 3)).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
  });
});

describe('hash and pacing', () => {
  it('matches node:crypto SHA-256, which the replay fingerprints require', () => {
    for (const text of ['', 'abc', 'BTCUSDT|1m\n1,2,3', 'é€😀'.repeat(50)]) {
      const h = createSha256();
      h.update(text.slice(0, 2));
      h.update(text.slice(2));
      expect(h.digest()).toBe(createHash('sha256').update(text).digest('hex'));
    }
  });

  const ticks = (n: number): MarketDataSource => ({
    stream: () =>
      (async function* () {
        for (let i = 0; i < n; i += 1) yield { i } as never;
      })(),
  });
  const drain = async (source: MarketDataSource): Promise<number> => {
    let count = 0;
    for await (const _tick of source.stream({} as never)) count += 1;
    return count;
  };

  it('yields once per frame of work, and drops no tick', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 20));
    const cede = vi.fn(async () => undefined);
    expect(await drain(paceDataSource(ticks(5), cede))).toBe(5);
    expect(cede).toHaveBeenCalledTimes(5);
  });

  it('does not yield while the work is under a frame', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const cede = vi.fn(async () => undefined);
    expect(await drain(paceDataSource(ticks(5), cede))).toBe(5);
    expect(cede).not.toHaveBeenCalled();
  });

  // A microtask-only yield would let the replay hold the thread, so the browser yield must resolve on a later task: microtasks queued after it all run first.
  it('gives the thread back on a later task, not a microtask', async () => {
    let resolved = false;
    const yielded = yieldToBrowser().then(() => {
      resolved = true;
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(resolved).toBe(false);
    await yielded;
    expect(resolved).toBe(true);
  });
});

describe('engine sources', () => {
  // The stub serves candles only up to the frozen tip, and the engine asks for candles up to the current minute.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FROZEN.tipMs + 30_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses live candles when Binance answers, with every profile replayed to its newest closed minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    const stub = binanceStub();
    engine.startEngine(stub.fetch);
    await ready;
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    expect(snap.source).toBe('binance');
    expect(snap.runs.size).toBe(snap.world.profiles.length);
    for (const run of snap.runs.values()) expect(run.toMs).toBe(FROZEN.tipMs);
    expect(warn).not.toHaveBeenCalled();
    expect(stub.urls.every((u) => u.startsWith('https://data-api.binance.vision/'))).toBe(true);
  }, 120_000);

  it('replays a longer window in the background and swaps it in once it lands', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    engine.startEngine(binanceStub(200, true).fetch);
    await ready;
    // The first result is the short window, so the page paints before the longer download finishes.
    expect(engine.getSnapshot().windowDays).toBe(1);
    const first = engine.getSnapshot().runs.get(TT_PROFILE_ID);
    expect((first?.toMs ?? 0) - (first?.fromMs ?? 0)).toBe(DAY_MS);
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    expect(snap.windowDays).toBe(EXTENDED_WINDOW_DAYS);
    const run = snap.runs.get(TT_PROFILE_ID);
    expect((run?.toMs ?? 0) - (run?.fromMs ?? 0)).toBe(EXTENDED_WINDOW_DAYS * DAY_MS);
  }, 180_000);

  it('holds a read until every profile has replayed, then answers from the complete world', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, call } = await fresh();
    engine.startEngine(binanceStub().fetch);
    const res = await call(`${prof}/dashboard`);
    // Answered only after the last profile's first replay, never from the empty snapshot.
    expect(res.status).toBe(200);
    expect(engine.getSnapshot().status).toBe('ready');
    expect(engine.getSnapshot().runs.size).toBe(engine.getSnapshot().world.profiles.length);
    await engine.whenIdle();
  }, 120_000);

  it('lets a read through after the cap when the engine never gets ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { engine } = await fresh();
    // A fetch that never answers keeps the first load pending forever.
    engine.startEngine(() => new Promise<Response>(() => undefined));
    let released = false;
    const wait = engine.whenReady(20_000).then(() => {
      released = true;
    });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(released).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(released).toBe(true);
    expect(engine.getSnapshot().status).toBe('loading');
  });

  it('answers later reads at once after one wait has hit the cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { engine } = await fresh();
    engine.startEngine(() => new Promise<Response>(() => undefined));
    const first = engine.whenReady(20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    await first;
    let released = false;
    void engine.whenReady(20_000).then(() => {
      released = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(released).toBe(true);
  });

  it('keeps notifying the other listeners when one throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { engine } = await fresh();
    engine.subscribe(() => {
      throw new Error('boom');
    });
    const seen = vi.fn();
    engine.subscribe(seen);
    engine.startEngine(binanceStub(500).fetch);
    await engine.whenIdle();
    expect(seen).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith('demo engine: listener failed', expect.any(Error));
  }, 120_000);

  it('shows the backtest run as running until the extended window lands, then freezes it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready, call } = await fresh();
    const reasons: string[] = [];
    engine.subscribe((_snap, reason) => reasons.push(reason));
    const progress: string[] = [];
    engine.onBacktestProgress((id, update) => {
      if (id === TT_PROFILE_ID) progress.push(update.phase);
    });
    engine.startEngine(binanceStub(200, true).fetch);
    await ready;
    const runsUrl = `${prof}/backtests`;
    const running = BacktestListResponse.parse(await (await call(runsUrl)).json());
    expect(engine.getSnapshot().backtests).toBeNull();
    expect(running.items.map((i) => i.status)).toEqual(['running']);
    await engine.whenIdle();
    const done = BacktestListResponse.parse(await (await call(runsUrl)).json());
    expect(done.items.map((i) => i.status)).toEqual(['done']);
    // Only the extended replay reports progress, and it stops once the run is frozen.
    expect(progress).toContain('replay');
    expect(engine.getBacktestProgress(TT_PROFILE_ID)).toBeUndefined();
    expect(done.items[0]?.runId).toBe(running.items[0]?.runId);
    expect(done.items[0]?.toMs - done.items[0]!.fromMs).toBe(EXTENDED_WINDOW_DAYS * DAY_MS);
    expect(reasons.filter((r) => r === 'backtest')).toHaveLength(1);
    // The frozen run is the extended replay itself, not a later one.
    expect(engine.getSnapshot().backtests?.get(TT_PROFILE_ID)).toBe(
      engine.getSnapshot().runs.get(TT_PROFILE_ID),
    );
  }, 180_000);

  it('keeps the short window when Binance answers the longer one with less history than asked for', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    engine.startEngine(binanceStub().fetch);
    await ready;
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    expect(snap.windowDays).toBe(1);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('less history than asked for'));
    // The short window's results stay on screen rather than being replaced by a replay over a gap.
    expect(snap.runs.get(TT_PROFILE_ID)?.result.roundTrips.length).toBeGreaterThan(0);
  }, 120_000);

  it('keeps the live one-day market, and says nothing about a snapshot, when only the longer history fails to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    const stub = binanceStub(200, true);
    let exchangeCalls = 0;
    // The first load is the one-day window; every later load is the longer one, and it never answers.
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/exchangeInfo')) exchangeCalls += 1;
      if (exchangeCalls >= 2) throw new Error('network down');
      return stub.fetch(input, init);
    }) as typeof fetch;
    engine.startEngine(flaky);
    await ready;
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    expect(snap.source).toBe('binance');
    expect(snap.windowDays).toBe(1);
    expect(snap.backtests?.size).toBe(snap.world.profiles.length);
    expect(
      warn.mock.calls.filter(([m]) => String(m).includes('Binance is unreachable')),
    ).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('7-day history did not load'),
      expect.anything(),
    );
  }, 180_000);

  it('stops asking for the longer window after its load failed, so every minute does not repeat the failing request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let tick: () => void = () => undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      tick = fn;
      return 0;
    }) as unknown as typeof setInterval);
    const { engine, ready } = await fresh();
    const stub = binanceStub(200, true);
    let exchangeCalls = 0;
    let injected = false;
    // Only the longer load fails; the poll then sees a candle two hours on, which forces a reload at whatever window is current.
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/exchangeInfo')) {
        exchangeCalls += 1;
        if (exchangeCalls === 2) throw new Error('network down');
      }
      const res = await stub.fetch(input, init);
      if (
        injected &&
        url.searchParams.get('symbol') === 'BTCUSDT' &&
        url.searchParams.get('interval') === '1m' &&
        !url.searchParams.has('startTime')
      ) {
        const rows = (await res.json()) as unknown[][];
        const last = rows.at(-1) as unknown[];
        const open = Number(last[0]) + 2 * 3_600_000;
        return new Response(
          JSON.stringify([[open, '1', '1', '1', '1', '1', open + 59_999, '0', 0, '0', '0', '0']]),
        );
      }
      return res;
    }) as typeof fetch;
    engine.startEngine(flaky);
    await ready;
    await engine.whenIdle();
    expect(exchangeCalls).toBe(2);
    stub.urls.length = 0;
    injected = true;
    // The injected candle must read as closed.
    vi.setSystemTime(FROZEN.tipMs + 3 * 3_600_000);
    tick();
    await vi.waitFor(() => expect(exchangeCalls).toBe(3), { timeout: 60_000 });
    await engine.whenIdle();
    const starts = stub.urls
      .filter(
        (u) =>
          u.includes('symbol=BTCUSDT') && u.includes('interval=1m') && u.includes('startTime='),
      )
      .map((u) => Number(new URL(u).searchParams.get('startTime')));
    expect(starts.length).toBeGreaterThan(0);
    expect(Math.min(...starts)).toBeGreaterThan(FROZEN.tipMs - 3 * DAY_MS);
  }, 180_000);

  it('drops the snapshot breadth on recovery even when the live tickers fail to load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let tick: () => void = () => undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      tick = fn;
      return 0;
    }) as unknown as typeof setInterval);
    const { engine, ready } = await fresh();
    const down = binanceStub(500).fetch;
    const upStub = binanceStub(200, true).fetch;
    const up = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/ticker/24hr')
        ? new Response('', { status: 500 })
        : upStub(input, init)) as typeof fetch;
    let online = false;
    engine.startEngine(((input: RequestInfo | URL, init?: RequestInit) =>
      (online ? up : down)(input, init)) as typeof fetch);
    await ready;
    await engine.whenIdle();
    expect(engine.getSnapshot().breadth.length).toBeGreaterThan(0);
    online = true;
    tick();
    await vi.waitFor(() => expect(engine.getSnapshot().source).toBe('binance'), {
      timeout: 60_000,
    });
    await engine.whenIdle();
    expect(engine.getSnapshot().breadth).toHaveLength(0);
  }, 180_000);

  it('extends to the longer window when a poll first reaches Binance after an outage from page load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let tick: () => void = () => undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      tick = fn;
      return 0;
    }) as unknown as typeof setInterval);
    const { engine, ready } = await fresh();
    const down = binanceStub(500).fetch;
    const upStub = binanceStub(200, true).fetch;
    const up = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/ticker/24hr')
        ? new Response(JSON.stringify([{ symbol: 'AAAUSDT', priceChangePercent: '1' }]))
        : upStub(input, init)) as typeof fetch;
    let online = false;
    engine.startEngine(((input: RequestInfo | URL, init?: RequestInit) =>
      (online ? up : down)(input, init)) as typeof fetch);
    await ready;
    await engine.whenIdle();
    expect(engine.getSnapshot().source).toBe('fallback');
    const frozenBreadth = engine.getSnapshot().breadth;
    expect(frozenBreadth).not.toHaveLength(1);
    online = true;
    tick();
    await vi.waitFor(() => expect(engine.getSnapshot().source).toBe('binance'), {
      timeout: 60_000,
    });
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    expect(snap.breadth).toHaveLength(1);
    expect(snap.windowDays).toBe(EXTENDED_WINDOW_DAYS);
    // The outage already froze a short run per profile, so the size alone cannot tell a replaced run from a stale one.
    for (const profile of snap.world.profiles) {
      const frozen = snap.backtests?.get(profile.id);
      expect(frozen, profile.name).toBe(snap.runs.get(profile.id));
      expect(frozen!.toMs - frozen!.fromMs, profile.name).toBe(EXTENDED_WINDOW_DAYS * DAY_MS);
    }
  }, 180_000);

  it('keeps notifying the other progress listeners when one throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    let counted = 0;
    engine.onBacktestProgress(() => {
      throw new Error('boom');
    });
    engine.onBacktestProgress(() => {
      counted += 1;
    });
    engine.startEngine(binanceStub(200, true).fetch);
    await ready;
    await engine.whenIdle();
    expect(counted).toBeGreaterThan(0);
    expect(logged).toHaveBeenCalledWith('demo engine: progress listener failed', expect.any(Error));
  }, 180_000);

  it('publishes a poll as a new series Map with an advanced tip, leaving the previous snapshot intact', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let tick: () => void = () => undefined;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      tick = fn;
      return 0;
    }) as unknown as typeof setInterval);
    const { engine, ready } = await fresh();
    const stub = binanceStub(200, true);
    let injected = false;
    const pollLimits: number[] = [];
    // One candle after the frozen tip, inside the current decision step so the poll does not reload.
    const withNewCandle = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const res = await stub.fetch(input, init);
      if (
        injected &&
        url.searchParams.get('interval') === '1m' &&
        !url.searchParams.has('startTime')
      ) {
        pollLimits.push(Number(url.searchParams.get('limit')));
        const rows = (await res.json()) as unknown[][];
        const last = rows.at(-1) as unknown[];
        const open = Number(last[0]) + 60_000;
        return new Response(
          JSON.stringify([
            ...rows,
            [open, '1', '1', '1', '1', '1', open + 59_999, '0', 0, '0', '0', '0'],
          ]),
        );
      }
      return res;
    }) as typeof fetch;
    engine.startEngine(withNewCandle);
    await ready;
    await engine.whenIdle();
    const before = engine.getSnapshot();
    const lengthBefore = before.series.get('BTCUSDT|1m')?.length;
    injected = true;
    // The injected candle must read as closed.
    vi.setSystemTime(FROZEN.tipMs + 3 * 60_000);
    tick();
    // The poll's own publish, before any decision-step reload replaces the series again.
    const after = await new Promise<ReturnType<typeof engine.getSnapshot>>((resolve) => {
      const off = engine.subscribe((snap) => {
        if (snap.series === before.series) return;
        off();
        resolve(snap);
      });
    });
    await engine.whenIdle();
    expect(before.series.get('BTCUSDT|1m')?.length).toBe(lengthBefore);
    expect(after.series.get('BTCUSDT|1m')?.length).toBeGreaterThan(lengthBefore!);
    expect(after.tipMs).toBeGreaterThan(before.tipMs);
    // Three minutes past the tip asks for the gap plus slack, not a thousand rows.
    expect(pollLimits.length).toBeGreaterThan(0);
    expect(Math.max(...pollLimits)).toBeLessThanOrEqual(5);
  }, 180_000);

  it('computes market breadth from every USDT pair on the exchange, not from the demo coins', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready, call } = await fresh();
    const stub = binanceStub(200, true);
    const exchangeWide = [
      { symbol: 'AAAUSDT', priceChangePercent: '1.5' },
      { symbol: 'BBBUSDT', priceChangePercent: '-2' },
      { symbol: 'CCCUSDT', priceChangePercent: '0.2' },
      { symbol: 'DDDUSDT', priceChangePercent: '3' },
      // Not a USDT pair, so it is not part of the universe.
      { symbol: 'EEEBTC', priceChangePercent: '9' },
    ];
    const withTickers = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/ticker/24hr')
        ? new Response(JSON.stringify(exchangeWide))
        : stub.fetch(input, init)) as typeof fetch;
    engine.startEngine(withTickers);
    await ready;
    // The tickers land while the longer replay still holds the event loop, so the default one-second poll is a race on a loaded machine.
    await vi.waitFor(() => expect(engine.getSnapshot().breadth).toHaveLength(4), {
      timeout: 60_000,
    });
    const body = (await (await call('/api/market-trend')).json()) as {
      trend: { breadth: unknown };
    };
    expect(body.trend.breadth).toEqual({ upCount: 3, total: 4, percentUp: 75 });
  }, 120_000);

  it('keeps a live market and its trend when only the tickers fail to load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready, call } = await fresh();
    const stub = binanceStub(200, true);
    const noTickers = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/ticker/24hr')
        ? new Response('down', { status: 500 })
        : stub.fetch(input, init)) as typeof fetch;
    engine.startEngine(noTickers);
    await ready;
    await vi.waitFor(
      () =>
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('market breadth did not load'),
          expect.anything(),
        ),
      { timeout: 60_000 },
    );
    expect(engine.getSnapshot().source).toBe('binance');
    // The API's own warming state, never a breadth invented from the demo's few coins.
    expect(await (await call('/api/market-trend')).json()).toEqual({ trend: null });
  }, 120_000);

  it('uses the frozen exchange-wide tickers when Binance is unreachable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready, call } = await fresh();
    engine.startEngine(binanceStub(500).fetch);
    await ready;
    const universe = FROZEN.tickers.filter((t) => t.symbol.endsWith('USDT'));
    const body = (await (await call('/api/market-trend')).json()) as {
      trend: { breadth: { total: number } };
    };
    expect(universe.length).toBeGreaterThan(100);
    expect(body.trend.breadth.total).toBe(universe.length);
  }, 120_000);

  it('falls back to the frozen candles when Binance errors, says so once, and keeps the short window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready, call } = await fresh();
    engine.startEngine(binanceStub(500).fetch);
    await ready;
    await engine.whenIdle();
    expect(engine.getSnapshot().source).toBe('fallback');
    expect(engine.getSnapshot().windowDays).toBe(1);
    expect(
      warn.mock.calls.filter(([m]) => String(m).includes('Binance is unreachable')),
    ).toHaveLength(1);
    expect((await call(`${prof}/dashboard`)).status).toBe(200);
  }, 120_000);

  it('replays the same trades from live and from frozen candles of the same window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const live = await fresh();
    live.engine.startEngine(binanceStub().fetch);
    await live.ready;
    // Read at the first result, before the longer window replaces it.
    const liveTrades = live.engine.getSnapshot().runs.get(TT_PROFILE_ID)?.result.trades;
    const frozen = await fresh();
    frozen.engine.startEngine(binanceStub(503).fetch);
    await frozen.ready;
    expect(frozen.engine.getSnapshot().runs.get(TT_PROFILE_ID)?.result.trades).toEqual(liveTrades);
    expect(liveTrades?.length).toBeGreaterThan(0);
  }, 180_000);

  it('replays one profile per registered strategy on its own symbols', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { engine, ready } = await fresh();
    engine.startEngine(binanceStub(500).fetch);
    await ready;
    await engine.whenIdle();
    const snap = engine.getSnapshot();
    const main = snap.world.profiles.filter((p) => p.accountId === ACCOUNT);
    expect(main.map((p) => p.strategy)).toEqual(allStrategies().map((s) => s.name));
    expect(new Set(main.flatMap((p) => p.symbols)).size).toBe(
      main.flatMap((p) => p.symbols).length,
    );
    for (const p of snap.world.profiles) {
      const output = snap.runs.get(p.id);
      expect(output?.result.trades.length, p.name).toBeGreaterThan(0);
    }
  }, 120_000);
});

describe('exchange and market clock', () => {
  it('gives the exchangeInfo request an abort signal, so a stalled answer cannot freeze the engine', async () => {
    let signal: AbortSignal | null | undefined;
    const stub = binanceStub().fetch;
    await fetchExchange(
      ((input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return stub(input, init);
      }) as typeof fetch,
      ['BTCUSDT'],
    );
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('takes the market tip from BTCUSDT, not from whichever one-minute series loaded first', async () => {
    const stub = binanceStub().fetch;
    const endMs = FROZEN.tipMs;
    // ETHUSDT answers first and ends a minute early, so completion order would pick the wrong tip.
    const staggered = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get('symbol') === 'BTCUSDT') await new Promise((r) => setTimeout(r, 30));
      const res = await stub(input, init);
      if (url.searchParams.get('symbol') !== 'ETHUSDT' || !url.pathname.endsWith('/klines'))
        return res;
      return new Response(JSON.stringify(((await res.json()) as unknown[]).slice(0, -1)));
    }) as typeof fetch;
    const from = endMs - 5 * 60_000;
    const market = await loadLiveMarket(
      staggered,
      ['BTCUSDT', 'ETHUSDT'],
      () =>
        new Map([
          ['ETHUSDT|1m', from],
          ['BTCUSDT|1m', from],
        ]),
      endMs,
    );
    expect(market.tipMs).toBe((market.series.get('BTCUSDT|1m')?.at(-1)?.closeTimeMs ?? 0) + 1);
    expect(market.tipMs).toBeGreaterThan(
      (market.series.get('ETHUSDT|1m')?.at(-1)?.closeTimeMs ?? 0) + 1,
    );
  });
});
