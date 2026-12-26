import { Decimal } from '@app/money';
import { atr } from '@app/indicators';
import type { Candle, Decision } from '@app/strategy-core';

import { coerceDec, coerceInt } from './config-coerce.js';

/** The 2025-26 research chose a period of 14. A 2026-12 re-test over 7 to 48 on three pre-chosen coin lists found 18 to 24 made more over 365 days and 18 months, so the period is configurable inside the tested range. The cap also keeps the Wilder seed's weight in the fixed 100-candle span small: about 7% at 28, about 2% at 21, under 0.2% at 14. */
export const DEEP_DIP_ATR_PERIOD_DEFAULT = 14;
export const DEEP_DIP_ATR_PERIOD_MIN = 7;
export const DEEP_DIP_ATR_PERIOD_MAX = 28;

/** Candles fed to ATR, ending at the measured candle: a fixed span makes the signal candle's ATR the same number at entry and on every later tick, and at the default period of 14, 100 leaves the Wilder seed weight near (13/14)^86, under 0.2%. */
export const DEEP_DIP_ATR_SPAN = 100;

/**
 * The deepDip block's leaves with the defaults the research selected. Live config is unparsed, so every leaf is coerced.
 *
 * @param raw - The unparsed `deepDip` config block; absent or malformed leaves fall back to the researched defaults.
 * @returns How many ATRs under the last close the dip level sits, how many ATRs over the entry the target sits, how many candles a position may be held, and the ATR period in candles (an out-of-range value falls back to the default, it is not clamped).
 */
export const deepDipSettings = (
  raw: unknown,
): {
  dropAtrMultiple: Decimal;
  targetAtrMultiple: Decimal;
  maxHoldBars: number;
  atrPeriod: number;
} => {
  const c = (raw ?? {}) as {
    dropAtrMultiple?: unknown;
    targetAtrMultiple?: unknown;
    maxHoldBars?: unknown;
    atrPeriod?: unknown;
  };
  const period = coerceInt(c.atrPeriod, {
    min: DEEP_DIP_ATR_PERIOD_MIN,
    fallback: DEEP_DIP_ATR_PERIOD_DEFAULT,
  });
  return {
    dropAtrMultiple: coerceDec(c.dropAtrMultiple, { fallback: '4.5' }),
    targetAtrMultiple: coerceDec(c.targetAtrMultiple, { fallback: '4' }),
    maxHoldBars: coerceInt(c.maxHoldBars, { min: 1, fallback: 48 }),
    atrPeriod: period > DEEP_DIP_ATR_PERIOD_MAX ? DEEP_DIP_ATR_PERIOD_DEFAULT : period,
  };
};

/**
 * Candles a held position needs to recompute its signal candle's ATR at the time stop: the hold limit, a full ATR span behind the signal candle, and the signal candle itself.
 *
 * @param raw - The unparsed `deepDip` config block.
 * @returns The window length the trigger needs.
 */
export const deepDipNeed = (raw: unknown): number =>
  deepDipSettings(raw).maxHoldBars + DEEP_DIP_ATR_SPAN + 1;

/** What the trigger measured on the last closed candle. */
export interface DeepDipReading {
  /** The last close less `dropAtrMultiple` ATRs: the live price must reach it to buy. */
  readonly level: Decimal;
  /** ATR over `atrPeriod` candles, taken on the span ending at the last closed candle. */
  readonly atr: Decimal;
  /** Close of the last closed candle. */
  readonly close: Decimal;
}

/**
 * Deep dip: the live price falls `dropAtrMultiple` ATRs (ATR, the average candle range) under the last closed candle's close. Read as a panic overshoot that tends to bounce back within a couple of days. The level is recomputed from the newest closed candle, so it expires when the next candle closes. The buy compares the live price, not a close, so it fires intra-candle.
 *
 * @param candles - Closed candles on the strategy interval, oldest first, ending with the candle the level is measured from.
 * @param raw - The unparsed `deepDip` config block.
 * @returns The dip level with the ATR and close it came from, or null while the window is too short to measure ATR.
 */
