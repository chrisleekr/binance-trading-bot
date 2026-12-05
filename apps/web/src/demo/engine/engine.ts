import { candleIntervalMs, type BacktestProgressUpdate } from '@app/contracts';
import type { BreadthTicker } from '@app/indicators/market-trend';
import type { AnyStrategy, Candle, SymbolInfo } from '@app/strategy-core';

import { loadNewest, type Fetch } from './candles';
import {
  FallbackFile,
  fetchBreadthTickers,
  loadLiveMarket,
  marketFromFallback,
  type Market,
} from './market';
import { MARKET_SYMBOLS, seriesNeeds } from './needs';
import { candleIntervalOf, DAY_MS, EXTENDED_WINDOW_DAYS, WINDOW_DAYS } from './plan';
import { runReplay, type ReplayOutput } from './replay';
import { profileShare, type DemoAccount, type DemoProfile, type World } from './seed';
import { strategyOf } from './strategy';
import { WORLD } from './world';

const POLL_MS = 60_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
/** How often the all-symbols tickers reload. The worker's cron takes them every minute; the browser asks less often because the answer is about 270 KB compressed. */
const BREADTH_MS = 5 * 60_000;
/** How long a read waits for the first replays before the app is shown the empty view instead. */
const READY_CAP_MS = 20_000;

/** One consistent view of the demo's world. Every trading read is projected from `runs`, every market read from `series`. */
export interface EngineSnapshot {
  /** `loading` until every profile's first replay has landed; reads wait for `ready` (see `whenReady`). */
  readonly status: 'loading' | 'ready';
  readonly source: Market['source'] | 'none';
  /** Exclusive end of the loaded market, so a banner can say how old a frozen snapshot is. */
  readonly tipMs: number;
  readonly infos: readonly SymbolInfo[];
  /** Every USDT pair's 24h change, or empty until the first load lands (then the market trend reports its warming state). */
  readonly breadth: readonly BreadthTicker[];
  readonly series: ReadonlyMap<string, readonly Candle[]>;
  /** Days of history the loaded candles and the latest replays cover. */
  readonly windowDays: number;
  readonly world: World;
  /** Each profile's latest replay, by profile id; a profile whose replay has not landed has no entry. */
  readonly runs: ReadonlyMap<string, ReplayOutput>;
  /** The replays frozen as the pre-computed backtest runs once the extended window has landed, or null while it has not. Frozen so a 60 s refresh never changes a finished run, except a recovery from the snapshot, which replaces them with the 7-day replays (the old run shows as done until they land, with no progress shown). */
  readonly backtests: ReadonlyMap<string, ReplayOutput> | null;
  /** When this snapshot was published, for "last tick" stamps. */
  readonly publishedAtMs: number;
}

export type Reason = 'market' | 'replay' | 'backtest';
type Listener = (snapshot: EngineSnapshot, reason: Reason) => void;

let snapshot: EngineSnapshot = {
  status: 'loading',
  source: 'none',
  tipMs: 0,
  infos: [],
  breadth: [],
  series: new Map(),
  windowDays: WINDOW_DAYS,
  world: WORLD,
  runs: new Map(),
  backtests: null,
  publishedAtMs: Date.now(),
};
let market: Market | null = null;
let loadedTipMs = 0;
let breadthAtMs = 0;
let windowDays = WINDOW_DAYS;
let realFetch: Fetch | null = null;
let warnedFallback = false;
let capExpired = false;
let busy: Promise<void> | null = null;
let focusProfileId: string | null = null;
const listeners = new Set<Listener>();
type ProgressListener = (profileId: string, update: BacktestProgressUpdate) => void;
const progressListeners = new Set<ProgressListener>();
/** The latest replay progress per profile while its backtest run is still running. */
const backtestProgress = new Map<string, BacktestProgressUpdate>();

/**
 * @param profileId - A profile id.
 * @returns How far the profile's pre-computed backtest replay has got, or undefined before it starts and after it finishes.
 */
export const getBacktestProgress = (profileId: string): BacktestProgressUpdate | undefined =>
  backtestProgress.get(profileId);

