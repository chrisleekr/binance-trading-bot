import { describe, expect, it } from 'vitest';
import { resolveCandleWindow } from '@app/strategy-core';
import { momentum, momentumCandleWindow, momentumRequiredWindow } from '../src/index.js';
import type { MomentumConfig } from '../src/index.js';

// requiredWindow reports the candle lookback a config needs so live and backtest
// size the window identically. It reads the config DEFENSIVELY (the live worker
// may pass it unparsed), so these feed plain objects, not parsed configs.
const cfg = (over: Record<string, unknown>): MomentumConfig => over as unknown as MomentumConfig;

describe('momentumRequiredWindow', () => {
  it('needs lookbackBars + 1 candles for an enabled relative-strength gate, and nothing when it is off', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, relativeStrength: { enabled: true, lookbackBars: 720 } }),
      ),
    ).toBe(721);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, relativeStrength: { lookbackBars: 720 } }),
      ),
    ).toBe(51);
  });

  it('needs slow + 1 candles for the EMA cross when no trend filter', () => {
    expect(momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 } }))).toBe(51);
  });

  it('needs lookback + 1 candles under the breakout trigger, defaulting the lookback to 400', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'breakout', breakoutLookback: 600 }),
      ),
    ).toBe(601);
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'breakout' })),
    ).toBe(401);
  });

  it('ignores breakoutLookback when the trigger is not breakout', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'trend', breakoutLookback: 600 }),
      ),
    ).toBe(51);
  });

  it('needs the volume lookback plus the judged candle under the impulse trigger, defaulting the lookback to 168', () => {
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'impulse',
          impulse: { volumeLookback: 300 },
        }),
      ),
    ).toBe(301);
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'impulse' })),
    ).toBe(169);
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'trend',
          impulse: { volumeLookback: 300 },
        }),
      ),
    ).toBe(51);
  });

  it('needs the 400-candle average plus one under the exhaustion trigger', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'exhaustion' })),
    ).toBe(401);
  });

  it('needs the OBV lookback plus one under the OBV lead trigger, or the slow EMA when that is longer', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'obvLead' })),
    ).toBe(169);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'obvLead', obvLead: { lookback: 20 } }),
      ),
    ).toBe(51);
  });

  it('needs the trend quality lookback plus one, or the slow EMA when that is longer', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 20 }, entryTrigger: 'trendQuality' })),
    ).toBe(49);
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 20 },
          entryTrigger: 'trendQuality',
          trendQuality: { lookback: 100 },
        }),
      ),
    ).toBe(101);
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'trendQuality',
          trendQuality: { lookback: 5 },
        }),
      ),
    ).toBe(51);
  });

  it('needs the hold limit plus 52 candles under the weekend gap trigger', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'weekendGap' })),
    ).toBe(124);
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'weekendGap',
          weekendGap: { maxHoldBars: 10 },
        }),
      ),
    ).toBe(62);
  });

  it('keeps the weekend gap need after a trigger switch while the weekendGap block remains', () => {
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'trend',
          weekendGap: { maxHoldBars: 300 },
        }),
      ),
    ).toBe(352);
  });

  it('needs the hold limit plus the 101-candle ATR span under the deep dip trigger', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'deepDip' })),
    ).toBe(149);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'deepDip', deepDip: { maxHoldBars: 10 } }),
      ),
    ).toBe(111);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'deepDip', deepDip: { maxHoldBars: 300 } }),
      ),
    ).toBe(401);
  });

  it('keeps the deep dip need after a trigger switch while the deepDip block remains', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'trend', deepDip: { maxHoldBars: 300 } }),
      ),
    ).toBe(401);
  });

  it('needs the 200-candle average plus one under the MA cluster trigger', () => {
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 50 }, entryTrigger: 'maCluster' })),
    ).toBe(201);
  });

  it('needs 495 candles under the MA cluster trigger with the volatility gate on', () => {
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'maCluster',
          maCluster: { maxAtrPercentile: '0.4' },
        }),
      ),
    ).toBe(495);
  });

  it('needs one more candle under the MA cluster trigger with confirmBreak on', () => {
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          entryTrigger: 'maCluster',
          maCluster: { confirmBreak: true },
        }),
      ),
    ).toBe(202);
  });

  it('honours a trend-filter period above the EMA need', () => {
    const c = cfg({
      ema: { fast: 9, slow: 50 },
      trendFilter: { enabled: true, period: 300, requireRising: false },
    });
    expect(momentumRequiredWindow(c)).toBe(300);
  });

  it('adds the slope lookback when the trend line must be rising', () => {
    const c = cfg({
      ema: { fast: 9, slow: 50 },
      trendFilter: { enabled: true, period: 300, requireRising: true, slopeLookbackBars: 10 },
    });
    expect(momentumRequiredWindow(c)).toBe(310);
  });

  it('adds no slope lookback on the below side, where the gate skips the slope veto', () => {
    const c = cfg({
      ema: { fast: 9, slow: 50 },
      trendFilter: {
        enabled: true,
        period: 300,
        side: 'below',
        requireRising: true,
        slopeLookbackBars: 10,
      },
    });
    expect(momentumRequiredWindow(c)).toBe(300);
  });

  it('floors the slope lookback at 1 when requireRising is on but the lookback is invalid or < 1', () => {
    // Non-finite slopeLookbackBars (unparsed garbage) → floor to 1.
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          trendFilter: { enabled: true, period: 300, requireRising: true, slopeLookbackBars: 'x' },
        }),
      ),
    ).toBe(301);
    // Finite but < 1 → floor to 1.
    expect(
      momentumRequiredWindow(
        cfg({
          ema: { fast: 9, slow: 50 },
          trendFilter: { enabled: true, period: 300, requireRising: true, slopeLookbackBars: 0 },
        }),
      ),
    ).toBe(301);
  });

  it('honours an enabled extension-guard period above the other needs', () => {
    // The extension gate reads `period` closes; the loaded window must cover it,
    // else the default-on gate fails closed on every tick and the strategy never
    // trades. period 300 (schema allows up to 400) exceeds the 200 window floor.
    const c = cfg({
      ema: { fast: 9, slow: 50 },
      entryExtension: { enabled: true, period: 300 },
    });
    expect(momentumRequiredWindow(c)).toBe(300);
  });

  it('coerces a finite-but-below-2 extension period to the 50 default', () => {
    const c = cfg({ ema: { fast: 9, slow: 20 }, entryExtension: { enabled: true, period: 1 } });
    expect(momentumRequiredWindow(c)).toBe(50);
  });

  it('ignores a disabled extension guard', () => {
    const c = cfg({ ema: { fast: 9, slow: 20 }, entryExtension: { enabled: false, period: 400 } });
    expect(momentumRequiredWindow(c)).toBe(21);
  });

  it('ignores a disabled trend filter', () => {
    const c = cfg({
      ema: { fast: 9, slow: 20 },
      trendFilter: { enabled: false, period: 400 },
    });
    expect(momentumRequiredWindow(c)).toBe(21);
  });

  it('coerces an omitted or invalid trend-filter period to the 200 default', () => {
    // A partial per-symbol override may enable the filter without a period. The
    // window must size to the gate's 200 default, not 0, else it would be short
    // of what the gate reads. Omitted (undefined) and finite-but-<2 both -> 200.
    expect(
      momentumRequiredWindow(cfg({ ema: { fast: 9, slow: 20 }, trendFilter: { enabled: true } })),
    ).toBe(200);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 20 }, trendFilter: { enabled: true, period: 1 } }),
      ),
    ).toBe(200);
  });

  it('honours an enabled ATR trailing-stop lookback above the other needs', () => {
    // Risk-based entry sizing divides by the initial stop distance, which
    // `initialStopDistanceFraction` refuses on fewer than period + 1 candles, so a
    // short window stops the profile entering at all rather than merely degrading
    // the exit trail. The 300 here is deliberately above the schema's max of 100:
    // only an out-of-schema stored period can outrun `resolveCandleWindow`'s 200
    // floor, so this pins the declared arithmetic, not a shortfall a saved config
    // can currently reach.
    const c = cfg({
      ema: { fast: 9, slow: 20 },
      atrTrailingStop: { enabled: true, period: 300, multiple: '3' },
    });
    expect(momentumRequiredWindow(c)).toBe(301);
  });

  it('ignores a disabled ATR trailing stop', () => {
    // A disabled block reads no candles, so declaring a need for them would stop
    // this function describing what a decision reads. (The floor hides the effect
    // on the loaded window either way; the declaration is what is under test.)
    const c = cfg({
      ema: { fast: 9, slow: 20 },
      atrTrailingStop: { enabled: false, period: 400 },
    });
    expect(momentumRequiredWindow(c)).toBe(21);
  });

  it('keeps a wider EMA need when an enabled ATR block asks for less', () => {
    // The ATR term is a hard need but not automatically the widest one. Without this
    // the final comparison could be rewritten to prefer `atrNeed` whenever it is set
    // and every other case here would still pass, collapsing a long-EMA profile's
    // window to 15 candles.
    const c = cfg({ ema: { fast: 9, slow: 200 }, atrTrailingStop: { enabled: true, period: 14 } });
    expect(momentumRequiredWindow(c)).toBe(201);
  });

  it('coerces an omitted or invalid ATR period to the 14 default on an enabled block', () => {
    // Same `atrStopPeriod` coercion the guard uses, so the declared need and
    // the refusal threshold cannot drift: 14 + 1 closed candles.
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 5 }, atrTrailingStop: { enabled: true } }),
      ),
    ).toBe(15);
    expect(
      momentumRequiredWindow(
        cfg({ ema: { fast: 9, slow: 5 }, atrTrailingStop: { enabled: true, period: 'x' } }),
      ),
    ).toBe(15);
  });

  it('coerces an unparsed (string) config and never throws on missing fields', () => {
    expect(momentumRequiredWindow(cfg({ ema: { slow: '50' } }))).toBe(51);
    expect(momentumRequiredWindow(cfg({}))).toBe(1); // slow absent → 0 + 1
  });
});

