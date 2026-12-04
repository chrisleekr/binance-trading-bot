import type { MarketDataSource, MarketTick } from '@app/strategy-backtest';

// Tick-count ceiling between cooperative event-loop yields. A tight replay loop over a long range otherwise starves the worker's heartbeat, throttled progress writes and BullMQ lock renewal. The time budget below yields far sooner when ticks are slow; this count bounds a fast run.
const YIELD_EVERY_TICKS = 256;
// Elapsed time is the real risk: one slow tick can take tens of milliseconds, so yielding on time keeps the gap well under the 60s heartbeat refresh whatever each tick costs.
const YIELD_INTERVAL_MS = 50;
// A throttled replay shrinks each work quantum, and so each proportional sleep, which bounds the latency a co-resident api or live process sees under ROLE=all.
const THROTTLED_YIELD_INTERVAL_MS = 20;

/**
 * Sleep to hold the replay to a `cpuShare` fraction of one core.
 *
 * @param workMs - Time spent working since the last yield.
 * @param cpuShare - Fraction of one core the replay may use; 1 or above means no sleep.
 * @returns Milliseconds to sleep so work / (work + sleep) equals `cpuShare`.
 */
export const throttleSleepMs = (workMs: number, cpuShare: number): number =>
  cpuShare >= 1 ? 0 : workMs * (1 / cpuShare - 1);

export interface CooperativeYieldOptions {
  /** Fraction of one core the replay may use, in (0, 1]. Default 1 = full speed. */
  readonly cpuShare?: number;
  /** Override the wall-clock yield budget; defaults by throttle state. */
  readonly intervalMs?: number;
  /** Tick-count fallback ceiling between yields. */
  readonly everyN?: number;
}

/**
 * Build the per-tick pacer behind {@link cooperativeDataSource}: it returns immediately until the wall-clock budget or the tick ceiling is reached, then cedes the event loop (sleeping first when throttled), so a long replay cannot starve the worker's other jobs.
 *
 * @param options - The CPU share and yield cadence; each falls back to its default.
 * @returns A function to await once per tick, which resolves at once or after a yield.
 */
function cooperativeYielder(options: CooperativeYieldOptions): () => Promise<void> {
  const cpuShare = options.cpuShare ?? 1;
  const everyN = options.everyN ?? YIELD_EVERY_TICKS;
  const intervalMs =
    options.intervalMs ?? (cpuShare < 1 ? THROTTLED_YIELD_INTERVAL_MS : YIELD_INTERVAL_MS);
  let sinceYield = 0;
  let lastYieldMs = Date.now();
  return async () => {
    const now = Date.now();
    if (++sinceYield < everyN && now - lastYieldMs < intervalMs) return;
    const sleepMs = throttleSleepMs(now - lastYieldMs, cpuShare);
    await (sleepMs > 0
      ? new Promise<void>((resolve) => setTimeout(resolve, sleepMs))
      : new Promise<void>((resolve) => setImmediate(resolve)));
    sinceYield = 0;
    // Re-read after the sleep so the next quantum measures work, not rest.
    lastYieldMs = Date.now();
  };
}

/**
 * Wrap a stream so the replay cedes the event loop on a wall-clock budget, or every `everyN` ticks as a fallback. Pure scheduling: a yield never drops or reorders a tick, so the report is unchanged. `Date.now()` is read at this worker seam, not inside the pure engine.
 *
 * @param inner - The stream to pace.
 * @param options - The CPU share and the yield cadence.
 * @returns The same stream, ceding the event loop between ticks.
 */
export function cooperativeDataSource(
  inner: MarketDataSource,
  options: CooperativeYieldOptions = {},
): MarketDataSource {
  return {
    stream(req) {
      const upstream = inner.stream(req);
      const pace = cooperativeYielder(options);
      async function* gen(): AsyncGenerator<MarketTick> {
        for await (const tick of upstream) {
          await pace();
          yield tick;
        }
      }
      return gen();
    },
  };
}
