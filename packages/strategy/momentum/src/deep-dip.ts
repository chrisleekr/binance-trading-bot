import { Decimal } from '@app/money';
import { atr } from '@app/indicators';
import type { Candle } from '@app/strategy-core';

import { coerceDec, coerceInt } from './config-coerce.js';

/** ATR period. Fixed at the 14 the research used, like the other triggers' periods: an untested knob is a way to overfit live. */
export const DEEP_DIP_ATR_PERIOD = 14;

/** Candles fed to ATR, ending at the measured candle: a fixed span makes the signal candle's ATR the same number at entry and on every later tick, and 100 leaves the Wilder seed weight near (13/14)^86, under 0.2%. */
export const DEEP_DIP_ATR_SPAN = 100;

/**
 * The deepDip block's leaves with the defaults the research selected. Live config is unparsed, so every leaf is coerced.
 *
 * @param raw - The unparsed `deepDip` config block; absent or malformed leaves fall back to the researched defaults.
 * @returns How many ATRs under the last close the dip level sits, how many ATRs over the entry the target sits, and how many candles a position may be held.
 */
export const deepDipSettings = (
  raw: unknown,
): { dropAtrMultiple: Decimal; targetAtrMultiple: Decimal; maxHoldBars: number } => {
  const c = (raw ?? {}) as {
    dropAtrMultiple?: unknown;
    targetAtrMultiple?: unknown;
    maxHoldBars?: unknown;
  };
  return {
    dropAtrMultiple: coerceDec(c.dropAtrMultiple, { fallback: '4.5' }),
    targetAtrMultiple: coerceDec(c.targetAtrMultiple, { fallback: '4' }),
    maxHoldBars: coerceInt(c.maxHoldBars, { min: 1, fallback: 48 }),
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
  /** ATR(14) over the span ending at the last closed candle. */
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
  if (candles.length < DEEP_DIP_ATR_PERIOD + 1) return null;
  const close = new Decimal(candles[candles.length - 1]!.close);
  const range = atr(candles.slice(-DEEP_DIP_ATR_SPAN), DEEP_DIP_ATR_PERIOD);
  return {
    level: close.minus(deepDipSettings(raw).dropAtrMultiple.times(range)),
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
 * @returns The target price, or null when the signal candle has left the window or fewer than 15 candles end at it.
 */
export const deepDipTarget = (
  candles: readonly Candle[],
  lastEntryCandleMs: number,
  entryPrice: Decimal,
  raw: unknown,
): Decimal | null => {
  const signalIndex = candles.findIndex((c) => c.closeTimeMs === lastEntryCandleMs);
  if (signalIndex < DEEP_DIP_ATR_PERIOD) return null;
  const range = atr(
    candles.slice(0, signalIndex + 1).slice(-DEEP_DIP_ATR_SPAN),
    DEEP_DIP_ATR_PERIOD,
  );
  return entryPrice.plus(deepDipSettings(raw).targetAtrMultiple.times(range));
};
