import { describe, expect, it } from 'vitest';
import { Decimal } from '@app/money';
import type { Candle } from '@app/strategy-core';

import {
  DEEP_DIP_ATR_PERIOD,
  DEEP_DIP_ATR_SPAN,
  deepDipNeed,
  deepDipReading,
  deepDipSettings,
  deepDipTarget,
} from '../src/deep-dip.js';

const HOUR = 3_600_000;

// Every candle spans 99 to 101 around a 100 close, so each true range is 2 and the Wilder ATR is exactly 2 at any length.
const flat = (length: number): Candle[] =>
  Array.from({ length }, (_, i) => ({
    openTimeMs: i * HOUR,
    closeTimeMs: (i + 1) * HOUR - 1,
    open: '100',
    high: '101',
    low: '99',
    close: '100',
    volume: '1',
    isClosed: true,
  }));

describe('deepDipSettings', () => {
  it('reads the researched defaults from an absent block', () => {
    expect(deepDipSettings(undefined)).toEqual({
      dropAtrMultiple: new Decimal('4.5'),
      targetAtrMultiple: new Decimal('4'),
      maxHoldBars: 48,
    });
  });

  it('coerces configured leaves', () => {
    expect(
      deepDipSettings({ dropAtrMultiple: '3', targetAtrMultiple: 2.5, maxHoldBars: '12' }),
    ).toEqual({
      dropAtrMultiple: new Decimal('3'),
      targetAtrMultiple: new Decimal('2.5'),
      maxHoldBars: 12,
    });
  });

  it('falls back on non-positive, malformed and out-of-range leaves', () => {
    expect(
      deepDipSettings({ dropAtrMultiple: '0', targetAtrMultiple: 'x', maxHoldBars: 0 }),
    ).toEqual(deepDipSettings({}));
  });
});

describe('deepDipNeed', () => {
  it('is the hold limit plus the ATR span and the signal candle', () => {
    expect(DEEP_DIP_ATR_PERIOD).toBe(14);
    expect(DEEP_DIP_ATR_SPAN).toBe(100);
    expect(deepDipNeed(undefined)).toBe(149);
    expect(deepDipNeed({ maxHoldBars: 10 })).toBe(111);
  });
});

describe('deepDipReading', () => {
  it('is null while the window is too short to measure ATR', () => {
    expect(deepDipReading(flat(14), undefined)).toBeNull();
  });

  it('puts the level dropAtrMultiple ATRs under the last close', () => {
    const r = deepDipReading(flat(15), undefined)!;
    expect(r.close.toString()).toBe('100');
    expect(r.atr.toString()).toBe('2');
    expect(r.level.toString()).toBe('91');
    expect(deepDipReading(flat(15), { dropAtrMultiple: '3' })!.level.toString()).toBe('94');
  });
});

describe('deepDipTarget', () => {
  const entry = new Decimal('91');

  it('adds targetAtrMultiple ATRs of the signal candle to the entry price', () => {
    const c = flat(20);
    expect(deepDipTarget(c, c[19]!.closeTimeMs, entry, undefined)?.toString()).toBe('99');
    expect(
      deepDipTarget(c, c[19]!.closeTimeMs, entry, { targetAtrMultiple: '1.5' })?.toString(),
    ).toBe('94');
  });

  it('measures the ATR on the candles up to the signal candle, not the later ones', () => {
    const c = [
      ...flat(20),
      { ...flat(1)[0]!, openTimeMs: 20 * HOUR, closeTimeMs: 21 * HOUR - 1, high: '200', low: '1' },
    ];
    expect(deepDipTarget(c, c[19]!.closeTimeMs, entry, undefined)?.toString()).toBe('99');
  });

  it('keeps the target identical while the window slides, once the signal candle has a full ATR span behind it', () => {
    // Varying ranges so a different ATR seed point changes the Wilder value.
    const wavy = (length: number): Candle[] =>
      Array.from({ length }, (_, i) => ({
        ...flat(1)[0]!,
        openTimeMs: i * HOUR,
        closeTimeMs: (i + 1) * HOUR - 1,
        high: String(101 + (i % 7) * 3),
        low: String(99 - (i % 5) * 2),
      }));
    const all = wavy(DEEP_DIP_ATR_SPAN + 40);
    const signalMs = all[DEEP_DIP_ATR_SPAN + 9]!.closeTimeMs;
    const target = (from: number, to: number) =>
      deepDipTarget(all.slice(from, to), signalMs, entry, undefined)!.toString();
    const base = target(0, DEEP_DIP_ATR_SPAN + 20);
    expect(target(3, DEEP_DIP_ATR_SPAN + 25)).toBe(base);
    expect(target(9, DEEP_DIP_ATR_SPAN + 40)).toBe(base);
  });

  it('is null when the signal candle has left the window', () => {
    expect(deepDipTarget(flat(20), 99 * HOUR, entry, undefined)).toBeNull();
  });

  it('is null when fewer than 15 candles end at the signal candle, and set at exactly 15', () => {
    const c = flat(20);
    expect(deepDipTarget(c, c[13]!.closeTimeMs, entry, undefined)).toBeNull();
    expect(deepDipTarget(c, c[14]!.closeTimeMs, entry, undefined)?.toString()).toBe('99');
  });
});