/**
 * Registers a listener for backtest replay progress.
 *
 * @param listener - Called with the profile and the update each time the replay reports a new percentage.
 * @returns A function that removes the listener.
 */
export const onBacktestProgress = (listener: ProgressListener): (() => void) => {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
};

/**
 * @returns The latest published snapshot; the object is replaced, never mutated, so identity tells a reader whether it changed.
 */
export const getSnapshot = (): EngineSnapshot => snapshot;

/**
 * Registers a listener for each publish.
 *
 * @param listener - Called with the new snapshot and whether market data, replays or the pre-computed backtests changed.
 * @returns A function that removes the listener.
 */
export const subscribe = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const publish = (next: Partial<EngineSnapshot>, reason: Reason): void => {
  snapshot = { ...snapshot, ...next, publishedAtMs: Date.now() };
  for (const listener of listeners) {
    // One failing listener must not starve the ones after it of the snapshot.
    try {
      listener(snapshot, reason);
    } catch (error) {
      console.error('demo engine: listener failed', error);
    }
  }
};

/**
 * @param profile - A profile in the world.
 * @param world - The world it belongs to, which decides how many profiles share its account.
 * @returns Its share of its account's wallet, as the replay's starting quote balance.
 */
export const initialBalanceOf = (profile: DemoProfile, world: World): string => {
  const account = world.accounts.find((a) => a.id === profile.accountId) as DemoAccount;
  return profileShare(account, world.profiles.filter((p) => p.accountId === account.id).length);
};

async function loadMarket(allowFallback: boolean): Promise<Market> {
  if (!realFetch) throw new Error('engine not started');
  const fetcher = realFetch;
  const { profiles } = WORLD;
  const symbols = [...new Set([...profiles.flatMap((p) => p.symbols), ...MARKET_SYMBOLS])];
  try {
    return await loadLiveMarket(fetcher, symbols, (endMs) =>
      seriesNeeds(profiles, endMs, windowDays),
    );
  } catch (error) {
    if (!allowFallback) throw error;
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(
        'demo engine: Binance is unreachable, so prices are frozen at the bundled snapshot',
        error,
      );
    }
    const { default: raw } = await import('./fallback-candles.json');
    // The bundled file holds the first window only; a longer one would replay on missing candles.
    windowDays = WINDOW_DAYS;
    return marketFromFallback(FallbackFile.parse(raw));
  }
}

/** Replays every profile, the one the visitor is looking at first, and publishes each as it lands so no profile waits on another. The snapshot turns `ready` only after the last one, so reads never see a half-replayed world. */
async function replayAll(): Promise<void> {
  if (!market) return;
  const current = market;
  const ordered = [...WORLD.profiles].sort(
    (a, b) => Number(b.id === focusProfileId) - Number(a.id === focusProfileId),
  );
  // Only the extended replay becomes the backtest run, so only it reports progress.
  const reporting = snapshot.backtests === null && windowDays === EXTENDED_WINDOW_DAYS;
  for (const profile of ordered) {
    // Seeded from the registry, so the strategy is always there.
    const strategy = strategyOf(profile.strategy) as AnyStrategy;
    try {
      const output = await runReplay(
        {
          strategy,
          config: profile.config,
          symbols: profile.symbols,
          windowDays,
          initialQuoteBalance: initialBalanceOf(profile, WORLD),
          ...(reporting
            ? {
                onProgress: (update: BacktestProgressUpdate) => {
                  backtestProgress.set(profile.id, update);
                  for (const listener of progressListeners) {
                    // One failing listener must not starve the ones after it of the update.
                    try {
                      listener(profile.id, update);
                    } catch (error) {
                      console.error('demo engine: progress listener failed', error);
                    }
                  }
                },
              }
            : {}),
        },
        current,
      );
      publish({ runs: new Map(snapshot.runs).set(profile.id, output) }, 'replay');
      performance.mark('demo-first-result');
    } catch (error) {
      console.error(
        `demo engine: replay failed for ${profile.name}, keeping its previous result`,
        error,
      );
    }
  }
  if (snapshot.status !== 'ready') publish({ status: 'ready' }, 'replay');
}