export const deepDipReading = (candles: readonly Candle[], raw: unknown): DeepDipReading | null => {
  const { dropAtrMultiple, atrPeriod } = deepDipSettings(raw);
  if (candles.length < atrPeriod + 1) return null;
  const close = new Decimal(candles[candles.length - 1]!.close);
  const range = atr(candles.slice(-DEEP_DIP_ATR_SPAN), atrPeriod);
  return {
    level: close.minus(dropAtrMultiple.times(range)),
    atr: range,
    close,
  };
};

/**
 * Recomputes the take-profit target of a held position: the entry price plus `targetAtrMultiple` ATRs measured on its signal candle. Derived from the entry stamp instead of persisted, so no state field is added.
 *
 * @param candles - Closed candles on the strategy interval, oldest first.
 * @param lastEntryCandleMs - Close time of the signal candle, as the entry tick stamps it.
 * @param entryPrice - The position's entry price.
 * @param raw - The unparsed `deepDip` config block.
 * @returns The target price, or null when the signal candle has left the window or fewer than `atrPeriod + 1` candles end at it.
 */
export const deepDipTarget = (
  candles: readonly Candle[],
  lastEntryCandleMs: number,
  entryPrice: Decimal,
  raw: unknown,
): Decimal | null => {
  const signalIndex = candles.findIndex((c) => c.closeTimeMs === lastEntryCandleMs);
  const { targetAtrMultiple, atrPeriod } = deepDipSettings(raw);
  if (signalIndex < atrPeriod) return null;
  const range = atr(candles.slice(0, signalIndex + 1).slice(-DEEP_DIP_ATR_SPAN), atrPeriod);
  return entryPrice.plus(targetAtrMultiple.times(range));
};

/** Profile KV key prefix a symbol publishes under once its live price has fallen `siblingDropAtrMultiple` ATRs under its last close, followed by the symbol. Namespaced so another feature's keys on the same profile never collide. */
export const DEEP_DIP_FALLING_KV_PREFIX = 'momentum:deep-dip-falling:';

/**
 * The breadth gate's two leaves of the deepDip block. Live config is unparsed, so both are coerced.
 *
 * @param raw - The unparsed `deepDip` config block; absent or malformed leaves fall back to off and 1 ATR.
 * @returns How many other symbols of the profile must be falling in the same candle before a dip is bought (0 turns the gate off), and how many ATRs under its own last close a symbol's live price must reach to count as falling.
 */
export const deepDipBreadthSettings = (
  raw: unknown,
): { minFallingSiblings: number; siblingDropAtrMultiple: Decimal } => {
  const c = (raw ?? {}) as { minFallingSiblings?: unknown; siblingDropAtrMultiple?: unknown };
  return {
    minFallingSiblings: coerceInt(c.minFallingSiblings, { min: 0, fallback: 0 }),
    siblingDropAtrMultiple: coerceDec(c.siblingDropAtrMultiple, { fallback: '1' }),
  };
};

/** What a symbol stores while it counts as falling: the candle it fell in and the two settings that defined the fall. Both ends of the candle, because candles of different intervals can close at the same moment. */
interface FallingMark {
  readonly candleOpenMs: number;
  readonly candleCloseMs: number;
  readonly multiple: string;
  readonly atrPeriod: number;
}

/**
 * The mark a fall in the current candle is stored as, and compared against.
 *
 * @param last - The last closed candle of the symbol this tick is for.
 * @param raw - The unparsed `deepDip` config block.
 * @returns The mark under the current settings.
 */
const fallingMark = (last: Candle, raw: unknown): FallingMark => ({
  candleOpenMs: last.openTimeMs,
  candleCloseMs: last.closeTimeMs,
  multiple: deepDipBreadthSettings(raw).siblingDropAtrMultiple.toFixed(),
  atrPeriod: deepDipSettings(raw).atrPeriod,
});

/**
 * Whether a stored KV value is the wanted mark. A mark from an earlier candle has lapsed with that candle's level, and one made under another candle interval, multiple or ATR period measured a different fall, so neither counts.
 *
 * @param value - A raw value from the profile KV snapshot (plain JSON).
 * @param want - The mark for the current candle under the current settings.
 * @returns True only when every field matches.
 */
const isFallingNow = (value: unknown, want: FallingMark): boolean => {
  const v = value as Partial<FallingMark> | null;
  return (
    v?.candleOpenMs === want.candleOpenMs &&
    v.candleCloseMs === want.candleCloseMs &&
    v.multiple === want.multiple &&
    v.atrPeriod === want.atrPeriod
  );
};

