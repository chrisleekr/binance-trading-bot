import { Decimal } from '@app/money';
import type { Candle } from '@app/strategy-core';

// One under Binance's documented klines maximum (1,000), because the still-forming bar is dropped from a maximum-size page.
export const TECHNICALS_SOURCE_CANDLE_LIMIT = 999;
export const TECHNICALS_RATING_BAR_LIMIT = 250;

/** Match TradingView's traded-bar sequence, then retain the bounded rating tail. */
export const prepareTechnicalsRatingWindow = (candles: readonly Candle[]): Candle[] =>
  candles
    .slice(-TECHNICALS_SOURCE_CANDLE_LIMIT)
    .filter((candle) => !new Decimal(candle.volume).isZero())
    .slice(-TECHNICALS_RATING_BAR_LIMIT);
