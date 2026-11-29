import { describe, expect, it } from 'vitest';
import { MomentumConfigSchema, type MomentumConfig } from '../src/schema.js';
import { lintMomentumConfig } from '../src/lint.js';

// Minimal valid base config; tests override the blocks each rule reads.
const base = (over: Record<string, unknown> = {}): MomentumConfig =>
  MomentumConfigSchema.parse({
    candleInterval: '1h',
    entrySizing: { mode: 'fixed', amount: '140' },
    ema: { fast: 2, slow: 3 },
    ...over,
  });

const codes = (c: MomentumConfig): string[] => lintMomentumConfig(c).map((d) => d.code);

// The one combination where the below-trend layer acts as configured.
const working = {
  entryTrigger: 'breakout',
  trendFilter: { enabled: true, period: 50 },
  atrTrailingStop: { enabled: true },
  belowTrendBreakout: { enabled: true },
};

describe('lintMomentumConfig', () => {
  it('is clean on a plain config and on a working below-trend layer', () => {
    expect(lintMomentumConfig(base())).toEqual([]);
    expect(lintMomentumConfig(base(working))).toEqual([]);
  });

  it('flags requireRising on a below-side trend filter', () => {
    const c = base({ trendFilter: { enabled: true, side: 'below', requireRising: true } });
    expect(codes(c)).toEqual(['require-rising-inert-below']);
    expect(codes(base({ trendFilter: { enabled: true, requireRising: true } }))).toEqual([]);
  });

  it('flags the exhaustion trigger under a trend filter on its above side', () => {
    const tf = (trendFilter: Record<string, unknown>) =>
      codes(base({ entryTrigger: 'exhaustion', trendFilter }));
    expect(tf({ enabled: true })).toEqual(['exhaustion-trend-filter-above']);
    expect(tf({ enabled: true, side: 'below' })).toEqual([]);
    expect(tf({ enabled: false })).toEqual([]);
  });

  it('flags the deep dip trigger under a trend filter on its above side', () => {
    const tf = (trendFilter: Record<string, unknown>) =>
      codes(base({ entryTrigger: 'deepDip', trendFilter }));
    expect(tf({ enabled: true })).toEqual(['deep-dip-trend-filter-above']);
    expect(tf({ enabled: true, side: 'below' })).toEqual([]);
    expect(tf({ enabled: false })).toEqual([]);
  });

  it.each([
    ['a non-breakout trigger', { entryTrigger: 'cross' }],
    ['the trend filter off', { trendFilter: { enabled: false } }],
    ['the trend filter on its below side', { trendFilter: { enabled: true, side: 'below' } }],
  ])('flags the below-trend layer as inert under %s', (_label, over) => {
    expect(codes(base({ ...working, ...over }))).toContain('below-trend-breakout-inert');
  });

  it('accepts the layer under the MA cluster trigger with the trend filter off', () => {
    const c = base({ ...working, entryTrigger: 'maCluster', trendFilter: { enabled: false } });
    expect(lintMomentumConfig(c)).toEqual([]);
  });

  it('flags the layer ATR multiple when the ATR trailing stop is off', () => {
    const c = base({ ...working, atrTrailingStop: { enabled: false } });
    expect(lintMomentumConfig(c)).toEqual([
      expect.objectContaining({
        code: 'below-trend-atr-multiple-inert',
        path: ['belowTrendBreakout', 'atrMultiple'],
      }),
    ]);
  });

  it('stays quiet when the layer is off', () => {
    expect(
      lintMomentumConfig(
        base({ ...working, belowTrendBreakout: { enabled: false }, entryTrigger: 'cross' }),
      ),
    ).toEqual([]);
  });

  it('flags the break-even lock under a native trailing protective stop only', () => {
    const lock = { breakEvenLock: { enabled: true } };
    const native = { protectiveStop: { enabled: true, mode: 'native-trail' } };
    expect(codes(base({ ...lock, ...native }))).toEqual(['break-even-lock-not-on-exchange']);
    expect(codes(base({ ...lock, protectiveStop: { enabled: true, mode: 'priced' } }))).toEqual([]);
    expect(
      codes(
        base({ ...lock, protectiveStop: { enabled: true, mode: 'priced', onBandBlock: 'clamp' } }),
      ),
    ).toEqual([]);
    expect(
      codes(
        base({
          ...lock,
          protectiveStop: { enabled: true, mode: 'priced', onBandBlock: 'native-trail' },
        }),
      ),
    ).toEqual(['break-even-lock-not-on-exchange']);
    expect(
      codes(base({ ...lock, protectiveStop: { enabled: false, mode: 'native-trail' } })),
    ).toEqual([]);
    expect(codes(base({ breakEvenLock: { enabled: false }, ...native }))).toEqual([]);
    expect(codes(base(native))).toEqual([]);
  });
});