/**
 * The KV write that marks this symbol as falling in the current candle: made on the first tick whose live price is `siblingDropAtrMultiple` ATRs or more under the last close, and not again until the next candle closes, so a symbol writes at most once per candle. The mark is latched for the candle on purpose: the research counted a coin as falling once its low so far in the hour had reached the level, whether or not it had bounced since. A symbol publishes whether it is flat or held, since a held coin sliding is the same evidence of a market-wide fall.
 *
 * @param candles - Closed candles on the strategy interval, oldest first.
 * @param raw - The unparsed `deepDip` config block.
 * @param symbol - The symbol this tick is for; its own KV key.
 * @param currentPrice - The live price.
 * @param profileKv - The profile's merged KV snapshot, absent when the worker did not load it.
 * @returns A `set-kv` decision, or null when the gate is off, the mark for this candle is already stored, the window is too short to measure ATR, or the price has not fallen that far.
 */
export const deepDipFallingPublish = (
  candles: readonly Candle[],
  raw: unknown,
  symbol: string,
  currentPrice: string,
  profileKv: Readonly<Record<string, unknown>> | undefined,
): Decision | null => {
  const s = deepDipBreadthSettings(raw);
  const last = candles.at(-1);
  if (s.minFallingSiblings === 0 || last === undefined) return null;
  const key = `${DEEP_DIP_FALLING_KV_PREFIX}${symbol}`;
  const mark = fallingMark(last, raw);
  // Checked before the ATR pass so the per-second ticks after the mark cost no Decimal work.
  if (isFallingNow(profileKv?.[key], mark)) return null;
  const reading = deepDipReading(candles, raw);
  if (reading === null) return null;
  const level = reading.close.minus(s.siblingDropAtrMultiple.times(reading.atr));
  if (new Decimal(currentPrice).gt(level)) return null;
  return { type: 'set-kv', key, value: mark };
};

/** The breadth gate's answer for one entry, with the numbers the tick trace logs. */
export interface DeepDipBreadthReading {
  readonly pass: boolean;
  /** Other symbols of the profile marked as falling in this candle. */
  readonly falling: number;
  /** The configured `minFallingSiblings`; 0 when the gate is off. */
  readonly required: number;
}

/**
 * Breadth gate on the deep dip: buy only while at least `minFallingSiblings` other symbols of the profile have also fallen in this candle, so the bot buys market-wide flushes and skips a coin that is crashing alone. In the 2025-26 1h research on three pre-chosen lists (33 coins, 890 trades over 18 months, timed on 1m candles), dips with fewer than two siblings down 1 ATR lost about 2% a trade against a gain of about 1% for the rest; no random drop of as many trades did as badly in 5000 tries. Fail-closed: with no KV snapshot, or siblings that have not ticked in this candle, the count is 0 and the dip is refused. A refused dip can still be bought on a later tick of the same candle, once enough siblings are marked and the price is still at or under the level.
 *
 * @param candles - Closed candles on the strategy interval, oldest first.
 * @param raw - The unparsed `deepDip` config block.
 * @param symbol - The symbol this tick is for, excluded from its own count.
 * @param profileKv - The profile's merged KV snapshot; absent reads as no siblings.
 * @returns Whether the entry may proceed, with the sibling count and the count required. With the gate off the count required is 0, which any count meets.
 */
export const deepDipBreadthGate = (
  candles: readonly Candle[],
  raw: unknown,
  symbol: string,
  profileKv: Readonly<Record<string, unknown>> | undefined,
): DeepDipBreadthReading => {
  const s = deepDipBreadthSettings(raw);
  const last = candles.at(-1);
  let falling = 0;
  if (last !== undefined) {
    const mark = fallingMark(last, raw);
    for (const [key, value] of Object.entries(profileKv ?? {})) {
      if (!key.startsWith(DEEP_DIP_FALLING_KV_PREFIX)) continue;
      if (key.slice(DEEP_DIP_FALLING_KV_PREFIX.length) === symbol) continue;
      if (isFallingNow(value, mark)) falling++;
    }
  }
  return { pass: falling >= s.minFallingSiblings, falling, required: s.minFallingSiblings };
};