describe('momentumRequiredWindow — below-trend breakout layer', () => {
  const base = { ema: { fast: 9, slow: 50 }, entryTrigger: 'breakout', breakoutLookback: 100 };
  it('widens to the layer range when it is the longer one and the layer is on', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ...base, belowTrendBreakout: { enabled: true, lookback: 300 } }),
      ),
    ).toBe(301);
  });
  it('ignores the layer range while the layer is off', () => {
    expect(
      momentumRequiredWindow(
        cfg({ ...base, belowTrendBreakout: { enabled: false, lookback: 300 } }),
      ),
    ).toBe(101);
  });
});

describe('momentumRequiredWindow — below-trend layer under the MA cluster trigger', () => {
  const base = { ema: { fast: 50, slow: 200 }, entryTrigger: 'maCluster' };
  it('reads the trend line period with the filter off, and the layer range when longer', () => {
    const on = { enabled: true, lookback: 120 };
    expect(
      momentumRequiredWindow(
        cfg({ ...base, trendFilter: { enabled: false, period: 400 }, belowTrendBreakout: on }),
      ),
    ).toBe(400);
    expect(
      momentumRequiredWindow(
        cfg({ ...base, belowTrendBreakout: { enabled: true, lookback: 250 } }),
      ),
    ).toBe(251);
  });
  it('keeps the longer need of an enabled filter with a slope check', () => {
    const tf = { enabled: true, period: 400, requireRising: true, slopeLookbackBars: 10 };
    expect(
      momentumRequiredWindow(
        cfg({ ...base, trendFilter: tf, belowTrendBreakout: { enabled: true, lookback: 120 } }),
      ),
    ).toBe(410);
  });
  it('needs only the cluster window while the layer is off', () => {
    expect(
      momentumRequiredWindow(
        cfg({
          ...base,
          trendFilter: { enabled: false, period: 400 },
          belowTrendBreakout: { enabled: false },
        }),
      ),
    ).toBe(201);
  });
});