// Serialises loads and replays so two never race on `market`; a failed one must not block the next.
const exclusive = (work: () => Promise<void>): Promise<void> => {
  const run = (busy ?? Promise.resolve()).then(work);
  busy = run.catch(() => undefined);
  return run;
};

/**
 * Waits until every queued load and replay has finished, including work queued while waiting.
 *
 * @returns Resolves when the engine has nothing left to do; a failed job does not reject it.
 */
export async function whenIdle(): Promise<void> {
  let seen: Promise<void> | null;
  do {
    seen = busy;
    await seen;
  } while (seen !== busy);
}

const background = (work: Promise<void>): void => {
  work.catch((error: unknown) => console.error('demo engine: background update failed', error));
};

/**
 * Whether Binance returned the whole window that was asked for. A truncated answer would replay on a gap, so it is not trusted: BTCUSDT is the check because it has always traded.
 *
 * @param loaded - The freshly loaded market.
 * @returns True when the one-minute series reaches back to within an hour of the window start.
 */
const coversWindow = (loaded: Market): boolean => {
  const first = loaded.series.get('BTCUSDT|1m')?.[0];
  return first !== undefined && first.openTimeMs <= loaded.tipMs - windowDays * DAY_MS + HOUR_MS;
};

/** Loads market data, shows it, then replays. Candles publish first so market reads work while the replays run. */
async function reload(allowFallback = true): Promise<void> {
  const next = await loadMarket(allowFallback);
  if (windowDays > WINDOW_DAYS && next.source === 'binance' && !coversWindow(next)) {
    console.info(
      'demo engine: Binance returned less history than asked for, keeping the short window',
    );
    windowDays = WINDOW_DAYS;
    return reload(allowFallback);
  }
  const leavingSnapshot = snapshot.source === 'fallback' && next.source === 'binance';
  market = next;
  loadedTipMs = market.tipMs;
  performance.mark('demo-market-loaded');
  publish(
    {
      source: market.source,
      tipMs: market.tipMs,
      infos: market.infos,
      // A live market's tickers load apart; keep what is there rather than blanking it on every reload, except the snapshot's dated counts, which must not sit under live prices.
      ...(market.source === 'fallback'
        ? { breadth: market.breadth }
        : leavingSnapshot
          ? { breadth: [] }
          : {}),
      series: market.series,
      windowDays,
    },
    'market',
  );
  await replayAll();
}

/** Loads the all-symbols tickers behind the first replay, so the heaviest request never delays the first result. A failure keeps the previous tickers and is retried on the next poll. */
async function refreshBreadth(): Promise<void> {
  if (!realFetch || market?.source !== 'binance') return;
  breadthAtMs = Date.now();
  try {
    publish({ breadth: await fetchBreadthTickers(realFetch) }, 'market');
  } catch (error) {
    breadthAtMs = 0;
    console.warn('demo engine: market breadth did not load, will retry next minute', error);
  }
}

/** Starts the longer window once the first one has landed; the visitor sees the short one at once and the longer one replace it. Whatever has landed when this ends (the extended window, or the short one when Binance gave no more) becomes the pre-computed backtest runs. */
async function extendWindow(): Promise<void> {
  try {
    if (market?.source === 'binance' && windowDays < EXTENDED_WINDOW_DAYS) {
      windowDays = EXTENDED_WINDOW_DAYS;
      try {
        await reload(false);
        performance.mark('demo-extended-result');
      } catch (error) {
        // The live one-day market is still good, so a failed longer load must not cost the visitor live prices.
        // The short window is restored because every poll reloads at the current window, and a stuck 7-day request would fail each minute.
        windowDays = WINDOW_DAYS;
        console.warn(
          'demo engine: the 7-day history did not load, keeping the live 1-day market',
          error,
        );
      }
    }
  } finally {
    backtestProgress.clear();
    publish({ backtests: new Map(snapshot.runs) }, 'backtest');
  }
}

