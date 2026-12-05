import { describe, expect, it } from 'vitest';
import { BINANCE_MAX_KLINE_LIMIT } from '@app/binance';
import { TECHNICALS_SOURCE_CANDLE_LIMIT } from '@app/strategy-backtest';

describe('technicals source candle limit', () => {
  // The engine package cannot import @app/binance, so it hardcodes the value; this pins the relationship.
  it('is one under the Binance klines maximum', () => {
    expect(TECHNICALS_SOURCE_CANDLE_LIMIT).toBe(BINANCE_MAX_KLINE_LIMIT - 1);
  });
});
