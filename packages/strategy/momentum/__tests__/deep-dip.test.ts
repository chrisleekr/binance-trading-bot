import { describe, expect, it } from 'vitest';
import { atr } from '@app/indicators';
import { Decimal } from '@app/money';
import type { Candle } from '@app/strategy-core';

import {
  DEEP_DIP_ATR_PERIOD_DEFAULT,
  DEEP_DIP_ATR_PERIOD_MAX,
  DEEP_DIP_ATR_PERIOD_MIN,
  DEEP_DIP_ATR_SPAN,
  DEEP_DIP_FALLING_KV_PREFIX,
  deepDipBreadthGate,
  deepDipBreadthSettings,
  deepDipFallingPublish,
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
      atrPeriod: 14,
    });
  });

  it('coerces configured leaves', () => {
    expect(
      deepDipSettings({ dropAtrMultiple: '3', targetAtrMultiple: 2.5, maxHoldBars: '12' }),
    ).toEqual({
      dropAtrMultiple: new Decimal('3'),
      targetAtrMultiple: new Decimal('2.5'),
      maxHoldBars: 12,
      atrPeriod: 14,
    });
  });

  it('reads atrPeriod and falls back to 14 outside 7 to 28 or when malformed', () => {
    expect(deepDipSettings({ atrPeriod: 21 }).atrPeriod).toBe(21);
    for (const bad of [6, 29, 'abc', 0])
      expect(deepDipSettings({ atrPeriod: bad }).atrPeriod).toBe(14);
  });

  it('falls back on non-positive, malformed and out-of-range leaves', () => {
    expect(
      deepDipSettings({ dropAtrMultiple: '0', targetAtrMultiple: 'x', maxHoldBars: 0 }),
    ).toEqual(deepDipSettings({}));
  });
});

describe('deepDipNeed', () => {
  it('is the hold limit plus the ATR span and the signal candle', () => {
    expect([DEEP_DIP_ATR_PERIOD_DEFAULT, DEEP_DIP_ATR_PERIOD_MIN, DEEP_DIP_ATR_PERIOD_MAX]).toEqual(
      [14, 7, 28],
    );
    expect(DEEP_DIP_ATR_SPAN).toBe(100);
    expect(deepDipNeed(undefined)).toBe(149);
    expect(deepDipNeed({ maxHoldBars: 10 })).toBe(111);
  });
});

