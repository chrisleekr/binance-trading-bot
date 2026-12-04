import type { BacktestProgressUpdate, BacktestResult } from '@app/contracts';
import {
  canonicalSymbols,
  replayPrepared,
  type BacktestFinalState,
  type MarketDataSource,
} from '@app/strategy-backtest';
import type { AnyStrategy, Candle } from '@app/strategy-core';

import type { Market } from './market';
import { candleIntervalOf, replayParams, createSha256 } from './plan';

/** Work budget between yields: about one frame, so input and painting stay responsive during the replay. */
const YIELD_EVERY_MS = 16;

/**
 * Cedes the thread through a message, not a timer: timers are clamped to a second in a background tab, which would stall the replay.
 *
 * @returns Resolves on a later task, after the browser has had a chance to paint and handle input.
 */
export const yieldToBrowser = (): Promise<void> =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

/**
 * Wraps the tick stream so the replay yields about every frame of work. Pure scheduling: a yield never drops or reorders a tick.
 *
 * @param source - The stream to pace.
 * @param cede - How to give the thread back; a parameter so a test can count yields instead of racing the event loop.
 * @returns The same stream, ceding the thread between ticks.
 */
export const paceDataSource = (
  source: MarketDataSource,
  cede: () => Promise<void> = yieldToBrowser,
): MarketDataSource => ({
  stream(request) {
    const upstream = source.stream(request);
    return (async function* () {
      let last = performance.now();
      for await (const tick of upstream) {
        if (performance.now() - last >= YIELD_EVERY_MS) {
          await cede();
          last = performance.now();
        }
        yield tick;
      }
    })();
  },
});

export interface ReplayOutput {
  readonly result: BacktestResult;
  /** Fingerprint of the config that ran, shown on the pre-computed backtest run. */
  readonly configFingerprint: string;
  readonly final: BacktestFinalState;
  readonly fromMs: number;
  readonly toMs: number;
  /** Wall time of the replay, shown as the profile's tick latency. */
  readonly replayMs: number;
}

/** What one profile's replay needs besides the loaded market. */
export interface ReplayRequest {
  readonly strategy: AnyStrategy;
  /** Config already parsed by the strategy's schema. */
  readonly config: unknown;
  /** The enabled part of the profile's symbols. */
  readonly symbols: readonly string[];
  /** Days of history to cover. */
  readonly windowDays: number;
  /** The profile's share of its account's wallet, as a decimal string. */
  readonly initialQuoteBalance: string;
  /** Sees the replay's progress; absent means none is reported. */
  readonly onProgress?: (update: BacktestProgressUpdate) => void;
}

/**
 * Replays a strategy over the market's window with the same function the worker runs for a backtest.
 *
 * @param request - The profile's strategy, config, symbols, window and starting balance.
 * @param market - Loaded candles and exchange filters.
 * @returns The wire result, where the run ended, and how long it took.
 */
export async function runReplay(request: ReplayRequest, market: Market): Promise<ReplayOutput> {
  const { strategy, config, windowDays, initialQuoteBalance } = request;
  const startedAt = performance.now();
  const basket = canonicalSymbols(request.symbols);
  const params = replayParams(
    basket,
    market.tipMs,
    candleIntervalOf(config),
    windowDays,
    initialQuoteBalance,
  );
  const candlesByKey = new Map<string, Candle[]>(
    [...market.series].filter(([key]) => basket.includes(key.split('|')[0] ?? '')),
  );
  const reported: { final?: BacktestFinalState } = {};
  const { result, configFingerprint } = await replayPrepared({
    strategy,
    config,
    params,
    symbolInfos: basket.map((symbol) => {
      const info = market.infos.find((i) => i.symbol === symbol);
      if (!info) throw new Error(`no exchange filters for ${symbol}`);
      return info;
    }),
    candlesByKey,
    buildId: 'demo',
    createHash: createSha256,
    yieldToLoop: yieldToBrowser,
    paceDataSource,
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
    onFinalState: (state) => {
      reported.final = state;
    },
  });
  if (!reported.final) throw new Error('replay finished without reporting its final state');
  return {
    result,
    configFingerprint,
    final: reported.final,
    fromMs: params.fromMs,
    toMs: params.toMs,
    replayMs: Math.round(performance.now() - startedAt),
  };
}