describe('momentumCandleWindow', () => {
  const live = { ema: { fast: 50, slow: 200 }, entryTrigger: 'maCluster' };

  it('asks for five slow periods so the slow EMA has converged', () => {
    expect(momentumCandleWindow(cfg({ ema: { fast: 9, slow: 50 } }))).toBe(251);
    expect(momentumCandleWindow(cfg(live))).toBe(999);
  });

  it('is the window the strategy hands the worker and the backtest engine', () => {
    expect(momentum.requiredWindow?.(cfg(live))).toBe(999);
  });

  it('caps the convergence floor at the shared ceiling', () => {
    expect(momentumCandleWindow(cfg({ ema: { fast: 50, slow: 998 } }))).toBe(999);
  });

  it('keeps a longer decision need over the convergence floor', () => {
    expect(
      momentumCandleWindow(cfg({ ema: { fast: 3, slow: 5 }, entryTrigger: 'exhaustion' })),
    ).toBe(401);
  });

  // The defect: the ATR gate lengthened the window from 201 to 496, which moved the EMA cross-down onto different bars. One DOGE trade went from +26% to -0.7% with no change to the exit rule.
  it('loads the same window whether or not an unrelated gate lengthens it', () => {
    const gated = cfg({ ...live, maCluster: { maxAtrPercentile: '0.4', confirmBreak: true } });
    expect(resolveCandleWindow(momentumCandleWindow(gated))).toBe(
      resolveCandleWindow(momentumCandleWindow(cfg(live))),
    );
    expect(resolveCandleWindow(momentumCandleWindow(cfg(live)))).toBe(999);
  });

  it('coerces an unparsed config and never throws on missing fields', () => {
    expect(momentumCandleWindow(cfg({ ema: { slow: '50' } }))).toBe(251);
    expect(momentumCandleWindow(cfg({}))).toBe(1);
  });
});