// Small early ranges, large last ten: ATR over 14 and over 21 candles differ.
const bursty = (length: number): Candle[] =>
  flat(length).map((c, i) =>
    i >= length - 10 ? { ...c, high: String(110 + (i % 3)), low: String(90 - (i % 2)) } : c,
  );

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

  it('measures the level with the configured atrPeriod', () => {
    const c = bursty(120);
    const expected = new Decimal('100').minus(
      new Decimal('4.5').times(atr(c.slice(-DEEP_DIP_ATR_SPAN), 21)),
    );
    const r21 = deepDipReading(c, { atrPeriod: 21 })!;
    expect(r21.level.toString()).toBe(expected.toString());
    expect(r21.level.eq(deepDipReading(c, undefined)!.level)).toBe(false);
  });

  it('needs atrPeriod + 1 candles', () => {
    expect(deepDipReading(flat(21), { atrPeriod: 21 })).toBeNull();
    expect(deepDipReading(flat(22), { atrPeriod: 21 })).not.toBeNull();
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

  it('measures the target with the configured atrPeriod', () => {
    const c = bursty(120);
    const signalMs = c[119]!.closeTimeMs;
    const expected = entry.plus(new Decimal('4').times(atr(c.slice(-DEEP_DIP_ATR_SPAN), 21)));
    const t21 = deepDipTarget(c, signalMs, entry, { atrPeriod: 21 })!;
    expect(t21.toString()).toBe(expected.toString());
    expect(t21.eq(deepDipTarget(c, signalMs, entry, undefined)!)).toBe(false);
    const f = flat(30);
    expect(deepDipTarget(f, f[20]!.closeTimeMs, entry, { atrPeriod: 21 })).toBeNull();
    expect(deepDipTarget(f, f[21]!.closeTimeMs, entry, { atrPeriod: 21 })).not.toBeNull();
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

// flat(20): close 100 and ATR 2, so with the default multiple of 1 a coin counts as falling at 98 or under. The last closed candle closes at 20 * HOUR - 1.
const GATE = { minFallingSiblings: 2 };
const NOW = 20 * HOUR - 1;
const fkey = (s: string): string => `${DEEP_DIP_FALLING_KV_PREFIX}${s}`;
const mark = (candleCloseMs = NOW, multiple = '1', atrPeriod = 14, intervalMs = HOUR) => ({
  candleOpenMs: candleCloseMs - intervalMs + 1,
  candleCloseMs,
  multiple,
  atrPeriod,
});

describe('deepDipBreadthSettings', () => {
  it('is off with a 1 ATR sibling drop by default and on malformed leaves', () => {
    const off = { minFallingSiblings: 0, siblingDropAtrMultiple: new Decimal('1') };
    expect(deepDipBreadthSettings(undefined)).toEqual(off);
    expect(deepDipBreadthSettings({ minFallingSiblings: -1, siblingDropAtrMultiple: 'x' })).toEqual(
      off,
    );
    expect(
      deepDipBreadthSettings({ minFallingSiblings: 2, siblingDropAtrMultiple: '1.5' }),
    ).toEqual({ minFallingSiblings: 2, siblingDropAtrMultiple: new Decimal('1.5') });
  });
});

describe('deepDipFallingPublish', () => {
  const publish = (price: string, kv?: Record<string, unknown>, raw: unknown = GATE, n = 20) =>
    deepDipFallingPublish(flat(n), raw, 'AAAUSDT', price, kv);

  it('writes nothing while the gate is off, even with the price far under the level', () => {
    expect(publish('50', undefined, {})).toBeNull();
    expect(publish('50', undefined, { minFallingSiblings: 0 })).toBeNull();
  });

  it('marks the symbol at the level and not one tick above it', () => {
    expect(publish('98.01')).toBeNull();
    expect(publish('98')).toEqual({
      type: 'set-kv',
      key: fkey('AAAUSDT'),
      value: mark(),
    });
  });

  it('moves the level with siblingDropAtrMultiple and stamps the multiple it measured', () => {
    const raw = { ...GATE, siblingDropAtrMultiple: '1.5' };
    expect(publish('97.01', undefined, raw)).toBeNull();
    expect(publish('97', undefined, raw)).toMatchObject({ value: { multiple: '1.5' } });
  });

  it('writes once per candle: a current mark is not rewritten, a lapsed one or one under other settings is', () => {
    expect(publish('90', { [fkey('AAAUSDT')]: mark() })).toBeNull();
    expect(publish('90', { [fkey('AAAUSDT')]: mark(NOW - HOUR) })).not.toBeNull();
    expect(publish('90', { [fkey('AAAUSDT')]: mark(NOW, '2') })).not.toBeNull();
    expect(publish('90', { [fkey('AAAUSDT')]: mark(NOW, '1', 21) })).not.toBeNull();
    // A 15m candle can close at the same moment as this 1h one.
    expect(publish('90', { [fkey('AAAUSDT')]: mark(NOW, '1', 14, HOUR / 4) })).not.toBeNull();
    // A sibling's current mark is not this symbol's.
    expect(publish('90', { [fkey('BBBUSDT')]: mark() })).not.toBeNull();
  });

  it('writes nothing while the window is too short to measure ATR', () => {
    expect(publish('50', undefined, GATE, 14)).toBeNull();
    expect(deepDipFallingPublish([], GATE, 'AAAUSDT', '50', undefined)).toBeNull();
  });
});

describe('deepDipBreadthGate', () => {
  const gate = (kv?: Record<string, unknown>, raw: unknown = GATE) =>
    deepDipBreadthGate(flat(20), raw, 'AAAUSDT', kv);

  it('passes with the gate off whatever the store holds', () => {
    expect(gate(undefined, {})).toEqual({ pass: true, falling: 0, required: 0 });
  });

  it('refuses with no store and with one falling sibling, and passes at two', () => {
    expect(gate(undefined)).toEqual({ pass: false, falling: 0, required: 2 });
    expect(gate({ [fkey('BBBUSDT')]: mark() })).toEqual({ pass: false, falling: 1, required: 2 });
    expect(gate({ [fkey('BBBUSDT')]: mark(), [fkey('CCCUSDT')]: mark() })).toEqual({
      pass: true,
      falling: 2,
      required: 2,
    });
  });

  it('does not count its own mark, a lapsed mark, another multiple, ATR period or interval, a malformed value or a foreign key', () => {
    const one = { [fkey('BBBUSDT')]: mark() };
    for (const extra of [
      { [fkey('AAAUSDT')]: mark() },
      { [fkey('CCCUSDT')]: mark(NOW - HOUR) },
      { [fkey('CCCUSDT')]: mark(NOW, '2') },
      { [fkey('CCCUSDT')]: mark(NOW, '1', 21) },
      { [fkey('CCCUSDT')]: mark(NOW, '1', 14, HOUR / 4) },
      { [fkey('CCCUSDT')]: null },
      { [fkey('CCCUSDT')]: 'falling' },
      { 'momentum:relative-strength:CCCUSDT': mark() },
    ])
      expect(gate({ ...one, ...extra }), JSON.stringify(extra)).toEqual({
        pass: false,
        falling: 1,
        required: 2,
      });
  });

  it('refuses with no closed candle to stamp the candle by', () => {
    expect(
      deepDipBreadthGate([], GATE, 'AAAUSDT', { [fkey('B')]: mark(), [fkey('C')]: mark() }),
    ).toEqual({ pass: false, falling: 0, required: 2 });
  });
});