/** Every minute: refresh prices, and reload and replay once a new decision candle has closed. */
async function poll(): Promise<void> {
  if (!market || !realFetch) return;
  const fetcher = realFetch;
  if (market.source === 'fallback') {
    // Offline since start: try to get live data again. A failure is expected and already announced once, so it stays quiet.
    // Extending too makes a recovery look like a fresh live start, otherwise backtests stay on the snapshot.
    await exclusive(async () => {
      // A recovery queued while an earlier one was still loading must not reload again once the market is live.
      if (market?.source !== 'fallback') return;
      await reload(false);
      // Breadth stays on the frozen snapshot until it is refreshed, as startEngine does after its first load.
      background(refreshBreadth());
      await extendWindow();
    }).catch(() => undefined);
    return;
  }
  if (Date.now() - breadthAtMs >= BREADTH_MS) background(refreshBreadth());
  try {
    const keys = [...market.series.keys()].filter((key) => key.endsWith('|1m'));
    // Sized to the minutes since the tip, plus slack, so each minute fetches a few rows instead of a thousand to keep one.
    const limit = Math.min(1000, Math.ceil((Date.now() - market.tipMs) / MINUTE_MS) + 2);
    const newest = await Promise.all(
      keys.map((key) => loadNewest(fetcher, key.split('|')[0] ?? '', '1m', limit)),
    );
    await exclusive(async () => {
      const current = market;
      if (!current) return;
      // Appends to a copy because the published snapshot shares the previous Map.
      const series = new Map(current.series);
      keys.forEach((key, i) => {
        const known = series.get(key) ?? [];
        const lastOpen = known.at(-1)?.openTimeMs ?? 0;
        series.set(key, [...known, ...(newest[i] ?? []).filter((c) => c.openTimeMs > lastOpen)]);
      });
      const tipMs = (series.get('BTCUSDT|1m')?.at(-1)?.closeTimeMs ?? current.tipMs) + 1;
      const stepMs = Math.min(
        ...WORLD.profiles.map((p) => candleIntervalMs(candleIntervalOf(p.config)) ?? HOUR_MS),
        HOUR_MS,
      );
      market = { ...current, series, tipMs };
      publish({ series, tipMs }, 'market');
      // The decision candles are not in the minute feed, so a new one means loading every series again.
      // No fallback here: the market is already live, and a failed reload keeps it instead of swapping in the frozen file.
      if (Math.floor(tipMs / stepMs) > Math.floor(loadedTipMs / stepMs)) await reload(false);
    });
  } catch (error) {
    console.warn('demo engine: price refresh failed, will retry next minute', error);
  }
}

/**
 * Resolves once the first replays have landed, so every read answers from the same complete world instead of each query caching whatever existed when it asked. Resolves at once when the engine is not running, and after a cap so a stuck load shows the app's empty view instead of loading forever.
 *
 * @param capMs - Longest wait before giving up and letting the read through.
 * @returns Resolves when the snapshot is `ready` or the cap passes.
 */
export function whenReady(capMs = READY_CAP_MS): Promise<void> {
  if (!realFetch || snapshot.status === 'ready' || capExpired) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(() => {
      // A load that missed the cap once is stuck, so later reads must not each wait a full cap again.
      capExpired = true;
      done();
    }, capMs);
    const unsubscribe = subscribe((next) => {
      if (next.status === 'ready') done();
    });
  });
}

/**
 * Starts loading real candles and replaying every profile; reads wait in `whenReady` until the first replays land.
 *
 * @param fetchBeforePatch - The fetch captured before the demo patched the global, the only one that can reach Binance.
 */
export function startEngine(fetchBeforePatch: Fetch): void {
  realFetch = fetchBeforePatch;
  // The profile in the address bar replays first, so the page the visitor opened fills before the others.
  if (typeof location !== 'undefined') {
    focusProfileId = /\/profiles\/([0-9a-f-]{36})/.exec(location.hash)?.[1] ?? null;
  }
  background(
    exclusive(reload).then(() => {
      background(refreshBreadth());
      return exclusive(extendWindow);
    }),
  );
  setInterval(() => background(poll()), POLL_MS);
}
