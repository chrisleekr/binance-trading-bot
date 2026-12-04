import { BacktestParamsSchema, type BacktestParams } from '@app/contracts';
import type { Hasher } from '@app/strategy-backtest';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const QUOTE_ASSET = 'USDT';
export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;

/** Days of history the first replay covers, so the first paint is fast. Measured in a real browser; see docs/contributing/demo.md. */
export const WINDOW_DAYS = 1;
/** Days of history the background replay covers once it lands, so closed trades and the archive have content. Measured in a real browser; see docs/contributing/demo.md. */
export const EXTENDED_WINDOW_DAYS = 7;

// Same figures as the study script's `base` cost scenario (scripts/backtest-study.ts: COSTS.base and VOLUME_CAP_PCT), so the demo's fills are priced like the operator's own studies.
const COMMISSION_BPS = 10;
const SLIPPAGE_BPS = 2;
const SPREAD_BPS = 2;
const VOLUME_CAP_PCT = 1;

/**
 * The decision interval a profile's replay runs on. Only configs of replayable strategies reach here (see `replayBlocker`), so the field is present.
 *
 * @param config - A strategy config already parsed by its schema.
 * @returns The config's `candleInterval`, e.g. `1h`.
 */
export const candleIntervalOf = (config: unknown): string =>
  (config as { candleInterval: string }).candleInterval;

/**
 * The replay's run parameters for a window ending at `toMs`.
 *
 * @param symbols - The basket to replay, already filtered to the symbols the operator left enabled.
 * @param toMs - Exclusive end of the window; must sit on a one-minute boundary.
 * @param strategyInterval - The strategy's own candle interval, read from its config.
 * @param windowDays - How many days of history the replay covers.
 * @param initialQuoteBalance - The profile's share of its account's quote balance, as a decimal string.
 * @returns Parameters in the shape the worker's backtests use.
 */
export const replayParams = (
  symbols: readonly string[],
  toMs: number,
  strategyInterval: string,
  windowDays: number,
  initialQuoteBalance: string,
): BacktestParams =>
  BacktestParamsSchema.parse({
    symbols: [...symbols],
    fromMs: toMs - windowDays * DAY_MS,
    toMs,
    strategyInterval,
    decisionInterval: strategyInterval,
    detailInterval: '1m',
    initialQuoteBalance,
    fees: { makerBps: COMMISSION_BPS, takerBps: COMMISSION_BPS },
    slippageBps: SLIPPAGE_BPS,
    spreadBps: SPREAD_BPS,
    volumeCapPct: VOLUME_CAP_PCT,
    discoveryMode: false,
  });

/**
 * Starts an incremental SHA-256, the digest the replay's fingerprints require.
 *
 * @returns A hasher whose `digest` is the lowercase hex SHA-256 of the UTF-8 text fed to `update`.
 */
export const createSha256 = (): Hasher => {
  const h = sha256.create();
  const encoder = new TextEncoder();
  return {
    update: (text) => void h.update(encoder.encode(text)),
    digest: () => bytesToHex(h.digest()),
  };
};

/**
 * A stable UUID for a text key, so an id derived from content survives a recompute, which an index-based id would not.
 *
 * @param key - What the id names; the same key always gives the same id.
 * @returns A version-4-shaped UUID built from the key's digest.
 */
export const uuidFrom = (key: string): string => {
  const h = bytesToHex(sha256(new TextEncoder().encode(key)));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
