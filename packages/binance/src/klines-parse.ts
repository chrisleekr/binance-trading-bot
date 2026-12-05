// Pure klines wire decoder, kept free of Node built-ins so a browser bundle can import it through public-klines.

/**
 * Named, validated kline. Money fields are decimal-strings (project convention end-to-end), so every sink (chart row, candle insert, ATH window) consumes them with zero conversion and no decimal.js dependency.
 */
export interface ParsedKline {
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly open: string;
  readonly high: string;
  readonly low: string;
  readonly close: string;
  readonly volume: string;
}

/**
 * Thrown when a kline tuple fails shape/parse validation. A distinct subclass so callers can `instanceof`-catch ingestion drift apart from network errors (the Binance API error).
 */
export class KlineParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KlineParseError';
  }
}

// Strict decimal-string: an optional sign then digits with an optional fractional part. No `Number()` coercion, so a timestamp (or any non-decimal) landing in a money slot is caught rather than silently truncated.
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/**
 * Validating decoder for a raw `/api/v3/klines` response. Structural checks only (shape + field kind), deliberately NOT market-data plausibility (`high >= low`, `volume > 0`): Binance can legitimately produce those, and rejecting them would turn benign data into job failures. Throws {@link KlineParseError} on the first malformed row so a layout drift fails loudly at the boundary instead of mis-mapping thousands of candles.
 *
 * @param raw - The unparsed JSON body of a `/api/v3/klines` response, of unknown shape until validated.
 * @returns One `ParsedKline` per input row, in input order.
 */
export const parseKlines = (raw: unknown): ParsedKline[] => {
  if (!Array.isArray(raw)) {
    throw new KlineParseError(`klines response is not an array (got ${typeof raw})`);
  }
  return raw.map((row, i): ParsedKline => {
    if (!Array.isArray(row) || row.length < 7) {
      throw new KlineParseError(`kline[${i}]: expected a tuple of length >= 7`);
    }
    const openTimeMs = row[0];
    const closeTimeMs = row[6];
    if (typeof openTimeMs !== 'number' || !Number.isFinite(openTimeMs)) {
      throw new KlineParseError(`kline[${i}]: openTime is not a finite number`);
    }
    if (typeof closeTimeMs !== 'number' || !Number.isFinite(closeTimeMs)) {
      throw new KlineParseError(`kline[${i}]: closeTime is not a finite number`);
    }
    if (openTimeMs > closeTimeMs) {
      throw new KlineParseError(`kline[${i}]: openTime ${openTimeMs} > closeTime ${closeTimeMs}`);
    }
    const money = (slot: number, name: string): string => {
      const v = row[slot];
      if (typeof v !== 'string' || !DECIMAL_RE.test(v)) {
        throw new KlineParseError(
          `kline[${i}]: ${name} is not a decimal-string (got ${String(v)})`,
        );
      }
      return v;
    };
    return {
      openTimeMs,
      closeTimeMs,
      open: money(1, 'open'),
      high: money(2, 'high'),
      low: money(3, 'low'),
      close: money(4, 'close'),
      volume: money(5, 'volume'),
    };
  });
};
