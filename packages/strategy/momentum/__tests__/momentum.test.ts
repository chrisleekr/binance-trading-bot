import { describe, expect, it } from 'vitest';
import { Decimal } from '@app/money';
import {
  assertDeterministic,
  decOrNull,
  mergeConfig,
  POSITION_SCOPED_STATE_FIELDS,
  PROTECTIVE_STOP_BLOCKER_REASONS,
} from '@app/strategy-core';
import type {
  Candle,
  Decision,
  OpenOrder,
  ProfileSnapshot,
  SymbolInfo,
  TickInput,
} from '@app/strategy-core';

import {
  defaultMomentumConfig,
  initialMomentumState,
  momentum,
  momentumPositionAdapter,
  MomentumConfigSchema,
  MomentumOverrideConfigSchema,
  MomentumStateSchema,
  MOMENTUM_STATE_SCHEMA_VERSION,
  type MomentumBundle,
  type MomentumConfig,
  type MomentumState,
} from '../src/index.js';
import { choppiness } from '../src/ma-cluster.js';
import { computeEntryQuantity, computeExitQuantity, entryStopFloor } from '../src/quantity.js';
import {
  closingSellDecisions,
  evaluateProtectiveStopArm,
  findForeignRestingSell,
  findRestingProtectiveStop,
} from '../src/protective-stop.js';
import { weekendGapTarget } from '../src/weekend-gap.js';
import { protectiveStopClientOrderId } from '../src/client-order-id.js';
import { ENTRY_SIZING_SKIPS, resolveEntryBudget } from '../src/sizing.js';
import { resolveStopLevel } from '../src/stop-level.js';

const FILTERS: SymbolInfo['filters'] = {
  minNotional: '10',
  tickSize: '0.01',
  stepSize: '0.001',
  minQty: '0.001',
  maxQty: '100000',
  minPrice: '0.01',
  maxPrice: '1000000',
};

const SYMBOL_INFO: SymbolInfo = {
  symbol: 'BTCUSDT',
  baseAsset: 'BTC',
  quoteAsset: 'USDT',
  status: 'TRADING',
  filters: FILTERS,
};

const PROFILE: ProfileSnapshot = {
  id: 'p1',
  userId: 'u1',
  binanceMode: 'test',
  status: 'running',
  strategyVersion: '1.0.0',
};

const mkCandles = (closes: readonly string[], isClosed = true): Candle[] =>
  closes.map((c, i) => ({
    openTimeMs: i * 3_600_000,
    closeTimeMs: (i + 1) * 3_600_000,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: '1',
    isClosed,
  }));

const cfg = (over: Record<string, unknown> = {}): MomentumConfig =>
  MomentumConfigSchema.parse({
    candleInterval: '1h',
    entrySizing: { mode: 'fixed', amount: '140' },
    ema: { fast: 2, slow: 3 },
    trailingStopPct: '0.05',
    ...over,
  });

// Generous default quote balance so a fixed-amount entry is never clamped by
// free cash; percent-of-account / reserve-cap tests pass explicit balances and
// a deployed total to drive the sizing math.
const QUOTE_BALANCE = { asset: 'USDT', free: new Decimal('100000'), locked: new Decimal('0') };

interface InputOpts {
  readonly closes: readonly Candle[];
  readonly currentPrice: string;
  readonly state: MomentumState;
  readonly symbol?: string;
  readonly config?: MomentumConfig;
  readonly openOrders?: readonly OpenOrder[];
  readonly filters?: SymbolInfo['filters'];
  readonly balances?: Readonly<Record<string, { asset: string; free: Decimal; locked: Decimal }>>;
  // Defaults to a readable snapshot; a test drives the unreadable path (fail
  // open) by passing false, never by leaving `balances` empty.
  readonly readable?: boolean;
  readonly deployedQuoteAcrossProfiles?: string;
  readonly override?: MomentumBundle['override'];
  // The 1m window the worker feeds for every symbol regardless of
  // `candleInterval`. Only the profit trail reads it.
  readonly oneMinute?: readonly Candle[];
  readonly profileKv?: Readonly<Record<string, unknown>>;
}

const mkInput = (opts: InputOpts): TickInput<MomentumConfig, MomentumState, MomentumBundle> => ({
  clock: { nowMs: () => 0 },
  rng: { next: () => 0 },
  trigger: { kind: 'tick' },
  profile: PROFILE,
  config: opts.config ?? cfg(),
  state: opts.state,
  market: {
    symbol: opts.symbol ?? 'BTCUSDT',
    currentPrice: opts.currentPrice,
    candlesByInterval: {
      '1h': opts.closes,
      ...(opts.oneMinute === undefined ? {} : { '1m': opts.oneMinute }),
    },
    symbolInfo: opts.filters
      ? { ...SYMBOL_INFO, symbol: opts.symbol ?? 'BTCUSDT', filters: opts.filters }
      : { ...SYMBOL_INFO, symbol: opts.symbol ?? 'BTCUSDT' },
    indicatorsByInterval: {},
  },
  account: {
    balances: opts.balances ?? { USDT: QUOTE_BALANCE },
    readable: opts.readable ?? true,
    ...(opts.deployedQuoteAcrossProfiles !== undefined
      ? { deployedQuoteAcrossProfiles: opts.deployedQuoteAcrossProfiles }
      : {}),
  },
  openOrders: opts.openOrders ?? [],
  bundle: { override: opts.override ?? null },
  limits: { weightUsed1m: 0, weightLimit1m: 1200, headroomBps: 10_000 },
  ...(opts.profileKv === undefined ? {} : { profileKv: opts.profileKv }),
});

const flat = initialMomentumState;
const longState = (over: Partial<MomentumState> = {}): MomentumState => ({
  schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
  entryPrice: '100',
  highSinceEntry: '100',
  profitHigh: null,
  heldQuantity: '1',
  lastEntryCandleMs: null,
  ...over,
});

// Close series engineered for emaFast=2 / emaSlow=3 (need = 4 candles).
const CROSS_UP = ['12', '10', '8', '14']; // fast crosses above slow on the last candle
const CROSS_DOWN = ['8', '10', '12', '6']; // fast crosses below slow on the last candle
const FLAT_SERIES = ['10', '10', '10', '10']; // no cross either way
const BLOCKED_PROTECTIVE_STOP: NonNullable<MomentumState['protectiveStopBlocker']> = {
  reason: 'price-outside-exchange-band',
};

// Driven off the exported vocabulary, not a hand-copy. The core list is declared as a value precisely so a plugin suite covers whatever is on it today; filtering through the schema keeps the derived cases to the position-scoped fields this plugin actually declares.
const SCOPED_FIELDS = POSITION_SCOPED_STATE_FIELDS.filter((f) => f in MomentumStateSchema.shape);

// Close time of the last closed candle in those 4-bar series — the value `tick`
// stamps into `lastEntryCandleMs` and later compares against.
const LAST_CLOSE_MS = 4 * 3_600_000;

/**
 * Arm against the level the tick would have resolved from `high`. The arm takes a
 * resolved stop rather than a high-water mark, so the wrapper runs the SAME
 * resolver the tick does: the ATR, fixed-fallback and unusable-retrace cases
 * below keep exercising the real level math instead of a hand-written number.
 */
const armOut = (
  input: TickInput<MomentumConfig, MomentumState, MomentumBundle>,
  state: MomentumState,
  high: Decimal,
): ReturnType<typeof evaluateProtectiveStopArm> => {
  const entry = new Decimal(state.entryPrice ?? '0');
  const resting = findRestingProtectiveStop(
    input.openOrders,
    input.profile.id,
    input.market.symbol,
  );
  const previousStop =
    resting !== undefined && resting.trailingDelta === undefined
      ? decOrNull(resting.stopPrice)
      : null;
  const level = resolveStopLevel(
    input.config,
    entry,
    high,
    decOrNull(state.profitHigh),
    (input.market.candlesByInterval[input.config.candleInterval] ?? []).filter((c) => c.isClosed),
    {
      reference: input.market.currentPrice,
      band: input.market.symbolInfo.filters.percentPriceBySide,
    },
    previousStop,
    typeof state.profitTrailSinceMs === 'number' ? state.profitTrailSinceMs : null,
    state.breakEvenArmed === true,
  );
  // `floorClamped` comes from the same resolve, not a hand-written false: a clamp
  // widens the re-arm drift band, so passing false would exercise the operator
  // band on levels the tick would have clamped.
  return evaluateProtectiveStopArm(input, state, level, entry);
};

/**
 * The arm evaluator returns decisions AND (when it refuses) a blocker. Most cases
 * below assert only the decisions; the blocker cases call the evaluator directly.
 */
const armDecisions = (...args: Parameters<typeof armOut>): Decision[] => armOut(...args).decisions;

describe('momentum.tick — entry', () => {
  it('enters long on an EMA cross-up', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat() }),
    );
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { symbol: 'BTCUSDT', side: 'BUY', reason: 'entry' },
      params: { type: 'MARKET', quantity: '10.000' },
    });
    const d = out.decisions[0];
    if (d.type !== 'place-order') throw new Error('expected place-order');
    expect(d.intent.clientOrderId).toMatch(/^mo-[0-9a-f]{8}-e$/);
    expect(out.nextState).toEqual({
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: '14',
      highSinceEntry: '14',
      // Unarmed at entry by definition; seeded on the first held tick that sees
      // a bucket-end 1m close.
      profitHigh: null,
      heldQuantity: '10.000',
      // Stamped with the closing candle that carried the cross, so the same
      // cross cannot open a second position after this one closes.
      lastEntryCandleMs: CROSS_UP.length * 3_600_000,
      // No 1m window in this input, so the trail has no epoch to fold from.
      // Covered against a real window below.
      profitTrailSinceMs: null,
      // A fired entry clears any prior suppression breadcrumb.
      entryBlocker: null,
      protectiveStopBlocker: null,
      exitBlocker: null,
      nativeTrail: null,
      entryLayer: null,
    });
    expect(out.metrics).toEqual([{ name: 'momentum.entry', value: 1 }]);
  });

  // Coins with no cost basis (seeded from the wallet, or left after the operator deleted the basis) are a real holding. Buying on a fresh cross would double the exposure and overwrite heldQuantity with the new order alone, so the coins already held would drop out of tracking with no stop.
  it('refuses to enter while holding coins with no cost basis', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), heldQuantity: '3' },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'held-without-basis' } },
    ]);
    expect(out.nextState.heldQuantity).toBe('3');
    expect(out.nextState.entryBlocker?.reason).toBe('held-without-basis');
  });

  it('keeps an unparseable held quantity blocked, so a corrupt body cannot unlock a buy', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), heldQuantity: 'not-a-number' },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.entryBlocker?.reason).toBe('held-without-basis');
  });

  it('treats a zero held quantity as flat, so it still enters', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), heldQuantity: '0' },
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
    expect(out.nextState.entryBlocker).toBeNull();
  });

  // One entry per candle. The entry signal (cross-up, or fast above slow under `entryTrigger: 'trend'`) reads the last two CLOSED candles, so it stays true for the rest of the candle it fired on. A position stopped out inside that window leaves the state flat under a still-true signal; without the stamp the next tick buys straight back in at the price the stop just rejected, unbounded, reusing the filled order's clientOrderId.
  it('refuses a second entry on the candle it already entered on', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), lastEntryCandleMs: LAST_CLOSE_MS },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      {
        name: 'momentum.skip',
        value: 1,
        tags: { side: 'entry', reason: 'already-entered-this-candle' },
      },
    ]);
    expect(out.nextState.lastEntryCandleMs).toBe(LAST_CLOSE_MS);
    expect(out.nextState.entryBlocker?.reason).toBe('already-entered-this-candle');
  });

  // The guard sits ahead of the trend gate so a stale-cross attempt is not
  // mislabelled as a trend-filter veto. `period: 400` against a 4-candle window
  // makes the trend gate veto with `insufficient-history`, and the control case
  // proves it: same config, no stamp -> the trend reason surfaces. Without the
  // ordering, the operator's skip metric would name the wrong lever.
  it('reports the same-candle refusal ahead of the trend-filter veto', () => {
    const trendVeto = cfg({ trendFilter: { enabled: true, maType: 'sma', period: 400 } });

    const control = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: trendVeto,
      }),
    );
    expect(control.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'insufficient-history' } },
    ]);

    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), lastEntryCandleMs: LAST_CLOSE_MS },
        config: trendVeto,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      {
        name: 'momentum.skip',
        value: 1,
        tags: { side: 'entry', reason: 'already-entered-this-candle' },
      },
    ]);
  });

  // A state trigger stays true on every closed candle, so a candle that closed before the last exit (while the stopped position was still held) must not buy straight back in; the first candle to close at or after the exit may.
  it.each([
    ['refuses a candle that closed before the exit', LAST_CLOSE_MS + 1, false],
    ['allows the candle that closed at the exit instant', LAST_CLOSE_MS, true],
    ['allows a candle that closed after the exit', LAST_CLOSE_MS - 1, true],
  ])('trend trigger: %s', (_name, lastExitMs, enters) => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: { ...flat(), lastExitMs },
        config: cfg({ entryTrigger: 'trend' }),
      }),
    );
    if (enters) {
      expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    } else {
      expect(out.decisions).toEqual([{ type: 'noop' }]);
      expect(out.nextState.entryBlocker?.reason).toBe('already-entered-this-candle');
    }
  });

  it('allows the entry once a later candle carries the cross', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        // Stamped by an entry on an EARLIER candle: this cross is a fresh one.
        state: { ...flat(), lastEntryCandleMs: LAST_CLOSE_MS - 3_600_000 },
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(out.nextState.lastEntryCandleMs).toBe(LAST_CLOSE_MS);
  });

  // A row written before the stamp existed reaches the pure tick unparsed, so the
  // key is absent rather than null. Absent must fail OPEN — block nothing, then
  // stamp — or deploying the guard would freeze every live momentum profile.
  it('enters when the stamp is absent (state written before the field existed)', () => {
    const { lastEntryCandleMs: _omitted, ...legacy } = flat();
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: legacy as MomentumState,
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(out.nextState.lastEntryCandleMs).toBe(LAST_CLOSE_MS);
  });

  it('ignores a forming (unclosed) trailing candle when detecting the cross', () => {
    const closes = [...mkCandles(CROSS_UP), ...mkCandles(['999'], false)];
    const out = momentum.tick(mkInput({ closes, currentPrice: '14', state: flat() }));
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('holds flat when there is no entry signal', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(FLAT_SERIES), currentPrice: '10', state: flat() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState).toEqual(flat());
    expect(out.logs).toContainEqual({
      level: 'debug',
      message: 'momentum: flat, no entry signal',
      context: {
        symbol: 'BTCUSDT',
        fastEma: '10',
        slowEma: '10',
        entryThreshold: '10',
        fastVsThresholdPercent: '0.00',
        waitingFor: 'cross-up',
      },
    });
  });

  it('says a coin already above its threshold must fall back before it can cross up again', () => {
    // fast(2) = 10.5 and slow(3) = 10 on both the previous and the current window ordering, so no cross fires while the fast line sits 5% above the threshold.
    const out = momentum.tick(
      mkInput({ closes: mkCandles(['8', '9', '10', '11']), currentPrice: '11', state: flat() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs).toContainEqual({
      level: 'debug',
      message: 'momentum: flat, no entry signal',
      context: {
        symbol: 'BTCUSDT',
        fastEma: '10.5',
        slowEma: '10',
        entryThreshold: '10',
        fastVsThresholdPercent: '5.00',
        waitingFor: 'fall-back-then-cross-up',
      },
    });
  });

  // The cross-only trigger never fires on a symbol discovery admitted after its cross; `trend` enters on the same series the test above holds on.
  it('enters a coin already above its threshold when entryTrigger is trend', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['8', '9', '10', '11']),
        currentPrice: '11',
        state: flat(),
        config: cfg({ entryTrigger: 'trend' }),
      }),
    );
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.nextState.lastEntryCandleMs).toBe(LAST_CLOSE_MS);
    expect(out.logs[0]?.message).toBe('momentum: entry with fast EMA above slow');
  });

  it('holds under entryTrigger trend while the fast EMA is not above the threshold', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '10',
        state: flat(),
        config: cfg({ entryTrigger: 'trend' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'cross-up' });
  });

  // Under `trend` the signal stays true for the whole trend, so the one-entry-per-candle stamp is the only thing between a same-candle stop-out and an immediate re-buy.
  it('refuses a second trend entry on the candle it already entered on', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['8', '9', '10', '11']),
        currentPrice: '11',
        state: { ...flat(), lastEntryCandleMs: LAST_CLOSE_MS },
        config: cfg({ entryTrigger: 'trend' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.entryBlocker?.reason).toBe('already-entered-this-candle');
  });

  // The trend filter still vetoes a `trend` entry: the state-based signal must not bypass the below-trend sit-out.
  it('suppresses a trend entry while price is below the trend line', () => {
    // sma(3) of [9,10,11] = 10; live price 9 is below it.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['8', '9', '10', '11']),
        currentPrice: '9',
        state: flat(),
        config: cfg({
          entryTrigger: 'trend',
          trendFilter: { enabled: true, maType: 'sma', period: 3 },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'below-trend' } },
    ]);
    expect(out.nextState.entryBlocker?.reason).toBe('below-trend');
  });

  // `trend` reads fast against the margin band, not bare slow, so a fast EMA above slow but inside the band does not enter.
  it('holds under entryTrigger trend while fast is above slow but inside the entry margin', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['8', '9', '10', '11']),
        currentPrice: '11',
        state: flat(),
        config: cfg({ entryTrigger: 'trend', entryMarginPct: '0.5' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'cross-up' });
  });

  it('accepts entryTrigger in the config schema and rejects an unknown value', () => {
    expect(MomentumConfigSchema.safeParse(cfg({ entryTrigger: 'trend' })).success).toBe(true);
    expect(MomentumConfigSchema.safeParse(cfg({ entryTrigger: 'breakout' })).success).toBe(true);
    expect(MomentumConfigSchema.safeParse(cfg({ entryTrigger: 'impulse' })).success).toBe(true);
    expect(MomentumConfigSchema.safeParse(cfg({ entryTrigger: 'maCluster' })).success).toBe(true);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), maCluster: { maxSpread: '1' } }).success,
    ).toBe(false);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), maCluster: { maxChoppiness: '101' } }).success,
    ).toBe(false);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), maCluster: { maxChoppiness: '50' } }).success,
    ).toBe(true);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), maCluster: { confirmBreak: 'yes' } }).success,
    ).toBe(false);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), impulse: { volumeMultiple: '0' } }).success,
    ).toBe(false);
    expect(MomentumConfigSchema.safeParse({ ...cfg(), entryTrigger: 'pullback' }).success).toBe(
      false,
    );
  });

  // A flat 1-wide series (ATR 1, volume 1) and then a surge candle: 4x volume, body +2.1 ATR.
  const impulseCandles = (judgedVolume: string): Candle[] => [
    ...mkCandles(Array.from({ length: 15 }, () => '10')).map((c) => ({
      ...c,
      high: '10.5',
      low: '9.5',
    })),
    {
      openTimeMs: 15 * 3_600_000,
      closeTimeMs: 16 * 3_600_000,
      open: '10',
      high: '12.1',
      low: '10',
      close: '12.1',
      volume: judgedVolume,
      isClosed: true,
    },
  ];
  const impulseCfg = cfg({
    entryTrigger: 'impulse',
    impulse: { volumeLookback: 3, volumeMultiple: '3', riseAtrMultiple: '2' },
  });

  it('enters under entryTrigger impulse on a heavy-volume up candle', () => {
    const out = momentum.tick(
      mkInput({
        closes: impulseCandles('4'),
        currentPrice: '12.1',
        state: flat(),
        config: impulseCfg,
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.nextState.lastEntryCandleMs).toBe(16 * 3_600_000);
    expect(out.logs[0]?.message).toBe('momentum: entry on impulse candle');
  });

  it('holds under entryTrigger impulse and reports how far the last candle was from qualifying', () => {
    const out = momentum.tick(
      mkInput({
        closes: impulseCandles('3'),
        currentPrice: '12.1',
        state: flat(),
        config: impulseCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: flat, no impulse');
    expect(out.logs[0]?.context).toMatchObject({
      volumeRatio: '3.00',
      bodyAtr: '2.10',
      trendGate: 'pass',
      waitingFor: 'heavy-volume-up-candle',
    });
  });

  it('reports impulse-history while the window is shorter than the trigger reads', () => {
    const out = momentum.tick(
      mkInput({
        closes: impulseCandles('4').slice(-5),
        currentPrice: '12.1',
        state: flat(),
        config: impulseCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      volumeRatio: null,
      bodyAtr: null,
      waitingFor: 'impulse-history',
    });
  });

  // 400 flat candles at 100, then 20 that fall 1 each except every fourth, which bounces 0.4: CHOP 10.5, RSI 13.4, close 12.7% under the 400-candle average, so every leg clears its default.
  const exhaustionCandles = (): Candle[] => {
    const out = mkCandles(Array.from({ length: 400 }, () => '100')).map((c) => ({
      ...c,
      high: '100.5',
      low: '99.5',
    }));
    let prev = 100;
    for (let k = 0; k < 20; k++) {
      const next = k % 4 === 3 ? prev + 0.4 : prev - 1;
      out.push({
        openTimeMs: (400 + k) * 3_600_000,
        closeTimeMs: (401 + k) * 3_600_000,
        open: String(prev),
        high: String(Math.max(prev, next)),
        low: String(Math.min(prev, next)),
        close: String(next),
        volume: '1',
        isClosed: true,
      });
      prev = next;
    }
    return out;
  };

  it('enters under entryTrigger exhaustion on a one-way oversold slide under the long average', () => {
    const out = momentum.tick(
      mkInput({
        closes: exhaustionCandles(),
        currentPrice: '86',
        state: flat(),
        config: cfg({ entryTrigger: 'exhaustion' }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.nextState.lastEntryCandleMs).toBe(420 * 3_600_000);
    expect(out.logs[0]?.message).toBe('momentum: entry on exhausted sell-off');
  });

  it('holds under entryTrigger exhaustion and reports each leg of the reading', () => {
    const out = momentum.tick(
      mkInput({
        closes: exhaustionCandles(),
        currentPrice: '86',
        state: flat(),
        config: cfg({ entryTrigger: 'exhaustion', exhaustion: { maxRsi: '10' } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: flat, no exhaustion');
    expect(out.logs[0]?.context).toMatchObject({
      choppiness: '10.5',
      belowAveragePercent: '12.68',
      rsi: '13.4',
      trendGate: 'pass',
      waitingFor: 'one-way-oversold-slide',
    });
  });

  it('reports exhaustion-history while the window is shorter than the trigger reads', () => {
    const out = momentum.tick(
      mkInput({
        closes: exhaustionCandles().slice(-400),
        currentPrice: '86',
        state: flat(),
        config: cfg({ entryTrigger: 'exhaustion' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      choppiness: null,
      belowAveragePercent: null,
      rsi: null,
      waitingFor: 'exhaustion-history',
    });
  });

  // The trigger buys under the trend line, so an enabled above-side filter must still refuse it: the probation profile runs with the filter off.
  it('lets the trend filter veto an exhaustion entry', () => {
    const out = momentum.tick(
      mkInput({
        closes: exhaustionCandles(),
        currentPrice: '86',
        state: flat(),
        config: cfg({
          entryTrigger: 'exhaustion',
          trendFilter: { enabled: true, period: 400, side: 'above' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'below-trend' } },
    ]);
  });

  it('accepts entryTrigger exhaustion and rejects an exhaustion leaf out of range', () => {
    expect(MomentumConfigSchema.safeParse(cfg({ entryTrigger: 'exhaustion' })).success).toBe(true);
    for (const bad of [{ maxRsi: '0' }, { maxChoppiness: '101' }, { minBelowAverage: '1' }])
      expect(MomentumConfigSchema.safeParse({ ...cfg(), exhaustion: bad }).success).toBe(false);
  });

  // Five up candles to 110 on volume 1, a 14-candle slide on volume 0.1, then one up candle to 97 on volume 10: OBV 13.6 beats its prior 5 while the close sits under 110, in a one-way market.
  const obvLeadCandles = (): Candle[] => {
    const closes = [
      100,
      102,
      104,
      106,
      108,
      110,
      ...Array.from({ length: 14 }, (_, k) => 109 - k),
      97,
    ];
    const vols = [1, 1, 1, 1, 1, 1, ...Array.from({ length: 14 }, () => 0.1), 10];
    return closes.map((c, i) => {
      const p = closes[i - 1] ?? c;
      return {
        openTimeMs: i * 3_600_000,
        closeTimeMs: (i + 1) * 3_600_000,
        open: String(p),
        high: String(Math.max(p, c)),
        low: String(Math.min(p, c)),
        close: String(c),
        volume: String(vols[i]),
        isClosed: true,
      };
    });
  };
  const obvCfg = (over: Record<string, unknown> = {}) =>
    cfg({ entryTrigger: 'obvLead', obvLead: { lookback: 20, ...over } });

  it('enters under entryTrigger obvLead when OBV leads price to a new high', () => {
    const out = momentum.tick(
      mkInput({ closes: obvLeadCandles(), currentPrice: '97', state: flat(), config: obvCfg() }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.logs[0]?.message).toBe('momentum: entry on OBV leading price');
  });

  it('holds under entryTrigger obvLead and names the first leg short of firing', () => {
    const at = (candles: Candle[], over: Record<string, unknown> = {}) =>
      momentum.tick(
        mkInput({ closes: candles, currentPrice: '97', state: flat(), config: obvCfg(over) }),
      );
    const weak = obvLeadCandles().map((c, i) => (i === 20 ? { ...c, volume: '1' } : c));
    const broke = obvLeadCandles().map((c, i) =>
      i === 20 ? { ...c, close: '111', high: '111' } : c,
    );
    const chop = at(obvLeadCandles(), { maxChoppiness: '1' });
    expect(at(weak).decisions).toEqual([{ type: 'noop' }]);
    expect(at(weak).logs[0]?.message).toBe('momentum: flat, no OBV lead');
    expect(at(weak).logs[0]?.context).toMatchObject({
      obvNewHigh: false,
      waitingFor: 'obv-new-high',
    });
    expect(at(broke).logs[0]?.context).toMatchObject({
      obvNewHigh: true,
      waitingFor: 'price-already-at-high',
    });
    expect(chop.logs[0]?.context).toMatchObject({
      obvNewHigh: true,
      priceToHighPercent: '13.40',
      trendGate: 'pass',
      waitingFor: 'less-choppy-market',
    });
  });

  it('reports obv-lead-history while the window is shorter than the trigger reads', () => {
    const out = momentum.tick(
      mkInput({
        closes: obvLeadCandles().slice(1),
        currentPrice: '97',
        state: flat(),
        config: obvCfg(),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      obvNewHigh: null,
      priceToHighPercent: null,
      choppiness: null,
      waitingFor: 'obv-lead-history',
    });
  });

  it('accepts entryTrigger obvLead and rejects an obvLead leaf out of range', () => {
    expect(MomentumConfigSchema.safeParse(obvCfg()).success).toBe(true);
    expect(MomentumConfigSchema.parse(cfg({ obvLead: {} })).obvLead).toEqual({
      lookback: 168,
      maxChoppiness: '50',
    });
    for (const bad of [
      { lookback: 13 },
      { lookback: 1.5 },
      { maxChoppiness: '0' },
      { maxChoppiness: '101' },
    ])
      expect(MomentumConfigSchema.safeParse({ ...cfg(), obvLead: bad }).success).toBe(false);
  });

  // Six closes with a 5-close fit: each series isolates one leg of the trend quality rule (R-squared above 0.9, rising, close above the fitted line, previous fit not already straight and rising).
  const tqCfg = (over: Record<string, unknown> = {}) =>
    cfg({ entryTrigger: 'trendQuality', trendQuality: { lookback: 5, ...over } });
  const tqTick = (closes: readonly string[], over: Record<string, unknown> = {}) =>
    momentum.tick(
      mkInput({
        closes: mkCandles(closes),
        currentPrice: '106',
        state: flat(),
        config: tqCfg(over),
      }),
    );
  const TQ_FIRE = ['100', '99', '100', '101', '103', '106'];

  it('enters under entryTrigger trendQuality on a fresh straight climb above its line', () => {
    const out = tqTick(TQ_FIRE);
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.logs[0]?.message).toBe('momentum: entry on a fresh straight rising trend');
  });

  it('holds under entryTrigger trendQuality and names the binding leg', () => {
    const ragged = tqTick(['100', '98', '101', '104', '102', '99']);
    const belowLine = tqTick(['100', '97', '99', '102', '105', '105']);
    const stale = tqTick(['100', '101', '102', '103', '105', '108']);
    const strict = tqTick(TQ_FIRE, { minRSquared: '0.95' });
    for (const out of [ragged, belowLine, stale, strict])
      expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(ragged.logs[0]?.message).toBe('momentum: flat, no trend quality');
    expect(ragged.logs[0]?.context).toMatchObject({ waitingFor: 'straight-rising-trend' });
    expect(strict.logs[0]?.context).toMatchObject({ waitingFor: 'straight-rising-trend' });
    expect(belowLine.logs[0]?.context).toMatchObject({
      rSquared: '0.945',
      aboveLinePercent: '-1.01',
      previousArmed: false,
      trendGate: 'pass',
      waitingFor: 'close-above-trend-line',
    });
    expect(stale.logs[0]?.context).toMatchObject({
      previousArmed: true,
      waitingFor: 'fresh-trend',
    });
  });

  it('reports trend-quality-history while the window is shorter than the trigger reads', () => {
    const out = tqTick(TQ_FIRE.slice(1));
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      rSquared: null,
      slopePercentPerCandle: null,
      aboveLinePercent: null,
      previousArmed: null,
      waitingFor: 'trend-quality-history',
    });
  });

  it('accepts entryTrigger trendQuality and rejects a trendQuality leaf out of range', () => {
    expect(MomentumConfigSchema.safeParse(tqCfg()).success).toBe(true);
    expect(MomentumConfigSchema.parse(cfg({ trendQuality: {} })).trendQuality).toEqual({
      lookback: 48,
      minRSquared: '0.9',
    });
    for (const bad of [
      { lookback: 2 },
      { lookback: 1.5 },
      { minRSquared: '0' },
      { minRSquared: '1' },
    ])
      expect(MomentumConfigSchema.safeParse({ ...cfg(), trendQuality: bad }).success).toBe(false);
  });

  // CROSS_UP closes 12, 10, 8, 14 score below 1 over 3 returns, so a sibling published at 5 on the same candle outranks it.
  const rsCfg = (over: Record<string, unknown> = {}) =>
    cfg({ relativeStrength: { enabled: true, lookbackBars: 3, topK: 1 }, ...over });
  const rsKey = (s: string): string => `momentum:relative-strength:${s}`;
  const stronger = {
    [rsKey('ETHUSDT')]: { score: '5', candleCloseMs: 4 * 3_600_000, lookbackBars: 3 },
  };

  it('refuses an entry while another coin in the profile ranks above it, and still publishes its own score', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rsCfg(),
        profileKv: stronger,
      }),
    );
    expect(out.decisions[1]).toEqual({ type: 'noop' });
    expect(out.decisions[0]).toMatchObject({
      type: 'set-kv',
      key: rsKey('BTCUSDT'),
      value: { candleCloseMs: 4 * 3_600_000, lookbackBars: 3 },
    });
    expect(out.decisions).toHaveLength(2);
    expect(out.nextState.entryBlocker).toEqual({ reason: 'relative-strength' });
    expect(out.logs[0]?.context).toMatchObject({ gate: 'relative-strength', rank: 1, siblings: 1 });
  });

  it('refuses while the window is too short to score the coin, with no score in the trace', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rsCfg({ relativeStrength: { enabled: true, lookbackBars: 10, topK: 1 } }),
      }),
    );
    expect(out.nextState.entryBlocker).toEqual({
      reason: 'relative-strength-insufficient-history',
    });
    expect(out.logs[0]?.context).toMatchObject({ score: null });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('enters when the coin ranks within topK', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rsCfg({ relativeStrength: { enabled: true, lookbackBars: 3, topK: 2 } }),
        profileKv: stronger,
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'set-kv', key: rsKey('BTCUSDT') });
    expect(out.decisions[1]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
  });

  // A per-symbol gate that refuses first must report itself, not the cross-symbol rank.
  it('reports a trend-filter refusal ahead of the relative-strength gate', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rsCfg({ trendFilter: { enabled: true, period: 4, side: 'below' } }),
        profileKv: stronger,
      }),
    );
    expect(out.nextState.entryBlocker?.reason).toBe('above-trend');
  });

  it('keeps publishing while a position is held, so siblings still rank against it', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '100',
        state: longState(),
        config: rsCfg(),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'set-kv', key: rsKey('BTCUSDT') });
  });

  it('leaves the decisions untouched while the gate is off', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        profileKv: stronger,
      }),
    );
    expect(out.decisions.map((d) => d.type)).toEqual(['place-order']);
  });

  it('asks the worker for the profile store only while the gate is on', () => {
    expect(momentum.needsProfileKvFor?.(rsCfg())).toBe(true);
    expect(momentum.needsProfileKvFor?.(cfg())).toBe(false);
    expect(momentum.capabilities.needsProfileKv).toBeUndefined();
  });

  // 200 flat closes at 10 bunch every average at 10; the judged 10.05 crosses the top (the 20-candle average, 10.0025).
  const clusterCandles = (tail: readonly string[]): Candle[] =>
    mkCandles([...Array.from({ length: 201 - tail.length }, () => '10'), ...tail]);
  const clusterCfg = cfg({ entryTrigger: 'maCluster' });

  it('enters under entryTrigger maCluster on the close that breaks above the bunched averages', () => {
    const out = momentum.tick(
      mkInput({
        closes: clusterCandles(['10.05']),
        currentPrice: '10.05',
        state: flat(),
        config: clusterCfg,
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.logs[0]?.message).toBe('momentum: entry on break above bunched averages');
  });

  it('holds under entryTrigger maCluster and reports the cluster top, spread and rise needed', () => {
    const out = momentum.tick(
      mkInput({
        closes: clusterCandles(['10.05', '10.06']),
        currentPrice: '10.06',
        state: flat(),
        config: clusterCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: flat, no MA cluster break');
    expect(out.logs[0]?.context).toMatchObject({
      clusterTop: '10.0055',
      clusterSpreadPercent: '0.05',
      riseToClusterTopPercent: '-0.54',
      choppiness: '0.0',
      trendGate: 'pass',
      waitingFor: 'fall-back-then-close-above-cluster',
    });
  });

  // 200 flat closes at 10 and the break to 10.05; under confirmBreak the buy waits for the candle after it.
  const confirmCfg = cfg({ entryTrigger: 'maCluster', maCluster: { confirmBreak: true } });
  const confirmCandles = (tail: readonly string[]): Candle[] =>
    mkCandles([...Array.from({ length: 200 }, () => '10'), '10.05', ...tail]);

  it('holds the break candle under confirmBreak and names the wait', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles([...Array.from({ length: 201 }, () => '10'), '10.05']),
        currentPrice: '10.05',
        state: flat(),
        config: confirmCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'next-close-above-cluster' });
  });

  it('enters under confirmBreak when the candle after the break also closes above the top', () => {
    const out = momentum.tick(
      mkInput({
        closes: confirmCandles(['10.06']),
        currentPrice: '10.06',
        state: flat(),
        config: confirmCfg,
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
  });

  it('skips a break under confirmBreak when the next close falls back into the cluster', () => {
    const out = momentum.tick(
      mkInput({
        closes: confirmCandles(['10']),
        currentPrice: '10',
        state: flat(),
        config: confirmCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'close-above-bunched-averages' });
  });

  it('waits for a close above the cluster while the averages are bunched and price is under the top', () => {
    const out = momentum.tick(
      mkInput({
        closes: clusterCandles(['9.99']),
        currentPrice: '9.99',
        state: flat(),
        config: clusterCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'close-above-bunched-averages' });
  });

  // 100 closes at 10 then 101 at 11 put the 20-candle average at 11 and the 200-candle one near 10.5: about 4.5% apart, wider than the 1% limit, even though the last close sits above the top.
  it('waits for the averages to bunch while they are spread wider than maxSpread', () => {
    const wide = mkCandles([
      ...Array.from({ length: 100 }, () => '10'),
      ...Array.from({ length: 100 }, () => '11'),
      '11.2',
    ]);
    const out = momentum.tick(
      mkInput({ closes: wide, currentPrice: '11.2', state: flat(), config: clusterCfg }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'averages-to-bunch' });
  });

  // A 9.99/10.01 swing before the break keeps the averages bunched but reads 62.2 on the Choppiness Index, above the 50 ceiling.
  it('holds a choppy MA cluster break under maxChoppiness and names the gate', () => {
    const zigzag = [...Array.from({ length: 13 }, (_, k) => (k % 2 ? '10.01' : '9.99')), '10.05'];
    const out = momentum.tick(
      mkInput({
        closes: clusterCandles(zigzag),
        currentPrice: '10.05',
        state: flat(),
        config: cfg({
          entryTrigger: 'maCluster',
          maCluster: { maxSpread: '0.01', maxChoppiness: '50' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      choppiness: '62.2',
      waitingFor: 'less-choppy-market',
    });
  });

  // Closes flat at 10 with a 0.02 swing every hour, then a break to 10.05 whose 0.05 true range lifts the ATR above all 480 before it.
  it('holds a volatile MA cluster break under maxAtrPercentile and names the gate', () => {
    const calm = [
      ...mkCandles(Array.from({ length: 494 }, () => '10')).map((c) => ({
        ...c,
        high: '10.01',
        low: '9.99',
      })),
      ...mkCandles(['10.05']).map((c) => ({
        ...c,
        openTimeMs: 494 * 3_600_000,
        closeTimeMs: 495 * 3_600_000,
      })),
    ];
    const out = momentum.tick(
      mkInput({
        closes: calm,
        currentPrice: '10.05',
        state: flat(),
        config: cfg({
          entryTrigger: 'maCluster',
          maCluster: { maxSpread: '0.01', maxAtrPercentile: '0.4' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      atrPercentile: '1.00',
      waitingFor: 'calmer-market',
    });
  });

  it('reports ma-cluster-history while the window is shorter than the trigger reads', () => {
    const out = momentum.tick(
      mkInput({
        closes: clusterCandles(['10.05']).slice(-200),
        currentPrice: '10.05',
        state: flat(),
        config: clusterCfg,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      clusterTop: null,
      clusterSpreadPercent: null,
      riseToClusterTopPercent: null,
      choppiness: null,
      waitingFor: 'ma-cluster-history',
    });
  });

  // The trend filter still gates an impulse entry; this pins that the trigger does not bypass it.
  it('lets the trend filter veto an impulse entry', () => {
    const out = momentum.tick(
      mkInput({
        closes: impulseCandles('4'),
        currentPrice: '12.1',
        state: flat(),
        config: cfg({
          entryTrigger: 'impulse',
          impulse: { volumeLookback: 3 },
          trendFilter: { enabled: true, period: 5, side: 'below' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: entry suppressed by trend filter');
  });

  // The range must fit the hard window with the judged candle on top, or it could never fill and every entry would be suppressed.
  it('bounds breakoutLookback so lookback + 1 candles fit the candle window', () => {
    const parse = (breakoutLookback: number) =>
      MomentumConfigSchema.safeParse({ ...cfg(), breakoutLookback }).success;
    expect(parse(998)).toBe(true);
    expect(parse(999)).toBe(false);
    expect(parse(1)).toBe(false);
  });

  it('enters under entryTrigger breakout when the last close clears the lookback high', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '12', '11', '11', '13']),
        currentPrice: '13',
        state: flat(),
        config: cfg({ entryTrigger: 'breakout', breakoutLookback: 3 }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    // Five one-hour candles: the judged candle closes at the end of hour five.
    expect(out.nextState.lastEntryCandleMs).toBe(5 * 3_600_000);
    expect(out.logs[0]?.message).toBe('momentum: entry on breakout above the lookback high');
  });

  it('holds under entryTrigger breakout when the close only matches the lookback high', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '12', '11', '11', '12']),
        currentPrice: '12',
        state: flat(),
        config: cfg({ entryTrigger: 'breakout', breakoutLookback: 3 }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      breakoutLevel: '12',
      riseToBreakoutPercent: '0.00',
      trendGate: 'pass',
      waitingFor: 'close-above-breakout-level',
    });
  });

  // The rise is measured from the last closed candle, not the live price: a close of 10 under a level of 12 needs +20%.
  it('reports the rise the last close needs to reach the breakout level', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '12', '11', '11', '10']),
        currentPrice: '11',
        state: flat(),
        config: cfg({ entryTrigger: 'breakout', breakoutLookback: 3 }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      breakoutLevel: '12',
      riseToBreakoutPercent: '20.00',
    });
  });

  // Pins the range boundary: the candle just outside the lookback must not count, the one just inside must.
  it('measures the breakout range over exactly the lookback candles before the last one', () => {
    const tickWith = (breakoutLookback: number) =>
      momentum.tick(
        mkInput({
          closes: mkCandles(['20', '10', '11', '12', '13']),
          currentPrice: '13',
          state: flat(),
          config: cfg({ entryTrigger: 'breakout', breakoutLookback }),
        }),
      );
    expect(tickWith(3).decisions[0]).toMatchObject({ type: 'place-order' });
    expect(tickWith(4).decisions).toEqual([{ type: 'noop' }]);
  });

  it('reports breakout-history while the window is shorter than the lookback range', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '11', '12', '13']),
        currentPrice: '13',
        state: flat(),
        config: cfg({ entryTrigger: 'breakout', breakoutLookback: 10 }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      breakoutLevel: null,
      riseToBreakoutPercent: null,
      waitingFor: 'breakout-history',
    });
  });

  it('clears a stale protective-stop blocker while flat with no entry signal', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '10',
        state: { ...flat(), protectiveStopBlocker: BLOCKED_PROTECTIVE_STOP },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toBeNull();
  });

  it('skips the entry with a typed reason when the budget cannot meet minNotional', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entrySizing: { mode: 'fixed', amount: '5' } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'min-notional' } },
    ]);
    expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'min-notional' } });
    expect(out.nextState.entryBlocker?.reason).toBe('min-notional');
  });

  it('skips the entry when the rounded quantity falls below minQty', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entrySizing: { mode: 'fixed', amount: '0.005' } }),
      }),
    );
    expect(out.metrics[0]?.tags).toEqual({ side: 'entry', reason: 'min-qty' });
    expect(out.nextState.entryBlocker?.reason).toBe('min-qty');
  });

  it('refuses an entry whose stop could not be sold with entry-below-stop-notional', () => {
    const zecFilters = {
      ...FILTERS,
      minNotional: '0.0001',
      stepSize: '0.001',
      minQty: '0.001',
      tickSize: '0.000001',
    };
    const out = momentum.tick(
      mkInput({
        symbol: 'ZECBTC',
        filters: zecFilters,
        closes: mkCandles(CROSS_UP),
        currentPrice: '0.0118',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '0.00012' },
          trailingStopPct: '0.1',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
      }),
    );

    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.entryBlocker?.reason).toBe('entry-below-stop-notional');
    expect(out.metrics).toEqual([
      {
        name: 'momentum.skip',
        value: 1,
        tags: { side: 'entry', reason: 'entry-below-stop-notional' },
      },
    ]);
    expect(out.logs).toEqual([
      {
        level: 'warn',
        message: 'momentum: entry skipped',
        context: { reason: 'entry-below-stop-notional', symbol: 'ZECBTC' },
      },
    ]);
  });

  it('places an entry whose quantity meets the stop floor unchanged', () => {
    const zecFilters = {
      ...FILTERS,
      minNotional: '0.0001',
      stepSize: '0.001',
      minQty: '0.001',
      tickSize: '0.000001',
    };
    const out = momentum.tick(
      mkInput({
        symbol: 'ZECBTC',
        filters: zecFilters,
        closes: mkCandles(CROSS_UP),
        currentPrice: '0.0118',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '0.0001298' },
          trailingStopPct: '0.1',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
      }),
    );

    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { symbol: 'ZECBTC', side: 'BUY', reason: 'entry' },
      params: { type: 'MARKET', quantity: '0.011' },
    });
  });

  it('records an invalid-filters blocker when a cross-up entry hits malformed symbol filters', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        filters: { ...FILTERS, stepSize: 'abc' },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics[0]?.tags).toEqual({ side: 'entry', reason: 'invalid-filters' });
    expect(out.nextState.entryBlocker?.reason).toBe('invalid-filters');
  });

  it('records an invalid-filters blocker when a flat entry has a malformed market price', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: 'abc',
        state: flat(),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics[0]?.tags).toEqual({ side: 'entry', reason: 'invalid-filters' });
    expect(out.nextState.entryBlocker?.reason).toBe('invalid-filters');
  });

  it('sizes a percent-of-account entry off total equity (cash + deployed)', () => {
    // equity = free 500 + locked 0 + deployed 500 = 1000; 10% = 100 spend.
    // 100 / 14 = 7.142857 floored to stepSize 0.001 = 7.142.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entrySizing: { mode: 'percentOfAccount', percent: '0.1' } }),
        balances: { USDT: { asset: 'USDT', free: new Decimal('500'), locked: new Decimal('0') } },
        deployedQuoteAcrossProfiles: '500',
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      params: { type: 'MARKET', quantity: '7.142' },
    });
  });

  it('clamps a percent-of-account entry to available free cash', () => {
    // equity 1000 -> 50% desired = 500, but only 30 free cash -> spend 30 less the
    // 0.5% fill cushion = 29.85. 29.85 / 14 = 2.132142 floored = 2.132.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entrySizing: { mode: 'percentOfAccount', percent: '0.5' } }),
        balances: { USDT: { asset: 'USDT', free: new Decimal('30'), locked: new Decimal('0') } },
        deployedQuoteAcrossProfiles: '970',
      }),
    );
    expect(out.decisions[0]).toMatchObject({ params: { quantity: '2.132' } });
  });

  it('downsizes a fixed entry to fit the reserve cap headroom', () => {
    // equity = free 1000 + deployed 900 = 1900; cap 50% = 950; headroom = 50.
    // desired 140 -> clamped to 50; 50 / 14 = 3.571428 floored = 3.571.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '140' },
          accountCap: { mode: 'percentOfAccount', percent: '0.5' },
        }),
        balances: { USDT: { asset: 'USDT', free: new Decimal('1000'), locked: new Decimal('0') } },
        deployedQuoteAcrossProfiles: '900',
      }),
    );
    expect(out.decisions[0]).toMatchObject({ params: { quantity: '3.571' } });
  });

  it('holds with a cap-reached reason when already at/over the reserve cap', () => {
    // equity 1000; cap 50% = 500; deployed 900 > 500 -> no headroom.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '140' },
          accountCap: { mode: 'percentOfAccount', percent: '0.5' },
        }),
        balances: { USDT: { asset: 'USDT', free: new Decimal('100'), locked: new Decimal('0') } },
        deployedQuoteAcrossProfiles: '900',
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'cap-reached' } },
    ]);
    expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'cap-reached' } });
    expect(out.nextState.entryBlocker?.reason).toBe('cap-reached');
  });

  it('holds with a risk-sizing-unavailable reason when the stop distance cannot be resolved', () => {
    // Risk sizing on with the volatility-scaled stop: ATR(14) needs 15 candles and CROSS_UP has 4, so there is no stop distance to divide the equity risk by yet. Sizing off the fixed percent instead would quote a per-trade loss the resting ATR stop will not match, so the entry is held.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '140' },
          atrTrailingStop: { enabled: true, period: 14 },
          riskSizing: { enabled: true, riskPct: '0.01' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      {
        name: 'momentum.skip',
        value: 1,
        tags: { side: 'entry', reason: 'risk-sizing-unavailable' },
      },
    ]);
    expect(out.nextState).toEqual({
      ...flat(),
      entryBlocker: { reason: 'risk-sizing-unavailable' },
    });
  });

  it('funds a risk-capped entry off this tick’s own price and closed window', () => {
    // The preceding case only proves the cap can REFUSE, and it refuses on a window too short
    // to measure — so it stays green even if the tick handed the cap an empty window or the
    // wrong price. The tick is the side that spends money, so both inputs need pinning here.
    // An empty window turns every ATR-mode entry into a permanent hold: fail-closed, but the
    // feature never funds a trade. A price above the real one is worse and fails OPEN, because
    // the distance is `multiple x ATR / price`: a higher price yields a SMALLER distance and
    // therefore a LARGER budget, an order sized past what `riskPct` permits and unrecoverable
    // once filled.
    // ATR(2) over CROSS_UP is exactly 4 (true ranges 2, 2, 6 under Wilder smoothing), so the
    // stop sits `3 x 4 / 14` of the price below entry and the cap binds well under the 140
    // fixed amount on 1000 of equity.
    const riskCfg = (enabled: boolean): MomentumConfig =>
      cfg({
        entrySizing: { mode: 'fixed', amount: '140' },
        atrTrailingStop: { enabled: true, period: 2, multiple: '3' },
        riskSizing: { enabled, riskPct: '0.01' },
      });
    const riskFilters = { ...FILTERS, minNotional: '1' };
    // Free cash covers the whole uncapped 140, so the risk cap is the only term that can be
    // making the capped order smaller.
    const balances = {
      USDT: { asset: 'USDT', free: new Decimal('1000'), locked: new Decimal('0') },
    };
    const entryQty = (config: MomentumConfig): Decimal => {
      const out = momentum.tick(
        mkInput({
          closes: mkCandles(CROSS_UP),
          currentPrice: '14',
          state: flat(),
          config,
          filters: riskFilters,
          balances,
        }),
      );
      const decision = out.decisions[0];
      if (decision?.type !== 'place-order' || decision.intent.reason !== 'entry') {
        throw new Error(`expected a funded entry, got ${JSON.stringify(out.decisions)}`);
      }
      expect(out.nextState.entryBlocker).toBeNull();
      return new Decimal((decision.params as { quantity: string }).quantity);
    };

    // The oracle is fed the price and window the tick is SUPPOSED to forward, so a tick that
    // forwards anything else lands on a different quantity.
    const budget = resolveEntryBudget(riskCfg(true), { balances, readable: true }, 'USDT', {
      price: '14',
      candles: mkCandles(CROSS_UP),
    });
    if (!('budget' in budget)) throw new Error('expected a fundable budget');
    const expected = computeEntryQuantity(
      budget.budget,
      '14',
      riskFilters,
      entryStopFloor(riskCfg(true), mkCandles(CROSS_UP), '14'),
    );
    if (!('quantity' in expected)) throw new Error('expected a sizable quantity');

    const capped = entryQty(riskCfg(true));
    expect(capped.toString()).toBe(expected.quantity);
    // Matching the oracle alone would pass with the cap unwired on both sides; the same config
    // with the block off must fund strictly more, which is what proves the cap moved the size.
    expect(capped.lt(entryQty(riskCfg(false)))).toBe(true);
    // Only closed candles may set the stop distance an entry size is derived from, because a forming bar keeps moving and would make the placed quantity non-deterministic within a tick: the same window with a forming spike appended must place exactly the order above.
    const withForming = mkCandles([...CROSS_UP, '40']).map((c, i) =>
      i === CROSS_UP.length ? { ...c, isClosed: false } : c,
    );
    const formingOut = momentum.tick(
      mkInput({
        closes: withForming,
        currentPrice: '14',
        state: flat(),
        config: riskCfg(true),
        filters: riskFilters,
        balances,
      }),
    );
    expect(formingOut.decisions[0]).toMatchObject({
      type: 'place-order',
      params: { quantity: capped.toString() },
    });
    // And the spike is one the cap would really have felt, so the equality above is the filter holding rather than a bar that changed nothing.
    expect(
      resolveEntryBudget(riskCfg(true), { balances, readable: true }, 'USDT', {
        price: '14',
        candles: withForming,
      }),
    ).toEqual({ skip: 'risk-sizing-unavailable' });
  });

  it('fails safe (holds) when entrySizing is absent — the live unparsed-config transition', () => {
    // The worker reads stored config unparsed; a config saved before entrySizing
    // existed has no such field. Hold with a specific reason, never guess.
    const legacy = {
      candleInterval: '1h',
      ema: { fast: 2, slow: 3 },
      trailingStopPct: '0.05',
    } as unknown as MomentumConfig;
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config: legacy }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'sizing-unconfigured' } },
    ]);
    expect(out.nextState.entryBlocker?.reason).toBe('sizing-unconfigured');
  });
});

describe('momentum.tick — guards', () => {
  it('holds when there are no candles for the interval', () => {
    const input = mkInput({ closes: [], currentPrice: '10', state: flat() });
    const out = momentum.tick({ ...input, market: { ...input.market, candlesByInterval: {} } });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toContain('insufficient closed candles');
  });

  it('holds when there are fewer than slow+1 closed candles', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(['10', '10']), currentPrice: '10', state: flat() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('clears a stale protective-stop blocker when a flat state is warming up', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '10']),
        currentPrice: '10',
        state: { ...flat(), protectiveStopBlocker: BLOCKED_PROTECTIVE_STOP },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toBeNull();
  });

  it('preserves a protective-stop blocker while a basis-less body still holds coins', () => {
    // Coins with no cost basis is a real unguarded holding, not a flat profile. Pins the second half of the tick's flatness test: drop it and this warning disappears on the one shape that most needs it.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '10']),
        currentPrice: '10',
        state: longState({ entryPrice: null, protectiveStopBlocker: BLOCKED_PROTECTIVE_STOP }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toEqual(BLOCKED_PROTECTIVE_STOP);
  });

  it('clears the blocker when a basis-less body has no coins either', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '10']),
        currentPrice: '10',
        state: longState({
          entryPrice: null,
          heldQuantity: null,
          protectiveStopBlocker: BLOCKED_PROTECTIVE_STOP,
        }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toBeNull();
  });

  it('preserves a protective-stop blocker when a held state is warming up', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '10']),
        currentPrice: '10',
        state: longState({ protectiveStopBlocker: BLOCKED_PROTECTIVE_STOP }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toEqual(BLOCKED_PROTECTIVE_STOP);
  });

  it('holds when every candle is still forming', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP, false), currentPrice: '14', state: flat() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });
});

describe('momentum.tick — exit', () => {
  it('exits on a trailing-stop retrace from the high', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '90',
        state: longState({ highSinceEntry: '100' }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'SELL', reason: 'exit' },
      params: { type: 'MARKET', quantity: '1.000' },
    });
    const d = out.decisions[0];
    if (d.type !== 'place-order') throw new Error('expected place-order');
    expect(d.intent.clientOrderId).toMatch(/^mo-[0-9a-f]{8}-x$/);
    expect(out.metrics).toEqual([
      { name: 'momentum.exit', value: 1, tags: { reason: 'trailing-stop' } },
    ]);
    expect(out.nextState).toEqual({
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: null,
      highSinceEntry: null,
      profitHigh: null,
      heldQuantity: null,
      lastEntryCandleMs: null,
      // The epoch belongs to the position just closed; a re-entry stamps its own.
      profitTrailSinceMs: null,
      // An exit is not an entry suppression, so the field stays clear.
      entryBlocker: null,
      // Flat: nothing to protect, so no stop can be blocked.
      protectiveStopBlocker: null,
      exitBlocker: null,
      nativeTrail: null,
      entryLayer: null,
    });
  });

  // The exit flattens the position but must NOT clear the entry stamp: the flat
  // state it produces is exactly the state a same-cross re-entry would fire from.
  it('carries the entry stamp through the exit flatten', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '90',
        state: longState({ highSinceEntry: '100', lastEntryCandleMs: LAST_CLOSE_MS }),
      }),
    );
    expect(out.decisions.at(-1)).toMatchObject({ intent: { side: 'SELL', reason: 'exit' } });
    expect(out.nextState.entryPrice).toBeNull();
    expect(out.nextState.lastEntryCandleMs).toBe(LAST_CLOSE_MS);
  });

  it('exits on an EMA cross-down when the trailing stop is not hit', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_DOWN),
        currentPrice: '6',
        state: longState({ entryPrice: '6', highSinceEntry: '6', heldQuantity: '10' }),
      }),
    );
    expect(out.metrics).toEqual([
      { name: 'momentum.exit', value: 1, tags: { reason: 'ema-cross' } },
    ]);
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('ratchets the high-water mark on a new CLOSED-candle close', () => {
    const out = momentum.tick(
      mkInput({
        // last closed close 120 exceeds the prior high 100; EMAs stay above so
        // no cross-down fires.
        closes: mkCandles(['100', '100', '100', '120']),
        currentPrice: '120',
        state: longState({ highSinceEntry: '100' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.highSinceEntry).toBe('120');
  });

  it('does NOT ratchet the high-water mark on an intra-candle wick (currentPrice above close)', () => {
    const out = momentum.tick(
      mkInput({
        // closed close is 10; currentPrice 110 is a transient wick that must not
        // tighten the trailing stop by inflating the high-water mark.
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '110',
        state: longState({ highSinceEntry: '100' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.highSinceEntry).toBe('100');
  });

  it('holds the long and keeps the high-water mark when no new high is made', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '98',
        state: longState({ highSinceEntry: '100' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.highSinceEntry).toBe('100');
  });

  it('falls back to the entry price when highSinceEntry was reset by an adopted fill', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '100',
        state: longState({ highSinceEntry: null }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.highSinceEntry).toBe('100');
  });

  it('clears a stale entry blocker carried in from an out-of-band adopted fill', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '98',
        state: longState({ highSinceEntry: '100', entryBlocker: { reason: 'below-trend' } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    // A held long is not entry-suppressed: the exit must not later emit a
    // spurious unblock row for a reason set while the position was already open.
    expect(out.nextState.entryBlocker).toBeNull();
  });

  it('defers the exit when long with no tracked held quantity', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '90',
        state: longState({ highSinceEntry: '100', heldQuantity: null }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics[0]?.tags).toEqual({ side: 'exit', reason: 'no-held' });
  });

  it('skips the exit with a typed reason when the held quantity cannot meet minNotional', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '5',
        state: longState({ highSinceEntry: '100', heldQuantity: '0.001' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics[0]?.tags).toEqual({ side: 'exit', reason: 'min-notional' });
  });
});

describe('momentum.tick — ATR trailing stop', () => {
  // high=low=close closes; Wilder ATR(3) ≈ 1.7778, so the multiple-2 chandelier
  // sits at 15 - 3.556 = 11.44 — WIDER than the fixed 5% stop at 14.25.
  const CANDLES = ['10', '12', '11', '14', '13', '15'];
  const held = () => longState({ entryPrice: '10', highSinceEntry: '15', heldQuantity: '1' });
  const atrCfg = (over: Record<string, unknown> = {}) =>
    cfg({ atrTrailingStop: { enabled: true, period: 3, multiple: '2' }, ...over });

  it('holds inside the ATR stop where the fixed stop would have exited', () => {
    // price 12 is below the fixed 14.25 (fixed would exit) but above the ATR 11.44.
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CANDLES), currentPrice: '12', state: held(), config: atrCfg() }),
    );
    const sells = out.decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');
    expect(sells).toHaveLength(0);
  });

  it('exits when price falls below the ATR chandelier stop', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CANDLES), currentPrice: '11', state: held(), config: atrCfg() }),
    );
    expect(out.decisions.some((d) => d.type === 'place-order' && d.intent.side === 'SELL')).toBe(
      true,
    );
    expect(out.metrics).toContainEqual({
      name: 'momentum.exit',
      value: 1,
      tags: { reason: 'trailing-stop' },
    });
  });

  it('falls back to the fixed stop when the window is too short for ATR', () => {
    // period 10 needs 11 candles; 6 supplied -> null -> fixed 5% stop at 14.25,
    // so price 12 (< 14.25) exits.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CANDLES),
        currentPrice: '12',
        state: held(),
        config: atrCfg({ atrTrailingStop: { enabled: true, period: 10, multiple: '2' } }),
      }),
    );
    expect(out.decisions.some((d) => d.type === 'place-order' && d.intent.side === 'SELL')).toBe(
      true,
    );
  });
});

describe('momentum.tick — operator force-sell', () => {
  const triggerSell = { kind: 'trigger-sell' as const, overrideActionId: 'op-1' };
  const held = () => longState({ entryPrice: '100', highSinceEntry: '100', heldQuantity: '1' });

  it('flattens a held position on a trigger-sell override, with no trail or cross', () => {
    // Flat price: no trail hit, no cross-down -> the long would normally ride.
    // The force-sell overrides that and sells at market.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: held(),
        override: triggerSell,
      }),
    );
    const sells = out.decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');
    expect(sells).toHaveLength(1);
    expect(out.metrics).toContainEqual({
      name: 'momentum.exit',
      value: 1,
      tags: { reason: 'operator-force-sell' },
    });
    expect(out.nextState.entryPrice).toBeNull();
    // The override was applied, so the worker must consume it, not re-arm it.
    expect(out.overrideDeferred).toBeUndefined();
  });

  it('declines a force-sell on coins with no cost basis, naming why', () => {
    // No basis means no position to size the sell against; a generic "did not act" would hide that the coins need a price first.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: { ...flat(), heldQuantity: '1' },
        override: triggerSell,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.overrideDeclineReason).toBe('held-without-basis');
  });

  it('stamps the override id on the force-sell exit it emits', () => {
    // The worker settles the operator's `override_actions` row purely on what
    // happened to the orders carrying this id. Drop the stamp and production
    // reports every force-sell as "the strategy did not act" while the market
    // SELL is live on Binance — and no other test would notice, because they all
    // read the id off the INPUT bundle, never off an emitted decision.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: held(),
        override: triggerSell,
      }),
    );
    const sell = out.decisions.find((d) => d.type === 'place-order');
    if (sell?.type !== 'place-order') throw new Error('expected a place-order decision');
    expect(sell.intent.overrideActionId).toBe('op-1');
  });

  it('leaves a strategy-initiated trailing-stop exit UNSTAMPED', () => {
    // No override in the bundle: the trail fired on its own. A stamp here would
    // let the worker settle an unrelated override row on this order's fate.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '90',
        state: longState({ highSinceEntry: '100' }),
      }),
    );
    const sell = out.decisions.find((d) => d.type === 'place-order');
    if (sell?.type !== 'place-order') throw new Error('expected a place-order decision');
    expect(sell.intent.overrideActionId).toBeUndefined();
  });

  it('does not sell a flat position on a trigger-sell (nothing to flatten)', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '10',
        state: flat(),
        override: triggerSell,
      }),
    );
    const sells = out.decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');
    expect(sells).toHaveLength(0);
  });

  it('defers a force-sell with a distinct reason when the held quantity is not yet tracked', () => {
    // entryPrice revived but heldQuantity not yet pinned: the sell cannot be
    // sized. The blocker is transient (the held-qty reconciler pins it shortly),
    // so the tick asks the worker to keep the one-shot override armed instead of
    // letting it be consumed by a tick that flattened nothing. `force-sell-no-held`
    // keeps the defer queryable.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: longState({ entryPrice: '100', highSinceEntry: '100', heldQuantity: null }),
        override: triggerSell,
      }),
    );
    expect(out.decisions.some((d) => d.type === 'place-order' && d.intent.side === 'SELL')).toBe(
      false,
    );
    expect(out.metrics).toContainEqual({
      name: 'momentum.skip',
      value: 1,
      tags: { side: 'exit', reason: 'force-sell-no-held' },
    });
    expect(out.overrideDeferred).toBe(true);
  });

  it('defers a force-sell that lands during candle warm-up', () => {
    // Cold worker / freshly added symbol: the window is too short to compute the
    // EMA cross, so the tick returns before the exit path even runs. The blocker is
    // transient (candles arrive as they close), so the override must stay armed
    // rather than be consumed by a tick that could not evaluate anything.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100']),
        currentPrice: '100',
        state: held(),
        override: triggerSell,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.overrideDeferred).toBe(true);
  });

  it('does not defer during warm-up when there is no operator override', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(['100', '100']), currentPrice: '100', state: held() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.overrideDeferred).toBeUndefined();
  });

  it('does not defer a no-held exit that carries no operator override', () => {
    // A trail / cross-down with no tracked quantity self-heals (the signal recurs
    // next tick), and there is no override to keep armed — so nothing to defer.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '5',
        state: longState({ highSinceEntry: '100', heldQuantity: null }),
      }),
    );
    expect(out.metrics[0]?.tags).toEqual({ side: 'exit', reason: 'no-held' });
    expect(out.overrideDeferred).toBeUndefined();
  });

  it('does not defer a force-sell the exchange filters permanently reject', () => {
    // Dust: 0.001 at price 5 = 0.005 notional, under the 10 minNotional filter.
    // That refusal is permanent for this position, so re-arming the override would
    // replay it every tick until the TTL expired. Consume it and warn instead.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(FLAT_SERIES),
        currentPrice: '5',
        state: longState({ highSinceEntry: '100', heldQuantity: '0.001' }),
        override: triggerSell,
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics[0]?.tags).toEqual({ side: 'exit', reason: 'min-notional' });
    expect(out.overrideDeferred).toBeUndefined();
  });
});

describe('momentum.tick — determinism', () => {
  it('produces identical output across two runs of the same input', () => {
    const { equal } = assertDeterministic(
      momentum,
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat() }),
    );
    expect(equal).toBe(true);
  });
});

// A near-cross series for emaFast=2 / emaSlow=3: the fast EMA ends just above the
// slow EMA, so a 0 margin enters but a wider margin rejects.
const NEAR_CROSS_UP = ['10', '10', '10', '10.3'];

describe('momentum.tick — entry confirmation band', () => {
  it('enters on a marginal cross when no margin is configured', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(NEAR_CROSS_UP), currentPrice: '10.3', state: flat() }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('rejects a marginal cross that fails the confirmation margin', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(NEAR_CROSS_UP),
        currentPrice: '10.3',
        state: flat(),
        config: cfg({ entryMarginPct: '0.05' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('still enters a strong cross with a margin configured', () => {
    // CROSS_UP clears the slow EMA by ~4.6%, so a 2% margin still confirms.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entryMarginPct: '0.02' }),
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('treats a malformed entryMarginPct as zero (bare cross)', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(NEAR_CROSS_UP),
        currentPrice: '10.3',
        state: flat(),
        config: { ...cfg(), entryMarginPct: 'not-a-number' },
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('treats a negative entryMarginPct as zero (bare cross)', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(NEAR_CROSS_UP),
        currentPrice: '10.3',
        state: flat(),
        config: { ...cfg(), entryMarginPct: '-0.5' },
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });
});

const PS_CID = protectiveStopClientOrderId('p1', 'BTCUSDT');
const PS_CFG = cfg({ protectiveStop: { enabled: true } });

const psOrder = (over: Partial<OpenOrder> = {}): OpenOrder => ({
  orderId: 555,
  clientOrderId: PS_CID,
  symbol: 'BTCUSDT',
  side: 'SELL',
  type: 'STOP_LOSS_LIMIT',
  status: 'NEW',
  price: '93.10',
  origQty: '1.000',
  executedQty: '0',
  cummulativeQuoteQty: '0',
  stopPrice: '95.00',
  timeInForce: 'GTC',
  transactTimeMs: 0,
  updateTimeMs: 0,
  ...over,
});

// A held position with high-water 100: stop = 100 * (1 - 0.05) = 95, limit =
// 95 * 0.98 = 93.10.
const HIGH = new Decimal('100');

// The wallet a `longState()` position actually implies: 1 BTC really held. The
// arm reads an asset absent from a POPULATED balance map as a hard zero (Binance
// reports free AND locked per asset, so an absent line means we hold none), so a
// quote-only fixture would model a position the exchange says does not exist.
const ARM_BALANCES = {
  USDT: QUOTE_BALANCE,
  BTC: { asset: 'BTC', free: new Decimal('1'), locked: new Decimal('0') },
};

const armInput = (
  over: Partial<InputOpts> = {},
): TickInput<MomentumConfig, MomentumState, MomentumBundle> =>
  mkInput({
    closes: mkCandles(FLAT_SERIES),
    currentPrice: '100',
    state: longState(),
    config: PS_CFG,
    balances: ARM_BALANCES,
    ...over,
  });

describe('protective stop — findRestingProtectiveStop', () => {
  it('matches a live protective stop by clientOrderId, side, and status', () => {
    expect(findRestingProtectiveStop([psOrder()], 'p1', 'BTCUSDT')?.orderId).toBe(555);
    expect(
      findRestingProtectiveStop([psOrder({ status: 'PARTIALLY_FILLED' })], 'p1', 'BTCUSDT'),
    ).toBeDefined();
  });

  it('ignores a non-matching clientOrderId, wrong side, or terminal status', () => {
    expect(
      findRestingProtectiveStop([psOrder({ clientOrderId: 'other' })], 'p1', 'BTCUSDT'),
    ).toBeUndefined();
    expect(findRestingProtectiveStop([psOrder({ side: 'BUY' })], 'p1', 'BTCUSDT')).toBeUndefined();
    expect(
      findRestingProtectiveStop([psOrder({ status: 'FILLED' })], 'p1', 'BTCUSDT'),
    ).toBeUndefined();
    expect(findRestingProtectiveStop([], 'p1', 'BTCUSDT')).toBeUndefined();
  });

  it('treats a PENDING_CANCEL stop as still resting so it cannot double-arm', () => {
    // A cancel in flight is not off-book: the stop still locks base and must
    // suppress a re-arm. The canonical isRestingSell denylist keeps it resting;
    // the old inline NEW/PARTIALLY_FILLED allowlist wrongly dropped it (fail-OPEN).
    expect(
      findRestingProtectiveStop([psOrder({ status: 'PENDING_CANCEL' })], 'p1', 'BTCUSDT'),
    ).toBeDefined();
  });
});

describe('protective stop — evaluateProtectiveStopArm', () => {
  it('is disabled when the config block is absent', () => {
    expect(armDecisions(armInput({ config: cfg() }), longState(), HIGH)).toEqual([]);
  });

  it('mirrors the ATR chandelier level in the resting stop when the ATR mode is on', () => {
    // Varying closes give a non-zero ATR; the mirrored stop (100 - 2*ATR) sits
    // well below the fixed 95, proving the resting stop tracks the SAME ATR level
    // the in-process trail uses, not the fixed retrace.
    const candles = mkCandles(['90', '100', '95', '110', '105', '115']);
    const atrConfig = cfg({
      protectiveStop: { enabled: true },
      atrTrailingStop: { enabled: true, period: 3, multiple: '2' },
    });
    const out = armDecisions(armInput({ config: atrConfig, closes: candles }), longState(), HIGH);
    expect(out).toHaveLength(1);
    const place = out[0];
    if (place?.type !== 'place-order' || place.params.type !== 'STOP_LOSS_LIMIT') {
      throw new Error('expected a STOP_LOSS_LIMIT place');
    }
    expect(place.params.stopPrice).not.toBe('95.00');
    const stop = new Decimal(place.params.stopPrice);
    expect(stop.lt(HIGH) && stop.gt(0)).toBe(true);
  });

  it('falls back to the fixed stop when the ATR interval has no loaded candles', () => {
    // ATR enabled but the config's interval is absent from candlesByInterval ->
    // empty window -> ATR uncomputable -> the fixed retrace (95) arms instead.
    const atrConfig = cfg({
      candleInterval: '4h',
      protectiveStop: { enabled: true },
      atrTrailingStop: { enabled: true, period: 3, multiple: '2' },
    });
    const out = armDecisions(armInput({ config: atrConfig }), longState(), HIGH);
    expect(out).toHaveLength(1);
    const place = out[0];
    if (place?.type !== 'place-order' || place.params.type !== 'STOP_LOSS_LIMIT') {
      throw new Error('expected a STOP_LOSS_LIMIT place');
    }
    expect(place.params.stopPrice).toBe('95.00');
  });

  it('places a STOP_LOSS_LIMIT SELL when none is resting', () => {
    expect(armDecisions(armInput(), longState(), HIGH)).toEqual([
      {
        type: 'place-order',
        intent: {
          symbol: 'BTCUSDT',
          side: 'SELL',
          reason: 'protective-stop',
          clientOrderId: PS_CID,
        },
        params: {
          type: 'STOP_LOSS_LIMIT',
          stopPrice: '95.00',
          price: '93.10',
          quantity: '1.000',
          timeInForce: 'GTC',
        },
      },
    ]);
  });

  it('leaves a resting stop within the drift band untouched', () => {
    expect(armDecisions(armInput({ openOrders: [psOrder()] }), longState(), HIGH)).toEqual([]);
  });

  it('atomically replaces when the trigger drifts beyond the band', () => {
    const out = armDecisions(
      armInput({ openOrders: [psOrder({ stopPrice: '90.00' })] }),
      longState(),
      HIGH,
    );
    expect(out).toHaveLength(1);
    // Deferrable ONLY here: the order being replaced remains protection if the atomic request is shed on an exhausted order budget. The first-arm case above pins the absence of the flag.
    expect(out[0]).toMatchObject({
      type: 'replace-order',
      cancelOrderId: 555,
      intent: { deferrable: true },
    });
  });

  it('leaves a resting stop whose stopPrice reads back unparseable', () => {
    expect(
      armDecisions(
        armInput({ openOrders: [psOrder({ stopPrice: undefined })] }),
        longState(),
        HIGH,
      ),
    ).toEqual([]);
  });

  it('cancels a now-unsizable resting stop', () => {
    const out = armDecisions(
      armInput({ openOrders: [psOrder()] }),
      longState({ heldQuantity: null }),
      HIGH,
    );
    expect(out).toEqual([
      {
        type: 'cancel-order',
        orderId: 555,
        reason: 'momentum-protective-stop-superseded',
        symbol: 'BTCUSDT',
      },
    ]);
  });

  it('emits nothing when unsizable and nothing is resting', () => {
    expect(armDecisions(armInput(), longState({ heldQuantity: null }), HIGH)).toEqual([]);
  });

  it('does not arm when flat', () => {
    expect(armDecisions(armInput(), longState({ entryPrice: null }), HIGH)).toEqual([]);
  });

  it('does not arm with a non-positive held quantity', () => {
    expect(armDecisions(armInput(), longState({ heldQuantity: '0' }), HIGH)).toEqual([]);
  });

  it('does not arm with an unparseable trailingStopPct', () => {
    const config = { ...PS_CFG, trailingStopPct: 'nope' };
    expect(armDecisions(armInput({ config }), longState(), HIGH)).toEqual([]);
  });

  it('does not arm with a non-positive trailingStopPct', () => {
    const config = { ...PS_CFG, trailingStopPct: '0' };
    expect(armDecisions(armInput({ config }), longState(), HIGH)).toEqual([]);
  });

  it('does not arm with a trailingStopPct at or above 1', () => {
    const config = { ...PS_CFG, trailingStopPct: '1.5' };
    expect(armDecisions(armInput({ config }), longState(), HIGH)).toEqual([]);
  });

  it('does not arm with an unparseable tickSize', () => {
    expect(
      armDecisions(armInput({ filters: { ...FILTERS, tickSize: 'x' } }), longState(), HIGH),
    ).toEqual([]);
  });

  it('does not arm with a non-positive tickSize', () => {
    expect(
      armDecisions(armInput({ filters: { ...FILTERS, tickSize: '0' } }), longState(), HIGH),
    ).toEqual([]);
  });

  it('does not arm when the filters cannot be parsed', () => {
    expect(
      armDecisions(armInput({ filters: { ...FILTERS, stepSize: 'bad' } }), longState(), HIGH),
    ).toEqual([]);
  });

  it('does not arm with an unparseable limit offset', () => {
    const config = { ...PS_CFG, protectiveStop: { enabled: true, limitOffsetPercentage: 'huh' } };
    expect(armDecisions(armInput({ config }), longState(), HIGH)).toEqual([]);
  });

  it('does not arm with a limit offset at or above 1', () => {
    const config = { ...PS_CFG, protectiveStop: { enabled: true, limitOffsetPercentage: '1.5' } };
    expect(armDecisions(armInput({ config }), longState(), HIGH)).toEqual([]);
  });

  it('does not arm when the stop rounds to zero', () => {
    expect(armDecisions(armInput(), longState(), new Decimal('0'))).toEqual([]);
  });

  it('does not arm a dust position below minNotional', () => {
    // held 0.001 at the 93.10 limit leg the order rests at → notional 0.0931 < minNotional 10 → sizing skip.
    expect(armDecisions(armInput(), longState({ heldQuantity: '0.001' }), HIGH)).toEqual([]);
  });

  it('falls back to the default limit offset when the field is absent', () => {
    const config = {
      ...PS_CFG,
      protectiveStop: { enabled: true } as MomentumConfig['protectiveStop'],
    };
    const out = armDecisions(armInput({ config }), longState(), HIGH);
    expect(out[0]).toMatchObject({ params: { price: '93.10' } });
  });
});

describe('protective stop — closingSellDecisions', () => {
  const exitSell: Extract<Decision, { type: 'place-order' }> = {
    type: 'place-order',
    intent: { symbol: 'BTCUSDT', side: 'SELL', reason: 'exit', clientOrderId: 'mo-fixture-x' },
    params: { type: 'MARKET', quantity: '1' },
  };

  it('fuses the retraction of a resting protective stop into the close', () => {
    expect(closingSellDecisions(armInput({ openOrders: [psOrder()] }), exitSell)).toEqual([
      {
        type: 'replace-order',
        cancelOrderId: 555,
        reason: 'momentum-protective-stop-superseded',
        intent: exitSell.intent,
        params: exitSell.params,
      },
    ]);
  });

  it('returns the close untouched when none is resting', () => {
    const out = closingSellDecisions(armInput(), exitSell);
    expect(out).toHaveLength(1);
    // Identity, not equality: the common no-stop path cannot drift from the plain close by construction.
    expect(out[0]).toBe(exitSell);
  });
});

describe('momentum.tick — protective stop wiring', () => {
  it('arms the protective stop on a hold tick when enabled', () => {
    const out = momentum.tick(armInput());
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { reason: 'protective-stop', clientOrderId: PS_CID },
      params: { type: 'STOP_LOSS_LIMIT' },
    });
  });

  it('retires the resting stop inside the market sell on exit', () => {
    const out = momentum.tick(armInput({ currentPrice: '90', openOrders: [psOrder()] }));
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({
      type: 'replace-order',
      cancelOrderId: 555,
      reason: 'momentum-protective-stop-superseded',
      intent: { side: 'SELL', reason: 'exit' },
      params: { type: 'MARKET' },
    });
    // A standalone retraction hands the base back before the close reaches the exchange, so both legs can claim it.
    expect(out.decisions.some((d) => d.type === 'cancel-order')).toBe(false);
  });

  it('carries the override id on a fused operator close', () => {
    // The stamp rides the successor intent the fusion wraps. Lose it and the worker settles the operator's force-sell on nothing, reporting "the strategy did not act" while the MARKET SELL is live on Binance — and no place-order exists on this path for the other stamp tests to catch it.
    const out = momentum.tick(
      armInput({
        openOrders: [psOrder()],
        override: { kind: 'trigger-sell' as const, overrideActionId: 'op-fused' },
      }),
    );
    const fused = out.decisions.find((d) => d.type === 'replace-order');
    if (fused?.type !== 'replace-order') throw new Error('expected a replace-order decision');
    expect(fused.cancelOrderId).toBe(555);
    expect(fused.params.type).toBe('MARKET');
    expect(fused.intent.overrideActionId).toBe('op-fused');
    expect(out.decisions.some((d) => d.type === 'cancel-order')).toBe(false);
  });

  it('does not arm on the entry tick (base not yet held on the exchange)', () => {
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config: PS_CFG }),
    );
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({ intent: { reason: 'entry' } });
  });

  it('reports a null attempted distance when native mode has no usable stop leg', () => {
    const config = {
      ...PS_CFG,
      trailingStopPct: 'nope',
      protectiveStop: { ...PS_CFG.protectiveStop, mode: 'native-trail' as const },
    };
    const out = momentum.tick(armInput({ config }));
    // Nothing rests on this tick, so the unplaced reason wins and the unusable native distance is carried as detail rather than reported as the reason. Naming the cause here would leave a naked position claiming a priced stop is protecting it.
    expect(out.nextState.exitBlocker).toMatchObject({
      reason: 'protective-stop-unplaced',
      changeKey: 'unplaced|native-unavailable',
      detail: { nativeUnavailable: true, distancePct: null },
    });

    const resting = momentum.tick(armInput({ config, openOrders: [psOrder()] }));
    expect(resting.nextState.exitBlocker).toMatchObject({
      reason: 'native-trail-unavailable',
      detail: { distancePct: null, fallback: 'priced' },
    });
  });

  it('reports an unplaced priced stop with a null level when no stop leg resolves', () => {
    const config = { ...PS_CFG, trailingStopPct: 'nope' };
    const out = momentum.tick(armInput({ config }));
    expect(out.nextState.exitBlocker).toMatchObject({
      reason: 'protective-stop-unplaced',
      detail: { stop: null },
    });
  });

  it('attributes a resting native order to an armed profit leg while the price remains above it', () => {
    const config = cfg({
      trailingStopPct: '0.1',
      profitTrail: { enabled: true, activationPct: '0.05', trailPct: '0.03' },
      protectiveStop: { enabled: true, mode: 'native-trail' },
    });
    const out = momentum.tick(
      armInput({
        currentPrice: '110',
        config,
        state: longState({ profitHigh: '110' }),
        filters: {
          ...FILTERS,
          trailingDelta: {
            minTrailingAboveDelta: 10,
            maxTrailingAboveDelta: 2000,
            minTrailingBelowDelta: 10,
            maxTrailingBelowDelta: 2000,
          },
        },
        openOrders: [
          psOrder({ type: 'STOP_LOSS', price: '0', stopPrice: undefined, trailingDelta: 1000 }),
        ],
      }),
    );
    expect(out.nextState.exitBlocker?.reason).toBe('profit-leg-armed');
  });

  it('reports a held full-size stop refusal as base-below-exchange-minimum', () => {
    const zecFilters = {
      ...FILTERS,
      minNotional: '0.0001',
      stepSize: '0.001',
      minQty: '0.001',
      tickSize: '0.000001',
    };
    const out = momentum.tick(
      armInput({
        closes: mkCandles(['0.0118', '0.0118', '0.0118', '0.0118']),
        currentPrice: '0.0118',
        filters: zecFilters,
        config: cfg({
          trailingStopPct: '0.1',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
        state: longState({
          entryPrice: '0.0118',
          highSinceEntry: '0.0118',
          heldQuantity: '0.00999',
        }),
        balances: {
          BTC: { asset: 'BTC', free: new Decimal('0.00999'), locked: new Decimal('0') },
        },
      }),
    );

    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toMatchObject({
      reason: 'base-below-exchange-minimum',
      detail: { held: '0.00999', skip: 'min-notional' },
    });
    expect(out.logs).toEqual([
      expect.objectContaining({
        level: 'warn',
        message: 'momentum: protective stop not armed',
      }),
    ]);
  });

  it('refuses a position that clears the minimum at the trigger but not at the live limit leg', () => {
    // The only place the level builder's `limit` is proven to reach the arm's minimum check on the real config shape: 0.112 coins are worth 10.08 at the 90 trigger and 9.88 at the 88.20 limit leg the order would actually rest at, so Binance would answer the placement with a non-retryable NOTIONAL rejection and leave the position unguarded.
    const out = momentum.tick(
      armInput({
        config: cfg({
          trailingStopPct: '0.1',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
        state: longState({ heldQuantity: '0.112' }),
        balances: {
          BTC: { asset: 'BTC', free: new Decimal('0.112'), locked: new Decimal('0') },
        },
      }),
    );

    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toMatchObject({
      reason: 'base-below-exchange-minimum',
      // `required` is the floor at 88.20, not the 0.112 the 90 trigger would have quoted; `checkedAt` carries that price and `checkedAtLeg` says which of the two legs it is, which is the only thing that stops the operator gloss reading a trigger as a sell price.
      detail: {
        held: '0.112',
        required: '0.114',
        stop: '90',
        checkedAt: '88.2',
        checkedAtLeg: 'limit',
        skip: 'min-notional',
      },
    });
  });
});

describe('computeEntryQuantity / computeExitQuantity', () => {
  it('rejects malformed filters as invalid-filters', () => {
    expect(computeEntryQuantity('100', '10', { ...FILTERS, stepSize: 'abc' }, null)).toEqual({
      skip: 'invalid-filters',
    });
    expect(computeExitQuantity('1', '10', { ...FILTERS, stepSize: 'abc' })).toEqual({
      skip: 'invalid-filters',
    });
  });

  it('rejects a non-positive step as invalid-filters', () => {
    expect(computeEntryQuantity('100', '10', { ...FILTERS, stepSize: '0' }, null)).toEqual({
      skip: 'invalid-filters',
    });
  });

  it('rejects malformed price/amount as invalid-filters', () => {
    expect(computeEntryQuantity('abc', '10', FILTERS, null)).toEqual({ skip: 'invalid-filters' });
    expect(computeExitQuantity('abc', '10', FILTERS)).toEqual({ skip: 'invalid-filters' });
  });

  it('rejects a non-positive price as invalid-filters', () => {
    expect(computeEntryQuantity('100', '0', FILTERS, null)).toEqual({ skip: 'invalid-filters' });
    expect(computeExitQuantity('1', '0', FILTERS)).toEqual({ skip: 'invalid-filters' });
  });

  it('rounds and accepts a valid entry/exit', () => {
    expect(computeEntryQuantity('140', '14', FILTERS, null)).toEqual({ quantity: '10.000' });
    expect(computeExitQuantity('1', '14', FILTERS)).toEqual({ quantity: '1.000' });
  });
});

describe('entryStopFloor', () => {
  const candles = mkCandles(['10', '10', '10', '10']);
  const price = '10';
  const floor = (config: MomentumConfig) => entryStopFloor(config, candles, price);
  const rawProtectiveConfig = (limitOffsetPercentage: string): MomentumConfig =>
    ({
      ...defaultMomentumConfig(),
      protectiveStop: { enabled: true, limitOffsetPercentage },
    }) as unknown as MomentumConfig;

  it('uses a neutral limit offset when the protective stop is disabled', () => {
    expect(floor(cfg({ protectiveStop: { enabled: false } }))?.limitOffset.toString()).toBe('1');
  });

  it('uses a valid protective-stop limit offset', () => {
    expect(
      floor(
        cfg({ protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' } }),
      )?.limitOffset.toString(),
    ).toBe('0.98');
  });

  it('uses a neutral limit offset for a native trail, which rests no limit leg', () => {
    // A native trail is a STOP_LOSS carrying a quantity and a trailing delta: it
    // sells at market, so there is no limit price for the exchange minimum to be
    // measured at and the trigger is the only price this floor can judge.
    expect(
      floor(
        cfg({
          protectiveStop: { enabled: true, mode: 'native-trail', limitOffsetPercentage: '0.98' },
        }),
      )?.limitOffset.toString(),
    ).toBe('1');
    // The same offset on an explicitly priced stop still binds, so the neutral
    // answer above is the mode's doing and not the offset being ignored.
    expect(
      floor(
        cfg({ protectiveStop: { enabled: true, mode: 'priced', limitOffsetPercentage: '0.98' } }),
      )?.limitOffset.toString(),
    ).toBe('0.98');
    // An absent `mode` reads as `priced`, exactly as the arm reads it, so a
    // stored config saved before the leaf existed keeps the offset it had.
    expect(floor(rawProtectiveConfig('0.98'))?.limitOffset.toString()).toBe('0.98');
  });

  it('uses a neutral limit offset for an unparseable protective-stop offset', () => {
    expect(floor(rawProtectiveConfig('abc'))?.limitOffset.toString()).toBe('1');
  });

  it('uses a neutral limit offset for a zero protective-stop offset', () => {
    expect(floor(rawProtectiveConfig('0'))?.limitOffset.toString()).toBe('1');
  });

  it('uses a neutral limit offset for a protective-stop offset above one', () => {
    expect(floor(rawProtectiveConfig('1.5'))?.limitOffset.toString()).toBe('1');
  });

  it('uses a neutral limit offset for a protective-stop offset equal to one', () => {
    expect(floor(rawProtectiveConfig('1'))?.limitOffset.toString()).toBe('1');
  });

  it('returns null when the initial stop distance cannot be resolved', () => {
    const config = {
      ...cfg(),
      trailingStopPct: '0',
      atrTrailingStop: { enabled: false },
    } as unknown as MomentumConfig;
    expect(floor(config)).toBeNull();
  });

  it('uses the fixed stop percentage when ATR has too few candles', () => {
    const result = entryStopFloor(
      cfg({ atrTrailingStop: { enabled: true, period: 14 }, trailingStopPct: '0.1' }),
      mkCandles(['10', '10']),
      price,
    );
    expect(result?.distanceFraction.toFixed()).toBe('0.1');
  });

  it('returns null when neither the short ATR window nor the fixed stop resolves', () => {
    const config = {
      ...cfg({ atrTrailingStop: { enabled: true, period: 14 } }),
      trailingStopPct: '0',
    } as unknown as MomentumConfig;
    const result = entryStopFloor(config, mkCandles(['10', '10']), price);
    expect(result).toBeNull();
  });

  it('applies the fixed stop floor when ATR has too few candles', () => {
    const zecFilters = {
      ...FILTERS,
      minNotional: '0.0001',
      stepSize: '0.001',
      minQty: '0.001',
      tickSize: '0.000001',
    };
    const out = momentum.tick(
      mkInput({
        symbol: 'ZECBTC',
        filters: zecFilters,
        closes: mkCandles(CROSS_UP),
        currentPrice: '0.0118',
        state: flat(),
        config: cfg({
          entrySizing: { mode: 'fixed', amount: '0.00012' },
          trailingStopPct: '0.1',
          atrTrailingStop: { enabled: true, period: 14 },
          riskSizing: { enabled: false },
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
      }),
    );

    expect(out.decisions.some((decision) => decision.type === 'place-order')).toBe(false);
    expect(out.nextState.entryBlocker?.reason).toBe('entry-below-stop-notional');
  });

  it('admits under a native trail the entry the priced limit offset refuses', () => {
    // The budget buys 0.108 at 100 against a 5% stop. Judged at the 0.98 limit
    // price (93.1) the minimum notional needs 0.109 after the fee and the exit
    // step, so the entry is one step short; judged at the trigger (95), where a
    // native trail actually sells, it needs 0.107 and the same entry clears.
    const entryTick = (protectiveStop: Record<string, unknown>) =>
      momentum.tick(
        mkInput({
          closes: mkCandles(CROSS_UP),
          currentPrice: '100',
          state: flat(),
          config: cfg({
            entrySizing: { mode: 'fixed', amount: '10.8' },
            trailingStopPct: '0.05',
            protectiveStop,
          }),
        }),
      );

    const priced = entryTick({ enabled: true, limitOffsetPercentage: '0.98' });
    expect(priced.decisions.some((decision) => decision.type === 'place-order')).toBe(false);
    expect(priced.nextState.entryBlocker?.reason).toBe('entry-below-stop-notional');

    const native = entryTick({
      enabled: true,
      mode: 'native-trail',
      limitOffsetPercentage: '0.98',
    });
    const placed = native.decisions.filter((decision) => decision.type === 'place-order');
    expect(placed).toHaveLength(1);
    expect(placed[0]?.params).toEqual({ type: 'MARKET', quantity: '0.108' });
    expect(native.nextState.entryBlocker).toBeNull();
  });
});

describe('momentumPositionAdapter', () => {
  const body = (over: Partial<MomentumState> = {}): MomentumState => longState(over);

  it('defers a non-record or foreign-schema body', () => {
    expect(momentumPositionAdapter.readPosition(null as unknown as MomentumState)).toBeNull();
    expect(momentumPositionAdapter.readPosition(5 as unknown as MomentumState)).toBeNull();
    expect(
      momentumPositionAdapter.readPosition({ schemaVersion: '9.9.9' } as unknown as MomentumState),
    ).toBeNull();
    expect(
      momentumPositionAdapter.applyFill(null as unknown as MomentumState, { kind: 'empty' }),
    ).toBeNull();
    expect(
      momentumPositionAdapter.setHeldQuantity(null as unknown as MomentumState, '1'),
    ).toBeNull();
    expect(
      momentumPositionAdapter.setAvgEntryPrice(null as unknown as MomentumState, '1'),
    ).toBeNull();
    expect(momentumPositionAdapter.clearPosition(null as unknown as MomentumState)).toBeNull();
  });

  it('reads the position view, mapping entryPrice to avgEntryPrice', () => {
    expect(momentumPositionAdapter.readPosition(body())).toEqual({
      avgEntryPrice: '100',
      heldQuantity: '1',
    });
    expect(momentumPositionAdapter.readPosition(body({ entryPrice: null }))).toEqual({
      avgEntryPrice: null,
      heldQuantity: '1',
    });
  });

  it('defers when a position field is a non-string, non-null value', () => {
    expect(
      momentumPositionAdapter.readPosition({ ...body(), entryPrice: 123 as unknown as string }),
    ).toBeNull();
    expect(
      momentumPositionAdapter.readPosition({ ...body(), heldQuantity: 123 as unknown as string }),
    ).toBeNull();
  });

  it('applies a buy fill, resetting both marks but KEEPING the entry stamp', () => {
    // `profitTrailSinceMs` clears: it is the epoch bounding which 1m closes may
    // ratchet the profit trail, and it belongs to the entry this fill replaced.
    // Carried forward it would admit closes from before the new cost basis and
    // seed the mark with a peak this position never held. The adapter has no
    // candle window to derive a fresh one, so the next held tick establishes it.
    //
    // `lastEntryCandleMs` SURVIVES, for the same reason the empty-fill case below keeps it: it is the one-entry-per-candle guard, and this adapter runs for the profile's own strategy entries as well as adopted ones. Clearing it would erase the stamp the placing tick just wrote and let the same candle re-enter after a stop-out. A stale stamp can only ever suppress an entry on a candle already past, which is the safe direction.
    expect(
      momentumPositionAdapter.applyFill(body({ lastEntryCandleMs: LAST_CLOSE_MS }), {
        kind: 'buy',
        avgEntryPrice: '50',
        heldQuantity: '2',
      }),
    ).toEqual({
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      lastEntryCandleMs: LAST_CLOSE_MS,
      profitTrailSinceMs: null,
      entryPrice: '50',
      highSinceEntry: null,
      profitHigh: null,
      heldQuantity: '2',
    });
  });

  it('applies a sell-reduce fill, lowering held quantity only', () => {
    expect(
      momentumPositionAdapter.applyFill(body(), { kind: 'sell-reduce', heldQuantity: '0.5' }),
    ).toEqual(body({ heldQuantity: '0.5' }));
  });

  // The exchange-side protective stop reaches the strategy only as `{kind:'empty'}`
  // — no timestamp, no price. Flattening must therefore leave `lastEntryCandleMs`
  // intact, or the next tick re-enters on the cross that is still reading true.
  it('flattens on an empty fill from an open position, keeping the entry stamp', () => {
    expect(
      momentumPositionAdapter.applyFill(body({ lastEntryCandleMs: LAST_CLOSE_MS }), {
        kind: 'empty',
      }),
    ).toEqual({
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      lastEntryCandleMs: LAST_CLOSE_MS,
      profitTrailSinceMs: null,
      entryPrice: null,
      highSinceEntry: null,
      profitHigh: null,
      heldQuantity: null,
      entryLayer: null,
    });
  });

  it('records the exit time from an empty fill carrying atMs, on a held or an already-flat body', () => {
    expect(
      momentumPositionAdapter.applyFill(body(), { kind: 'empty', atMs: 123 })?.lastExitMs,
    ).toBe(123);
    const flatBody = { ...initialMomentumState(), entryPrice: null, heldQuantity: null };
    expect(momentumPositionAdapter.applyFill(flatBody, { kind: 'empty', atMs: 123 })).toEqual({
      ...flatBody,
      lastExitMs: 123,
    });
    expect(
      momentumPositionAdapter.applyFill(
        { ...flatBody, lastExitMs: 123 },
        { kind: 'empty', atMs: 123 },
      ),
    ).toBeNull();
  });

  it('skips the write on an empty fill when already flat (null held)', () => {
    const f: MomentumState = {
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: null,
      highSinceEntry: null,
      heldQuantity: null,
    };
    expect(momentumPositionAdapter.applyFill(f, { kind: 'empty' })).toBeNull();
  });

  it('skips the write on an empty fill when already flat (missing held key)', () => {
    const f = {
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: null,
      highSinceEntry: null,
    } as unknown as MomentumState;
    expect(momentumPositionAdapter.applyFill(f, { kind: 'empty' })).toBeNull();
  });

  it('covers every position-scoped field momentum declares', () => {
    // Derived from the exported vocabulary, not hand-copied: the core list is a value so this assertion tracks every position-scoped field momentum actually declares.
    expect(SCOPED_FIELDS).toEqual(['protectiveStopBlocker', 'exitBlocker']);
  });

  it.each(SCOPED_FIELDS)('clears %s on the fill that flattens the position', (field) => {
    // The writer that ends the position closes the record the position owns. Leaving it to the next tick strands it whenever no next tick comes: a kill-switch or a symbol pause short-circuits `buildTickInput` before the strategy runs, and a disposal-blocked symbol never re-enables on its own.
    const held = body({ [field]: BLOCKED_PROTECTIVE_STOP });
    expect(momentumPositionAdapter.applyFill(held, { kind: 'empty' })?.[field]).toBeNull();
  });

  it.each(SCOPED_FIELDS)(
    'still writes on an empty fill when a flat body is stranded carrying %s',
    (field) => {
      // The already-flat skip tests the position fields; a stranded body passes every one of them, so a clear that sits behind that guard never runs on the one shape it exists to reach.
      const stranded: MomentumState = {
        ...initialMomentumState(),
        entryPrice: null,
        highSinceEntry: null,
        heldQuantity: null,
        [field]: BLOCKED_PROTECTIVE_STOP,
      };
      const out = momentumPositionAdapter.applyFill(stranded, { kind: 'empty' });
      expect(out).not.toBeNull();
      expect(out?.[field]).toBeNull();
    },
  );

  it.each(SCOPED_FIELDS)('clears %s when a basis clear leaves no coins behind', (field) => {
    const flat = body({ [field]: BLOCKED_PROTECTIVE_STOP, heldQuantity: null });
    expect(momentumPositionAdapter.clearPosition(flat)?.[field]).toBeNull();
  });

  it.each(SCOPED_FIELDS)('keeps %s when the cleared basis still has coins behind it', (field) => {
    // `clearPosition` forgets the cost basis and deliberately keeps `heldQuantity` — the wallet reconciler owns that. The coins are still held and still unguarded, so the refusal describes a live exposure and dropping it would delete the operator's only in-state warning.
    const stillHeld = body({ [field]: BLOCKED_PROTECTIVE_STOP, heldQuantity: '0.5' });
    expect(momentumPositionAdapter.clearPosition(stillHeld)?.[field]).not.toBeNull();
  });

  it.each(SCOPED_FIELDS)('keeps %s when the held quantity is unreadable', (field) => {
    // Malformed reads as "cannot tell whether coins are held", and the only safe answer to that is to keep the warning: a stale hazard is visible and self-corrects, a deleted one is neither.
    const malformed = body({ [field]: BLOCKED_PROTECTIVE_STOP, heldQuantity: 0.5 as never });
    expect(momentumPositionAdapter.clearPosition(malformed)?.[field]).not.toBeNull();
  });

  it('pins held quantity and revives / clears the entry price', () => {
    expect(momentumPositionAdapter.setHeldQuantity(body(), '7')).toEqual(
      body({ heldQuantity: '7' }),
    );
    expect(momentumPositionAdapter.setAvgEntryPrice(body(), '42')).toEqual(
      body({ entryPrice: '42' }),
    );
    expect(momentumPositionAdapter.clearPosition(body())).toEqual(
      body({
        entryPrice: null,
        highSinceEntry: null,
        profitHigh: null,
        profitTrailSinceMs: null,
        entryLayer: null,
      }),
    );
  });
});

describe('momentumPositionAdapter — break-even latch', () => {
  const latched = (): MomentumState => ({
    ...initialMomentumState(),
    entryPrice: '100',
    heldQuantity: '1',
    breakEvenArmed: true,
  });

  it.each([
    [
      'buy',
      (b: MomentumState) =>
        momentumPositionAdapter.applyFill(b, {
          kind: 'buy',
          avgEntryPrice: '90',
          heldQuantity: '2',
        }),
    ],
    ['empty', (b: MomentumState) => momentumPositionAdapter.applyFill(b, { kind: 'empty' })],
    ['clearPosition', (b: MomentumState) => momentumPositionAdapter.clearPosition(b)],
    ['setAvgEntryPrice', (b: MomentumState) => momentumPositionAdapter.setAvgEntryPrice(b, '90')],
  ])('%s clears the latch', (_name, run) => {
    expect(run(latched())?.breakEvenArmed).toBeUndefined();
  });

  it('keeps the latch across a partial sell and a quantity pin', () => {
    expect(
      momentumPositionAdapter.applyFill(latched(), { kind: 'sell-reduce', heldQuantity: '0.5' })
        ?.breakEvenArmed,
    ).toBe(true);
    expect(momentumPositionAdapter.setHeldQuantity(latched(), '3')?.breakEvenArmed).toBe(true);
  });

  // The boot-time revive re-applies the stored basis on every restart, which must not disarm the lock.
  it('keeps the latch when the average entry price is set to the same basis', () => {
    expect(momentumPositionAdapter.setAvgEntryPrice(latched(), '100')?.breakEvenArmed).toBe(true);
  });
});

describe('schema', () => {
  it('seeds a schema-valid default config and flat state', () => {
    expect(() => defaultMomentumConfig()).not.toThrow();
    expect(MomentumStateSchema.parse(initialMomentumState())).toEqual(initialMomentumState());
    expect(defaultMomentumConfig().candleInterval).toBe('1h');
    expect(defaultMomentumConfig().trailingStopPct).toBe('0.05');
  });

  it('seeds the extension guard on by default with a conservative wide ceiling', () => {
    // Default-on: a new profile is protected against buying an overextended
    // blow-off. The wide 40% default only rejects egregious stretch, not a
    // normal early-trend entry.
    expect(defaultMomentumConfig().entryExtension).toEqual({
      enabled: true,
      maType: 'sma',
      period: 50,
      maxPercent: '0.4',
    });
    // The ATR trailing stop stays OFF by default: the fixed retrace is unchanged
    // and no live stop-width is guessed until an operator opts in.
    expect(defaultMomentumConfig().atrTrailingStop).toBeUndefined();
  });

  it('reads a present extension block with enabled omitted as off (fail-safe)', () => {
    expect(cfg({ entryExtension: { period: 3 } }).entryExtension?.enabled).toBe(false);
  });

  it('defaults entryBlocker to null when a stored state omits it (additive, no version bump)', () => {
    // A row written before the field existed reaches the schema without the key.
    // It must revive as null with the version unchanged, so no migrateState hop is
    // needed and live rows are not stranded at an old schemaVersion.
    const legacy = {
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: null,
      highSinceEntry: null,
      heldQuantity: null,
      lastEntryCandleMs: null,
    };
    const parsed = MomentumStateSchema.parse(legacy);
    expect(parsed.entryBlocker).toBeNull();
    expect(parsed.schemaVersion).toBe('1.0.0');
  });

  it('rejects fast EMA period at or above the slow period', () => {
    expect(() => cfg({ ema: { fast: 21, slow: 9 } })).toThrow();
    expect(() => cfg({ ema: { fast: 9, slow: 9 } })).toThrow();
  });

  it('validates entrySizing: fixed needs a positive amount, percent needs a fraction in (0, 1]', () => {
    // Fixed mode requires `amount`.
    expect(() => cfg({ entrySizing: { mode: 'fixed', amount: '0' } })).toThrow();
    expect(() => cfg({ entrySizing: { mode: 'fixed', amount: 'abc' } })).toThrow();
    expect(() => cfg({ entrySizing: { mode: 'fixed' } })).toThrow();
    expect(cfg({ entrySizing: { mode: 'fixed', amount: '15' } }).entrySizing).toEqual({
      mode: 'fixed',
      amount: '15',
      percent: '',
    });
    // Percent mode requires `percent` in (0, 1].
    expect(() => cfg({ entrySizing: { mode: 'percentOfAccount' } })).toThrow();
    expect(() => cfg({ entrySizing: { mode: 'percentOfAccount', percent: '0' } })).toThrow();
    expect(() => cfg({ entrySizing: { mode: 'percentOfAccount', percent: '1.5' } })).toThrow();
    expect(cfg({ entrySizing: { mode: 'percentOfAccount', percent: '0.1' } }).entrySizing).toEqual({
      mode: 'percentOfAccount',
      amount: '',
      percent: '0.1',
    });
  });

  it('validates accountCap: off by default, percent needs a fraction in (0, 1] when on', () => {
    expect(cfg().accountCap).toBeUndefined();
    // 'off' must parse with a blank percent (the superRefine only requires a
    // percent for percentOfAccount) — pins the on-screen "cap off" default.
    expect(cfg({ accountCap: { mode: 'off' } }).accountCap).toEqual({ mode: 'off', percent: '' });
    expect(() => cfg({ accountCap: { mode: 'percentOfAccount' } })).toThrow();
    expect(() => cfg({ accountCap: { mode: 'percentOfAccount', percent: '1.5' } })).toThrow();
    expect(cfg({ accountCap: { mode: 'percentOfAccount', percent: '0.5' } }).accountCap).toEqual({
      mode: 'percentOfAccount',
      percent: '0.5',
    });
  });

  it('validates trailingStopPct within (0, 1)', () => {
    expect(() => cfg({ trailingStopPct: '0' })).toThrow();
    expect(() => cfg({ trailingStopPct: '1' })).toThrow();
    expect(() => cfg({ trailingStopPct: 'abc' })).toThrow();
    expect(cfg({ trailingStopPct: '0.1' }).trailingStopPct).toBe('0.1');
  });

  it('validates entryMarginPct within [0, 1) and treats it as optional', () => {
    expect(() => cfg({ entryMarginPct: '1' })).toThrow();
    expect(() => cfg({ entryMarginPct: '-0.1' })).toThrow();
    expect(cfg({ entryMarginPct: '0' }).entryMarginPct).toBe('0');
    expect(cfg().entryMarginPct).toBeUndefined();
  });

  it('validates protectiveStop bounds and defaults', () => {
    expect(() => cfg({ protectiveStop: { limitOffsetPercentage: '1' } })).toThrow();
    expect(() => cfg({ protectiveStop: { limitOffsetPercentage: '0' } })).toThrow();
    // The block is optional at the top level, but once present its fields default.
    expect(cfg({ protectiveStop: {} }).protectiveStop).toEqual({
      enabled: false,
      mode: 'priced',
      limitOffsetPercentage: '0.98',
      minRearmDriftPct: '0.001',
      // `notify` is the pre-existing behaviour, so an existing profile that never
      // set this leaf keeps replaying byte-identically.
      onBandBlock: 'notify',
    });
    expect(cfg().protectiveStop).toBeUndefined();
  });

  it('defaults the profit trail off, with a trail narrower than its activation', () => {
    expect(cfg().profitTrail).toBeUndefined();
    expect(cfg({ profitTrail: {} }).profitTrail).toEqual({
      enabled: false,
      activationPct: '0.05',
      trailPct: '0.03',
      ratchetMinutes: 5,
    });
  });

  it('rejects a profit trail that would arm at or below the entry price', () => {
    // The bound is trail < act / (1 + act), not trail < act: the pullback is
    // taken off the arming price entry * (1 + act), so it costs more than the
    // activation gained. At act 0.05 that boundary is 0.047619…, and 0.048
    // arms at 100 * 1.05 * 0.952 = 99.96 — under entry. Pinned because the
    // naive comparison passes every other test: the Decimal.max floor in
    // stop-level pins such a stop AT entry, so it books a break-even gross
    // sale instead of an obvious failure.
    expect(() => cfg({ profitTrail: { activationPct: '0.05', trailPct: '0.05' } })).toThrow();
    expect(() => cfg({ profitTrail: { activationPct: '0.05', trailPct: '0.08' } })).toThrow();
    expect(() => cfg({ profitTrail: { activationPct: '0.05', trailPct: '0.048' } })).toThrow();
    expect(
      cfg({ profitTrail: { activationPct: '0.05', trailPct: '0.047' } }).profitTrail?.trailPct,
    ).toBe('0.047');
  });

  it('bounds ratchetMinutes to a whole number of minutes in [1, 60]', () => {
    expect(() => cfg({ profitTrail: { ratchetMinutes: 0 } })).toThrow();
    expect(() => cfg({ profitTrail: { ratchetMinutes: 61 } })).toThrow();
    expect(() => cfg({ profitTrail: { ratchetMinutes: 1.5 } })).toThrow();
    expect(cfg({ profitTrail: { ratchetMinutes: 60 } }).profitTrail?.ratchetMinutes).toBe(60);
  });

  it('accepts a per-symbol profitTrail override', () => {
    expect(
      MomentumOverrideConfigSchema.parse({ profitTrail: { enabled: true } }).profitTrail,
    ).toEqual({ enabled: true, activationPct: '0.05', trailPct: '0.03', ratchetMinutes: 5 });
  });

  it('bounds minRearmDriftPct to a fraction in (0, 1)', () => {
    expect(() => cfg({ protectiveStop: { minRearmDriftPct: '0' } })).toThrow();
    expect(() => cfg({ protectiveStop: { minRearmDriftPct: '1' } })).toThrow();
    expect(cfg({ protectiveStop: { minRearmDriftPct: '0.01' } }).protectiveStop).toMatchObject({
      minRearmDriftPct: '0.01',
    });
  });

  it('revives a stored state written before profitHigh existed', () => {
    const parsed = MomentumStateSchema.parse({
      schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
      entryPrice: '10',
      highSinceEntry: '11',
      heldQuantity: '1',
    });
    // `.default(null)` is what keeps MOMENTUM_STATE_SCHEMA_VERSION where it is:
    // without it the revive fails and every live row needs a migrateState hop.
    expect(parsed.profitHigh).toBeNull();
    expect(parsed.schemaVersion).toBe(MOMENTUM_STATE_SCHEMA_VERSION);
  });

  it('enables the protective stop in the seeded default config', () => {
    expect(defaultMomentumConfig().protectiveStop?.enabled).toBe(true);
  });

  it('defaults the trend filter slope veto off, and bounds slopeLookbackBars at >= 1', () => {
    // Present-but-minimal block: slope veto off, lookback seeded to the doc default
    // so an unparsed worker config that omits the field still has a usable window.
    expect(cfg({ trendFilter: { enabled: true, period: 50 } }).trendFilter).toEqual({
      enabled: true,
      side: 'above',
      maType: 'sma',
      period: 50,
      requireRising: false,
      slopeLookbackBars: 10,
    });
    expect(() =>
      cfg({ trendFilter: { enabled: true, requireRising: true, slopeLookbackBars: 0 } }),
    ).toThrow();
    expect(
      cfg({ trendFilter: { enabled: true, requireRising: true, slopeLookbackBars: 5 } }).trendFilter
        ?.slopeLookbackBars,
    ).toBe(5);
  });

  it('accepts a partial override and rejects the profile-level candleInterval key', () => {
    expect(
      MomentumOverrideConfigSchema.parse({ entrySizing: { mode: 'fixed', amount: '20' } }),
    ).toEqual({
      entrySizing: { mode: 'fixed', amount: '20', percent: '' },
    });
    expect(MomentumOverrideConfigSchema.parse({ ema: { fast: 5, slow: 10 } })).toEqual({
      ema: { fast: 5, slow: 10 },
    });
    expect(() => MomentumOverrideConfigSchema.parse({ candleInterval: '5m' })).toThrow();
  });

  it('accepts per-symbol overrides of the gate and exit levers', () => {
    // A discovery-picked altcoin can tune its own trend filter, entry margin,
    // protective stop, and extension guard — each independent of the BTC-tuned
    // profile default. A scalar override passes its value through verbatim.
    expect(MomentumOverrideConfigSchema.parse({ entryMarginPct: '0.03' })).toEqual({
      entryMarginPct: '0.03',
    });
    // A partial block override is shape-valid (each leaf defaults). The API
    // stores and deep-merges the RAW override, so only the changed field lands.
    for (const override of [
      { trendFilter: { period: 100 } },
      { protectiveStop: { limitOffsetPercentage: '0.97' } },
      { entryExtension: { maxPercent: '0.25' } },
      { atrTrailingStop: { enabled: true, multiple: '2.5' } },
      { riskSizing: { enabled: true, riskPct: '0.005' } },
    ]) {
      expect(MomentumOverrideConfigSchema.safeParse(override).success).toBe(true);
    }
  });

  it('deep-merges a raw partial block override, leaving the profile fields intact', () => {
    // The real inheritance path: the stored raw override merges onto the profile
    // config, so overriding trendFilter.period keeps the profile's enabled/maType.
    const profile = cfg({ trendFilter: { enabled: true, maType: 'sma', period: 200 } });
    const merged = mergeConfig(profile, { trendFilter: { period: 100 } });
    expect(merged.trendFilter).toEqual({
      enabled: true,
      side: 'above',
      maType: 'sma',
      period: 100,
      requireRising: false,
      slopeLookbackBars: 10,
    });
  });

  it('does not throw when a partial trendFilter override enables the filter without a period', () => {
    // The #564 use case: enable the trend filter for one discovery symbol without
    // carrying period. Merged onto a profile with no trendFilter block, the raw
    // override leaves period undefined; the gate must coerce it (not feed
    // undefined to sma/ema, which throw) and hold, never crash the tick.
    const merged = mergeConfig(cfg(), { trendFilter: { enabled: true } });
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config: merged }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.entryBlocker?.reason).toBe('insufficient-history');
  });

  it('still rejects the account-wide reserve cap as a per-symbol override', () => {
    // accountCap is a cap on the account's total deployment, so a per-symbol
    // value is meaningless; the strict override keeps rejecting it.
    expect(() =>
      MomentumOverrideConfigSchema.parse({
        accountCap: { mode: 'percentOfAccount', percent: '0.5' },
      }),
    ).toThrow();
  });
});

describe('strategy assembly', () => {
  it('declares force-sell, cost-basis seeding and the override bundle, but no grid or manual buy', () => {
    expect(momentum.name).toBe('momentum');
    expect(momentum.position).toBe(momentumPositionAdapter);
    // Flatten a held position, or adopt one already in the wallet; nothing else.
    expect(momentum.capabilities.operatorActions).toEqual(['trigger-sell', 'avg-entry-price']);
    // No grid, no manual BUY: those actions are not declared.
    expect(momentum.capabilities.operatorActions).not.toContain('reset-grid');
    expect(momentum.capabilities.operatorActions).not.toContain('trigger-buy');
    expect(momentum.capabilities.operatorActions).not.toContain('manual-order');
    // Reads the override slot to receive the force-sell.
    expect(momentum.capabilities.bundleProviders).toEqual(['override']);
    expect(momentum.capabilities.needsUserDataStream).toBe(true);
    expect(momentum.capabilities.needsMiniTicker).toBe(true);
    // The profit trail moves on 1-minute closes, so a backtest must replay a held position minute by minute.
    expect(momentum.capabilities.exitsWithinCandle).toBe(true);
    expect(momentum.initialState(defaultMomentumConfig())).toEqual(initialMomentumState());
  });
});

// Macro trend filter: gates ENTRY on a long-term MA so the strategy sits out
// confirmed downtrends; the exit path never consults it. The gate compares the
// LIVE price to the MA of the candle closes, so these tests fire the EMA cross
// from CROSS_UP and drive the gate via currentPrice (above vs below the line).
describe('momentum.tick — trend filter', () => {
  it('enters on a cross-up when the filter is OFF, even below the line', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({ trendFilter: { enabled: false, period: 3 } }),
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('suppresses an entry while price is below the trend line', () => {
    // sma(3) of [10,8,14] = 10.67; live price 9 is below it -> sit out.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, period: 3 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'below-trend' } },
    ]);
    expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'below-trend' } });
    expect(out.nextState.entryBlocker?.reason).toBe('below-trend');
  });

  it("side 'below' allows an entry while price is under the trend line", () => {
    // sma(3) = 10.67; live price 9 is below it, which a below-side filter admits.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, period: 3, side: 'below' } }),
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it("side 'below' skips the rising-slope veto, so an inherited requireRising does not block it", () => {
    // With the veto applied this window is too short for period + slopeLookbackBars and the gate would hold; skipped, it enters under the line.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({
          trendFilter: { enabled: true, period: 3, side: 'below', requireRising: true },
        }),
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it("side 'below' suppresses an entry at or above the trend line as above-trend", () => {
    // sma(3) of [10,8,14] = 10.67; 14 is above and the exact line value is not under it, so both sit out.
    for (const currentPrice of ['14', new Decimal(32).div(3).toString()]) {
      const out = momentum.tick(
        mkInput({
          closes: mkCandles(CROSS_UP),
          currentPrice,
          state: flat(),
          config: cfg({ trendFilter: { enabled: true, period: 3, side: 'below' } }),
        }),
      );
      expect(out.decisions).toEqual([{ type: 'noop' }]);
      expect(out.metrics).toEqual([
        { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'above-trend' } },
      ]);
      expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'above-trend' } });
    }
  });

  it('allows an entry while price is above the trend line', () => {
    // sma(3) = 10.67; live price 14 is above it -> enter on the cross-up.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, period: 3 } }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    // An entry clears any prior blocker so the next re-block is a fresh transition.
    expect(out.nextState.entryBlocker).toBeNull();
  });

  it('fails closed with a distinct reason when the window is too short', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP), // 4 candles, period 10 unreachable
        currentPrice: '14',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, period: 10 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'insufficient-history' } },
    ]);
    expect(out.nextState.entryBlocker?.reason).toBe('insufficient-history');
  });

  it('gates with an EMA trend line too', () => {
    // ema(3) of CROSS_UP = 12; live price 9 is below it -> suppressed.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, maType: 'ema', period: 3 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('never gates an exit: an open long holds while the filter is enabled', () => {
    // Flat price: no trail hit, no cross-down -> the long rides. The exit path
    // never consults the trend filter, so enabling it injects no SELL.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: longState({ entryPrice: '100', highSinceEntry: '100', heldQuantity: '1' }),
        config: cfg({ trendFilter: { enabled: true, period: 4 } }),
      }),
    );
    const sells = out.decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');
    expect(sells).toHaveLength(0);
  });

  // Slope veto. All three reuse the proven CROSS_UP tail (['12','10','8','14'])
  // with a 2-candle prefix that only moves the sma(3) value `slopeLookbackBars`
  // back, so the EMA cross still fires on the last candle while the trend-line
  // slope is set independently. Live price 14 sits above sma(3)=(10+8+14)/3=10.67
  // in every case, so only the slope decides.
  const SLOPE_CFG = {
    enabled: true,
    maType: 'sma' as const,
    period: 3,
    requireRising: true,
    slopeLookbackBars: 3,
  };

  it('allows the entry when price is above the line and the line is rising', () => {
    // Proven CROSS_UP tail with a 1-bar slope: sma(3) now = (10+8+14)/3 = 10.67,
    // one bar back = (12+10+8)/3 = 10 -> rising. Price 14 is above the line, so
    // the entry is admitted.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          trendFilter: {
            enabled: true,
            maType: 'sma',
            period: 3,
            requireRising: true,
            slopeLookbackBars: 1,
          },
        }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
  });

  it('vetoes the entry when price is above the line but the line is falling', () => {
    // High prefix [14,14]: sma(3) three bars back = (14+14+12)/3 = 13.33 > 10.67
    // -> falling. Price is above the line, so only the slope veto can block here:
    // the bear-rally signature the price-only gate misses.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['14', '14', '12', '10', '8', '14']),
        currentPrice: '14',
        state: flat(),
        config: cfg({ trendFilter: SLOPE_CFG }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'falling-trend' } },
    ]);
    expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'falling-trend' } });
  });

  it('fails closed when the window cannot reach slopeLookbackBars back', () => {
    // 5 candles, but period 3 + slopeLookbackBars 3 = 6 needed to read the line
    // three bars back -> insufficient-history, not a falling-trend guess.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['14', '12', '10', '8', '14']),
        currentPrice: '14',
        state: flat(),
        config: cfg({ trendFilter: SLOPE_CFG }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'insufficient-history' } },
    ]);
  });

  it('leaves the price-only gate intact when requireRising is off (falling line, price above)', () => {
    // Same falling-line series, requireRising off: the slope is never consulted,
    // so price-above-line alone admits the entry. Proves the veto is opt-in and
    // the prior price-only behaviour is unchanged by default.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['14', '14', '12', '10', '8', '14']),
        currentPrice: '14',
        state: flat(),
        config: cfg({ trendFilter: { enabled: true, maType: 'sma', period: 3 } }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
  });

  it('vetoes on a falling EMA trend line too, not only SMA', () => {
    // Same falling series under an EMA line: ema(3) now = 11.92, three bars back
    // (slice [14,14,12]) = 13.33 -> falling. Price 14 is above the current line,
    // so only the EMA slope veto blocks. Covers the maType='ema' slope arm.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['14', '14', '12', '10', '8', '14']),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          trendFilter: {
            enabled: true,
            maType: 'ema',
            period: 3,
            requireRising: true,
            slopeLookbackBars: 3,
          },
        }),
      }),
    );
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'falling-trend' } },
    ]);
  });

  // The live worker reads stored config UNPARSED, so the slope fields can arrive
  // raw: missing (an older config the operator hand-extended), out of range, or a
  // wrong JSON type (a hand-edited row). The gate coerces all rather than crashing
  // or bricking. The raw casts mirror that unparsed shape, which a parsed cfg() cannot.
  const rawTrendFilter = (tf: Record<string, unknown>): MomentumConfig => ({
    ...cfg(),
    trendFilter: tf as unknown as MomentumConfig['trendFilter'],
  });

  it('defaults a missing slopeLookbackBars to 10 when requireRising is set on a raw config', () => {
    // requireRising on, slopeLookbackBars absent -> k defaults to 10, so period 2
    // needs 12 candles; the 4-candle CROSS_UP is too short -> insufficient-history.
    // Without the default, k would be undefined and the length guard would not fire.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rawTrendFilter({ enabled: true, maType: 'sma', period: 2, requireRising: true }),
      }),
    );
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'insufficient-history' } },
    ]);
  });

  it('coerces a zero slopeLookbackBars up to 1 so a hand-edited config cannot brick entries', () => {
    // slopeLookbackBars 0 (a hand edit; the schema forbids it) would make the line
    // equal itself and read as flat -> falling-trend, blocking every entry. Coerced
    // to 1, the rising CROSS_UP line (10.67 now vs 10 one bar back) admits the entry.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: rawTrendFilter({
          enabled: true,
          maType: 'sma',
          period: 3,
          requireRising: true,
          slopeLookbackBars: 0,
        }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
  });

  it('treats a raw string slopeLookbackBars as the number, not a string concatenation', () => {
    // A hand-edited JSON string "3" must coerce to 3, not make `period + "3"` a
    // string that inflates the history guard and bricks entries. Here it reads the
    // line three bars back (falling, 13.33 > 10.67) and vetoes as expected.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['14', '14', '12', '10', '8', '14']),
        currentPrice: '14',
        state: flat(),
        config: rawTrendFilter({
          enabled: true,
          maType: 'sma',
          period: 3,
          requireRising: true,
          slopeLookbackBars: '3',
        }),
      }),
    );
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'falling-trend' } },
    ]);
  });
});

// entryBlocker is the queryable per-reason suppression breadcrumb the generic
// worker path turns into action_log rows. The strategy's contract is only that a
// suppressed tick sets a stable `{reason}` and an entry clears it to null; the
// on-change append itself lives in the worker and is not exercised here.
describe('momentum.tick — entryBlocker traceability', () => {
  const trend = cfg({ trendFilter: { enabled: true, period: 3 } });

  it('holds a stable reason across repeat suppressions and switches on a different one', () => {
    // Two consecutive below-trend suppressions carry the identical reason, so the
    // worker's on-change append no-ops on the second tick.
    const a = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '9', state: flat(), config: trend }),
    );
    const b = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: a.nextState,
        config: trend,
      }),
    );
    expect(a.nextState.entryBlocker?.reason).toBe('below-trend');
    expect(b.nextState.entryBlocker?.reason).toBe(a.nextState.entryBlocker?.reason);

    // A different suppression cause (budget below minNotional) is a fresh reason,
    // so the worker would append a new row: a transition, not a no-op.
    const c = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entrySizing: { mode: 'fixed', amount: '5' } }),
      }),
    );
    expect(c.nextState.entryBlocker?.reason).toBe('min-notional');
    expect(c.nextState.entryBlocker?.reason).not.toBe(a.nextState.entryBlocker?.reason);
  });

  it('clears the blocker on entry so a later re-block is a fresh transition', () => {
    // Block: live price below the sma(3)=10.67 trend line.
    const blocked = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '9', state: flat(), config: trend }),
    );
    expect(blocked.nextState.entryBlocker?.reason).toBe('below-trend');

    // Entry: price above the line, feeding the blocked state forward. The entry
    // clears the blocker to null so the next block is a genuine null -> reason edge.
    const entered = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: blocked.nextState,
        config: trend,
      }),
    );
    expect(entered.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(entered.nextState.entryBlocker).toBeNull();
  });
});

describe('momentum.tick — extension guard', () => {
  // sma(3) over CROSS_UP's last three closes [10,8,14] = 10.6667; ema(3) = 12.
  // trendFilter stays OFF so only the extension ceiling decides.
  it('enters on a cross-up when the guard is OFF, even far above the baseline', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({ entryExtension: { enabled: false, period: 3 } }),
      }),
    );
    expect(out.decisions[0]?.type).toBe('place-order');
  });

  it('suppresses an entry when price is stretched above the baseline ceiling', () => {
    // sma(3)=10.6667; ceiling = 10.6667 * 1.2 = 12.8; live price 14 is above it.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          entryExtension: { enabled: true, maType: 'sma', period: 3, maxPercent: '0.2' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      { name: 'momentum.skip', value: 1, tags: { side: 'entry', reason: 'overextended' } },
    ]);
    expect(out.nextState).toEqual({ ...flat(), entryBlocker: { reason: 'overextended' } });
    expect(out.nextState.entryBlocker?.reason).toBe('overextended');
  });

  it('allows an entry when price is within the baseline ceiling', () => {
    // ceiling = 10.6667 * 1.2 = 12.8; live price 12 is below it -> enter.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '12',
        state: flat(),
        config: cfg({
          entryExtension: { enabled: true, maType: 'sma', period: 3, maxPercent: '0.2' },
        }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(out.nextState.entryBlocker).toBeNull();
  });

  it('fails closed with its own extension-insufficient-history when the window is shorter than the period', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP), // 4 candles, period 10 unreachable
        currentPrice: '14',
        state: flat(),
        config: cfg({ entryExtension: { enabled: true, period: 10 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics).toEqual([
      {
        name: 'momentum.skip',
        value: 1,
        tags: { side: 'entry', reason: 'extension-insufficient-history' },
      },
    ]);
    expect(out.nextState.entryBlocker?.reason).toBe('extension-insufficient-history');
  });

  it('measures extension against an EMA baseline too', () => {
    // ema(3) of CROSS_UP = 12; ceiling = 12 * 1.05 = 12.6; live price 14 exceeds it.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '14',
        state: flat(),
        config: cfg({
          entryExtension: { enabled: true, maType: 'ema', period: 3, maxPercent: '0.05' },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.entryBlocker?.reason).toBe('overextended');
  });

  it('never gates an exit: an open long holds while the guard is enabled', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: longState({ entryPrice: '100', highSinceEntry: '100', heldQuantity: '1' }),
        config: cfg({ entryExtension: { enabled: true, period: 3, maxPercent: '0.001' } }),
      }),
    );
    const sells = out.decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');
    expect(sells).toHaveLength(0);
  });

  it('runs after the trend gate: a below-trend sit-out reports below-trend, not overextended', () => {
    // Price 9 is below sma(3)=10.6667, so the trend gate vetoes first; the
    // extension ceiling is never consulted.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(CROSS_UP),
        currentPrice: '9',
        state: flat(),
        config: cfg({
          trendFilter: { enabled: true, maType: 'sma', period: 3 },
          entryExtension: { enabled: true, maType: 'sma', period: 3, maxPercent: '0.001' },
        }),
      }),
    );
    expect(out.nextState.entryBlocker?.reason).toBe('below-trend');
  });

  it('coerces an unparsed non-numeric period to the default and fails closed on the short window', () => {
    // The live worker stores config unparsed: period arrives as a raw string.
    // parseInt('x') is NaN -> falls back to 50, which the 4-candle window cannot
    // reach -> insufficient-history rather than a guess.
    const config = {
      ...cfg(),
      entryExtension: { enabled: true, period: 'x', maxPercent: '0.2' },
    } as unknown as MomentumConfig;
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config }),
    );
    expect(out.nextState.entryBlocker?.reason).toBe('extension-insufficient-history');
  });

  it('coerces a finite-but-below-2 period to the default, failing closed on the short window', () => {
    // period 1 is a degenerate baseline; the >= 2 floor sends it to 50, which the
    // 4-candle window cannot reach -> extension-insufficient-history.
    const config = {
      ...cfg(),
      entryExtension: { enabled: true, period: 1, maxPercent: '0.2' },
    } as unknown as MomentumConfig;
    const out = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config }),
    );
    expect(out.nextState.entryBlocker?.reason).toBe('extension-insufficient-history');
  });

  it('falls back to the default ceiling when maxPercent is non-positive or malformed', () => {
    // Fallback ceiling = sma(3)=10.6667 * (1 + 0.4) = 14.93; live price 12 is
    // within it -> enter. Covers both the <=0 and the throw coercion branches.
    const zero = {
      ...cfg(),
      entryExtension: { enabled: true, period: 3, maxPercent: '0' },
    } as unknown as MomentumConfig;
    const malformed = {
      ...cfg(),
      entryExtension: { enabled: true, period: 3, maxPercent: 'abc' },
    } as unknown as MomentumConfig;
    for (const config of [zero, malformed]) {
      const out = momentum.tick(
        mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '12', state: flat(), config }),
      );
      expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    }
  });

  it('applies field defaults when an unparsed extension block omits period or maxPercent', () => {
    // period omitted -> 50, which the 4-candle window cannot reach -> fail closed.
    const noPeriod = {
      ...cfg(),
      entryExtension: { enabled: true, maxPercent: '0.2' },
    } as unknown as MomentumConfig;
    expect(
      momentum.tick(
        mkInput({
          closes: mkCandles(CROSS_UP),
          currentPrice: '14',
          state: flat(),
          config: noPeriod,
        }),
      ).nextState.entryBlocker?.reason,
    ).toBe('extension-insufficient-history');
    // maxPercent omitted -> 0.4 ceiling (sma(3)=10.6667 * 1.4 = 14.93); price 12 within -> enter.
    const noMax = {
      ...cfg(),
      entryExtension: { enabled: true, period: 3 },
    } as unknown as MomentumConfig;
    expect(
      momentum.tick(
        mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '12', state: flat(), config: noMax }),
      ).decisions[0],
    ).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
  });
});

// The -2010 storm, at the strategy boundary. A deleted profile's protective stop
// was left resting on Binance and adopted into this profile; it LOCKS the whole
// position, so a stop sized from the tracked quantity can never fill — Binance
// answers -2010 to every attempt, and a stop re-derived each tick is re-sent
// forever. The strategy must not emit it at all.
describe('protective stop — a foreign resting SELL holding the base', () => {
  const FOREIGN = psOrder({ orderId: 999, clientOrderId: 'legacy-deleted-profile-stop' });
  const NO_FREE_BASE = {
    USDT: QUOTE_BALANCE,
    BTC: { asset: 'BTC', free: new Decimal('0'), locked: new Decimal('1') },
  };

  it('findForeignRestingSell matches only a live SELL that is not ours', () => {
    const ours = protectiveStopClientOrderId('p1', 'BTCUSDT');
    expect(findForeignRestingSell([FOREIGN], ours, 'BTCUSDT')?.orderId).toBe(999);
    expect(
      findForeignRestingSell([psOrder({ clientOrderId: ours })], ours, 'BTCUSDT'),
    ).toBeUndefined();
    expect(findForeignRestingSell([psOrder({ side: 'BUY' })], ours, 'BTCUSDT')).toBeUndefined();
    expect(
      findForeignRestingSell([psOrder({ status: 'FILLED' })], ours, 'BTCUSDT'),
    ).toBeUndefined();
    expect(
      findForeignRestingSell(
        [psOrder({ clientOrderId: 'x', status: 'PARTIALLY_FILLED' })],
        ours,
        'BTCUSDT',
      )?.orderId,
    ).toBe(555);
    expect(findForeignRestingSell([], ours, 'BTCUSDT')).toBeUndefined();
  });

  it('refuses to place the stop, and neither cancels the foreign order nor blocks entries', () => {
    const out = armOut(
      armInput({ openOrders: [FOREIGN], balances: NO_FREE_BASE }),
      longState(),
      HIGH,
    );
    // No place (it could only be rejected) and NO cancel: `openOrders` is a TTL
    // cache that can be stale, and cancelling an order we did not place could
    // strip the operator's own protection.
    expect(out.decisions).toEqual([]);
    expect(out.blocker).toMatchObject({
      reason: 'base-locked-by-foreign-order',
      detail: { foreignOrderId: 999, required: '1.000', free: '0' },
    });
  });

  // FAIL OPEN, deliberately. A cold or malformed `account-info` degrades to an
  // unreadable snapshot (`readable: false`): that is "we cannot read the wallet",
  // not "zero free". Reading it as zero would refuse the stop on every symbol the
  // moment Redis went cold — an unprotected open position, strictly worse than the
  // single Binance rejection this guard exists to avoid. The executor's own
  // pre-flight fails open on the same input and is the backstop. An absent line in
  // a READABLE map is a different claim (a hard zero) and is covered separately.
  it('an UNREADABLE wallet still arms the stop — refusing needs proof', () => {
    const out = armOut(
      armInput({ openOrders: [FOREIGN], balances: {}, readable: false }),
      longState(),
      HIGH,
    );
    expect(out.blocker).toBeNull();
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'SELL' } });
  });

  // Two momentum profiles on one symbol each see the other's stop as foreign. The
  // refusal must not deadlock them: while the wallet can fund both stops, both arm.
  it('still arms when the free base covers the stop despite a foreign resting SELL', () => {
    const out = armOut(
      armInput({
        openOrders: [FOREIGN],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('5'), locked: new Decimal('1') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.blocker).toBeNull();
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'SELL' } });
  });

  // Our OWN resting stop locks the base too, but we cancel it in the same batch,
  // which frees it before the replacement is sent — no refusal is owed there.
  it('re-prices our own resting stop even with zero free base', () => {
    const out = armOut(
      armInput({
        openOrders: [psOrder({ stopPrice: '80.00' })],
        balances: NO_FREE_BASE,
      }),
      longState(),
      HIGH,
    );
    expect(out.blocker).toBeNull();
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
    expect(out.decisions[0]).toMatchObject({ cancelOrderId: 555 });
  });

  it('the held-long tick records the blocker on state and emits no order', () => {
    const out = momentum.tick(
      armInput({ openOrders: [FOREIGN], balances: NO_FREE_BASE, state: longState() }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('base-locked-by-foreign-order');
    // Scope: the stop-arm only. The position stays open and the entry path is
    // untouched — this never suppresses an entry.
    expect(out.nextState.entryPrice).toBe('100');
    expect(out.nextState.entryBlocker).toBeNull();
  });

  it('logs a stop still covered at its previous level at info, not warn', () => {
    // The exchange band refuses the re-price while our own stop keeps resting at
    // the old trigger, so the position IS covered. A winning trail can sit
    // outside the band for hours; warning every tick through it is how the real
    // "no stop at all" warning gets skimmed past.
    const out = momentum.tick(
      armInput({
        openOrders: [psOrder({ stopPrice: '80.00' })],
        filters: {
          ...FILTERS,
          percentPriceBySide: {
            askMultiplierUp: '5',
            askMultiplierDown: '0.99',
            bidMultiplierUp: '5',
            bidMultiplierDown: '0.2',
            avgPriceMins: 5,
          },
        },
      }),
    );
    // Neither half of the re-arm goes out, and the resting stop is left alone.
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toMatchObject({
      reason: 'price-outside-exchange-band',
      detail: { guarded: true },
    });
    // The WHOLE array, not `logs[0]`: the point of the branch is that no warn
    // is emitted, and indexing the first entry would still pass if a second one
    // arrived carrying it.
    expect(out.logs).toEqual([
      {
        level: 'info',
        message: 'momentum: protective stop held at its previous level',
        context: expect.objectContaining({
          symbol: 'BTCUSDT',
          reason: 'price-outside-exchange-band',
          guarded: true,
        }),
      },
    ]);
  });

  it('clears the blocker on the tick the stop finally arms', () => {
    const blocked = longState({
      protectiveStopBlocker: { reason: 'base-locked-by-foreign-order' },
    });
    const out = momentum.tick(armInput({ state: blocked }));
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'SELL' } });
  });
});

// Standing down entirely is an all-or-nothing answer to a partial problem: a
// ghost order that locks 2.4% of the base leaves 97.6% protectable, and today
// none of it is protected.
describe('protective stop — a foreign order locking PART of the base (#613)', () => {
  const GHOST = psOrder({
    orderId: 999,
    clientOrderId: 'legacy-deleted-profile-stop',
    origQty: '0.0085',
  });

  it('arms on the FREE remainder instead of protecting nothing', () => {
    // Live shape: held 0.3526, free 0.3441, the ghost locks 0.0085 (2.4%).
    const out = armOut(
      armInput({
        openOrders: [GHOST],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0.3441'), locked: new Decimal('0.0085') },
        },
      }),
      longState({ heldQuantity: '0.3526' }),
      HIGH,
    );
    // 0.3441 floored to stepSize 0.001 = 0.344; notional at the 93.10 limit leg is 0.344 × 93.10 = 32.03 ≥ 10.
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'SELL', reason: 'protective-stop' },
      params: { type: 'STOP_LOSS_LIMIT', quantity: '0.344', stopPrice: '95.00' },
    });
  });

  // Regression lock on the EXISTING stand-down: with nothing usable free there is
  // no partial stop to arm, so refusing (and saying why) stays correct.
  it('stands down with a blocker when the free remainder is zero', () => {
    const out = armOut(
      armInput({
        openOrders: [psOrder({ orderId: 999, clientOrderId: 'legacy-deleted-profile-stop' })],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0'), locked: new Decimal('1') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions).toEqual([]);
    expect(out.blocker?.reason).toBe('base-locked-by-foreign-order');
  });

  // No foreign order to blame: the wallet simply holds less base than the tracked position (drift, a withdrawal, or coins locked by an order this profile cannot see). Silence here is the same defect as the foreign-lock silence, so it gets its own blocker — and the resting stop is LEFT alone: cancelling a live stop we merely cannot resize strips real protection from an open position.
  it('blocks (and keeps the resting stop) when the free base is below the exchange minimum', () => {
    // Our own stop rests on a dust 0.001 and the wallet holds nothing else, so the
    // most we could re-commit is 0.001 — below minNotional at the 93.10 limit leg.
    const out = armOut(
      armInput({
        openOrders: [psOrder({ origQty: '0.001' })],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0'), locked: new Decimal('0.001') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions).toEqual([]);
    expect(out.blocker).toMatchObject({
      reason: 'base-below-exchange-minimum',
      detail: { required: '1.000', free: '0', available: '0.001' },
    });
  });

  it('blocks with base-short-of-tracked-position when no base is free at all', () => {
    const out = armOut(
      armInput({
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0'), locked: new Decimal('0') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions).toEqual([]);
    expect(out.blocker?.reason).toBe('base-short-of-tracked-position');
  });

  it('stands down with a blocker when the free remainder is below minNotional', () => {
    // free 0.05 × stop 95 = 4.75 < minNotional 10 ⇒ no armable partial stop.
    const out = armOut(
      armInput({
        openOrders: [GHOST],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0.05'), locked: new Decimal('0.95') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions).toEqual([]);
    expect(out.blocker?.reason).toBe('base-locked-by-foreign-order');
  });
});

describe('protective stop — quantity drift on the resting stop (#613)', () => {
  it('re-arms at the full quantity when the resting stop is materially undersized', () => {
    // Our stop was armed at 0.100 while a foreign order locked the rest; that lock
    // has cleared, so the desired quantity is the full 1.000. The trigger is
    // UNCHANGED (95.00), so the price-drift band does not fire — and quantity is
    // never compared, leaving 90% of the position unprotected forever.
    const out = armOut(
      armInput({
        openOrders: [psOrder({ origQty: '0.100', stopPrice: '95.00' })],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0.9'), locked: new Decimal('0.1') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
    expect(out.decisions[0]).toMatchObject({
      params: { type: 'STOP_LOSS_LIMIT', quantity: '1.000', stopPrice: '95.00' },
    });
  });
});

// An UNREADABLE wallet (a cold or malformed account-info degrades the balance map
// to `{}`) is ignorance, not a zero balance: the arm must fall back on the tracked
// position rather than leave an open holding undefended. But a base line ABSENT
// from a POPULATED map is Binance stating we hold none of it — arming the tracked
// quantity there is an unfundable order, rejected -2010 on every tick.
describe('protective stop — unknown wallet vs known-zero base', () => {
  it('refuses to arm when the base line is absent from a populated map', () => {
    const out = armOut(armInput({ balances: { USDT: QUOTE_BALANCE } }), longState(), HIGH);
    expect(out.decisions).toEqual([]);
    expect(out.blocker?.reason).toBe('base-short-of-tracked-position');
  });

  it('refuses to arm on a known-zero base line even when our own stop rests', () => {
    // The account snapshot outranks the TTL-cached openOrders view: base locked by
    // a live stop would show as a PRESENT line with locked>0, so an absent line
    // means that stop already filled. Arming its quantity is an unfundable order.
    const out = armOut(
      armInput({ openOrders: [psOrder()], balances: { USDT: QUOTE_BALANCE } }),
      longState(),
      HIGH,
    );
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(false);
    expect(out.blocker).toBeDefined();
  });

  it('still fails OPEN on the tracked position when the snapshot is unreadable', () => {
    const out = armOut(armInput({ balances: {}, readable: false }), longState(), HIGH);
    expect(out.blocker).toBeNull();
    expect(out.decisions).toEqual([
      {
        type: 'place-order',
        intent: {
          symbol: 'BTCUSDT',
          side: 'SELL',
          reason: 'protective-stop',
          clientOrderId: PS_CID,
        },
        params: {
          type: 'STOP_LOSS_LIMIT',
          stopPrice: '95.00',
          price: '93.10',
          quantity: '1.000',
          timeInForce: 'GTC',
        },
      },
    ]);
  });

  it('arms the free remainder when the base line is present but short', () => {
    const out = armOut(
      armInput({
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('0.4'), locked: new Decimal('0') },
        },
      }),
      longState(),
      HIGH,
    );
    expect(out.decisions[0]).toMatchObject({
      params: { type: 'STOP_LOSS_LIMIT', quantity: '0.400' },
    });
  });
});

// ---------------------------------------------------------------------------
// Profit-side ratchet, end to end through tick()
// ---------------------------------------------------------------------------

const MINUTE = 60_000;

/** 1m candles from `startMs`, one per minute, all closed. */
const min1 = (startMs: number, closes: readonly string[]): Candle[] =>
  closes.map((c, i) => ({
    openTimeMs: startMs + i * MINUTE,
    closeTimeMs: startMs + (i + 1) * MINUTE,
    open: c,
    high: c,
    low: c,
    close: c,
    volume: '1',
    isClosed: true,
  }));

// Trading-interval candles flat at the entry price: no EMA cross either way, so
// the only thing that can move is the trail. The hard leg sits at 100 * 0.95 = 95.
const HOLD_SERIES = mkCandles(['100', '100', '100', '100']);

const PROFIT_CFG = cfg({
  protectiveStop: { enabled: true },
  profitTrail: { enabled: true, activationPct: '0.05', trailPct: '0.03', ratchetMinutes: 5 },
});

// Five 1m closes ending on the 5m grid at 130 -> profitHigh 130, armed (>= 105),
// profit stop 130 * 0.97 = 126.10, well above the hard leg's 95.
const RUN_TO_130 = min1(0, ['110', '115', '120', '125', '130']);

// Epoch 0: the position opened before the first candle of every 1m window
// below, so the whole window is eligible to fold. Without it the guard reads the
// absent field as "epoch unknown" and folds nothing.
const heldLong = () => longState({ lastEntryCandleMs: 0, profitTrailSinceMs: 0 });

describe('momentum.tick — profit trail', () => {
  it('exits on the profit leg at a price the hard leg would have held through', () => {
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '125',
        state: heldLong(),
        config: PROFIT_CFG,
        oneMinute: RUN_TO_130,
      }),
    );
    expect(new Decimal('125').gt('95')).toBe(true);
    expect(out.decisions.at(-1)).toMatchObject({
      type: 'place-order',
      intent: { side: 'SELL', reason: 'exit' },
      params: { type: 'MARKET' },
    });
    expect(out.metrics[0]).toMatchObject({
      name: 'momentum.exit',
      tags: { reason: 'trailing-stop' },
    });
    expect(out.nextState.profitHigh).toBeNull();
  });

  it('persists the mark and mirrors the profit leg in the resting stop while holding', () => {
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '128',
        state: heldLong(),
        config: PROFIT_CFG,
        oneMinute: RUN_TO_130,
        balances: ARM_BALANCES,
      }),
    );
    expect(out.nextState.profitHigh).toBe('130');
    const place = out.decisions[0];
    expect(place).toMatchObject({
      type: 'place-order',
      intent: { reason: 'protective-stop' },
      params: { type: 'STOP_LOSS_LIMIT', stopPrice: '126.10' },
    });
    // A FIRST arm, so it must not be sheddable: nothing is resting behind it.
    if (place?.type !== 'place-order') throw new Error('expected place-order');
    expect(place.intent.deferrable).toBeUndefined();
  });

  it('establishes the epoch when the state carries none, folding nothing on that tick', () => {
    // An ADOPTED entry (the fill adapter has no candle window to derive an epoch
    // from) and a wallet-reconciled position both arrive with a null epoch.
    // Without establishing one the mark would stay pinned at the entry price for
    // the life of the position and the leg would never arm at all.
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '128',
        state: longState({ lastEntryCandleMs: 0, profitTrailSinceMs: null }),
        config: PROFIT_CFG,
        oneMinute: RUN_TO_130,
        balances: ARM_BALANCES,
      }),
    );
    // The newest closed 1m close in the window — the same anchor an entry tick
    // would have stamped.
    expect(out.nextState.profitTrailSinceMs).toBe(5 * MINUTE);
    // Every candle in this window opened BEFORE that epoch, so none is eligible:
    // establishing it late can only ever fold fewer closes, never seed the mark
    // with the 130 peak this position may not have held.
    expect(out.nextState.profitHigh).toBe('100');
    expect(out.decisions[0]).toMatchObject({ params: { stopPrice: '95.00' } });
  });

  it('arms on the tick after the epoch is established, from candles that follow it', () => {
    const first = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '128',
        state: longState({ lastEntryCandleMs: 0, profitTrailSinceMs: null }),
        config: PROFIT_CFG,
        oneMinute: RUN_TO_130,
        balances: ARM_BALANCES,
      }),
    );
    // Feed the persisted epoch back with a window that CONTINUES past it, which
    // is what the next real tick sees. The adopted position costs the profit leg
    // one tick, not the whole position.
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '128',
        state: first.nextState,
        config: PROFIT_CFG,
        oneMinute: min1(5 * MINUTE, ['131', '132', '133', '134', '135']),
        balances: ARM_BALANCES,
      }),
    );
    // The leg is live: it folded to 135, putting the profit stop at 135 * 0.97 =
    // 130.95, and 128 is through it. With the epoch left null the mark would
    // still be pinned at the entry price, the profit stop would sit at 97, and
    // this tick would have held — which is the whole defect.
    expect(out.decisions.at(-1)).toMatchObject({
      type: 'place-order',
      intent: { side: 'SELL', reason: 'exit' },
      params: { type: 'MARKET' },
    });
    expect(out.metrics[0]).toMatchObject({
      name: 'momentum.exit',
      tags: { reason: 'trailing-stop' },
    });
  });

  it('leaves the position untouched while the mark is below the activation threshold', () => {
    // Bucket-end close 104 < 100 * 1.05, so the hard leg's 95 still rules and a
    // price of 100 is nowhere near it.
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '100',
        state: heldLong(),
        config: PROFIT_CFG,
        oneMinute: min1(0, ['101', '102', '103', '104', '104']),
        balances: ARM_BALANCES,
      }),
    );
    expect(out.nextState.profitHigh).toBe('104');
    expect(out.decisions[0]).toMatchObject({ params: { stopPrice: '95.00' } });
  });

  it('is inert while the trail is off, mark included', () => {
    const out = momentum.tick(
      mkInput({
        closes: HOLD_SERIES,
        currentPrice: '125',
        state: heldLong(),
        config: PS_CFG,
        oneMinute: RUN_TO_130,
        balances: ARM_BALANCES,
      }),
    );
    expect(out.nextState.profitHigh).toBeNull();
    expect(out.decisions[0]).toMatchObject({ params: { stopPrice: '95.00' } });
  });

  it('spends at most 60 / ratchetMinutes placements per hour of rising price', () => {
    // The Layer-1 order-budget claim, as a gate rather than a paragraph: the
    // resting stop cannot be rewritten more often than the ratchet advances the
    // level, no matter how many times the strategy is ticked in between.
    const closes = Array.from({ length: 60 }, (_, i) => new Decimal(110).plus(i).toString());
    const window = min1(0, closes);
    let state = heldLong();
    let resting: OpenOrder | null = null;
    let placements = 0;

    for (let minute = 0; minute < 60; minute += 1) {
      const out = momentum.tick(
        mkInput({
          closes: HOLD_SERIES,
          // Stay well above the trail so the run never exits: the test measures
          // re-arm spend, not exit timing.
          currentPrice: new Decimal(200).plus(minute).toString(),
          state,
          config: PROFIT_CFG,
          oneMinute: window.slice(0, minute + 1),
          openOrders: resting === null ? [] : [resting],
          balances: ARM_BALANCES,
        }),
      );
      state = out.nextState;
      for (const d of out.decisions) {
        if (
          (d.type !== 'place-order' && d.type !== 'replace-order') ||
          d.params.type !== 'STOP_LOSS_LIMIT'
        ) {
          continue;
        }
        placements += 1;
        resting = psOrder({
          stopPrice: d.params.stopPrice,
          price: d.params.price,
          origQty: d.params.quantity,
        });
      }
    }

    // The first arm lands on the hard leg before the trail has any mark, then
    // one re-price per 5m bucket end — 12 of them in the hour.
    expect(placements).toBe(13);
    expect(placements).toBeLessThanOrEqual(1 + 60 / 5);
  });
});

// The failure this guards: a held position whose recomputed stop falls under
// Binance's PERCENT_PRICE_BY_SIDE ask floor. The arm cancels the resting stop,
// the replacement comes back -1013, and the pair is re-derived every tick with
// the position unguarded. The band and tick size are a real low-priced pair's,
// so the arithmetic below exercises tick-grid rounding rather than round
// numbers that hide it.
describe('momentum.tick — protective stop outside the exchange price band', () => {
  const BAND_FILTERS: SymbolInfo['filters'] = {
    minNotional: '5',
    tickSize: '0.001',
    stepSize: '0.01',
    minQty: '0.01',
    maxQty: '92141578',
    minPrice: '0.001',
    maxPrice: '10000',
    percentPriceBySide: {
      bidMultiplierUp: '1.1',
      bidMultiplierDown: '0.5',
      askMultiplierUp: '2',
      askMultiplierDown: '0.9',
      avgPriceMins: 5,
    },
  };

  const BAND_CFG = cfg({
    trailingStopPct: '0.15',
    protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
  });

  // Flat and below the position's high-water mark. The trail ratchets on the
  // closed candle, so a flat series pins the trigger to `highSinceEntry` and
  // leaves each case's reference price as the only variable.
  const BAND_SERIES = ['8.4', '8.4', '8.4', '8.4'];

  const heldPosition = (over: Partial<MomentumState> = {}): MomentumState =>
    longState({ entryPrice: '8.416', highSinceEntry: '8.779', heldQuantity: '3.13', ...over });

  const RESTING = psOrder({ stopPrice: '7.300', price: '7.154', origQty: '3.13' });

  const bandInput = (
    currentPrice: string,
    over: Partial<InputOpts> = {},
  ): TickInput<MomentumConfig, MomentumState, MomentumBundle> =>
    mkInput({
      closes: mkCandles(BAND_SERIES),
      currentPrice,
      state: heldPosition(),
      config: BAND_CFG,
      filters: BAND_FILTERS,
      openOrders: [RESTING],
      balances: {
        USDT: QUOTE_BALANCE,
        BTC: { asset: 'BTC', free: new Decimal('0'), locked: new Decimal('3.13') },
      },
      ...over,
    });

  it('emits neither the place nor the cancel, and records why on state', () => {
    // trailingStopPct 0.15 against highSinceEntry 8.779 resolves the 7.462 /
    // 7.312 pair the live order carried. Binance's floor is 8.8320 * 0.9 =
    // 7.9488, so both legs sit under it and -1013 is the only possible answer.
    const out = momentum.tick(bandInput('8.8320'));
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('price-outside-exchange-band');
    expect(out.nextState.protectiveStopBlocker?.detail).toMatchObject({
      stopPrice: '7.462',
      price: '7.312',
      floor: '7.9488',
      avgPriceMins: 5,
      terminal: false,
    });
    // The position itself is untouched: this gates the stop-arm, not the trade.
    expect(out.nextState.heldQuantity).toBe('3.13');
  });

  it('persists the refusal through the state schema unchanged', () => {
    // The schema's reason enum is a hand-copy of the core vocabulary. Nothing
    // parses persisted momentum state through it at runtime, so the tests here
    // are where the copy is exercised as data rather than as a type. Assert a
    // blocker is there first: with both sides null the round trip passes just
    // as well with the band check deleted.
    const out = momentum.tick(bandInput('8.8320'));
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('price-outside-exchange-band');
    expect(MomentumStateSchema.parse(out.nextState).protectiveStopBlocker).toEqual(
      out.nextState.protectiveStopBlocker,
    );
  });

  it('accepts every reason the core vocabulary defines, not just this one', () => {
    // The hand-copy above is only safe while it stays complete. `tsc` already
    // rejects a narrowed enum where tick.ts assigns the core blocker into
    // MomentumState, but it points at that assignment; driving the loop off the
    // exported list fails here too, naming the reason that went missing.
    for (const reason of PROTECTIVE_STOP_BLOCKER_REASONS) {
      const parsed = MomentumStateSchema.parse({
        ...heldPosition(),
        protectiveStopBlocker: { reason },
      });
      expect(parsed.protectiveStopBlocker).toEqual({ reason });
    }
    // Without this the loop above survives the enum being widened to z.string(),
    // which is a plausible repair when a parse blows up somewhere else.
    expect(() =>
      MomentumStateSchema.parse({
        ...heldPosition(),
        protectiveStopBlocker: { reason: 'not-a-real-reason' },
      }),
    ).toThrow();
  });

  it('accepts every entry-sizing skip as an entryBlocker reason', () => {
    // The enum spreads `ENTRY_SIZING_SKIPS` rather than copying it, so this loop can no
    // longer fail on drift — the two lists are one list. It is kept because the assertion
    // below still can: nothing else here notices the enum being widened to `z.string()`, a
    // plausible repair when a parse blows up somewhere else, and a widened enum would accept
    // any string the worker handed it while every skip below still round-tripped.
    for (const reason of ENTRY_SIZING_SKIPS) {
      const parsed = MomentumStateSchema.parse({ ...heldPosition(), entryBlocker: { reason } });
      expect(parsed.entryBlocker).toEqual({ reason });
    }
    // Without this the loop above survives the enum being widened to z.string().
    expect(() =>
      MomentumStateSchema.parse({
        ...heldPosition(),
        entryBlocker: { reason: 'not-a-real-reason' },
      }),
    ).toThrow();
  });

  it('warns, rather than informs, when the deferral leaves nothing covering the position', () => {
    // Same refusal, no resting stop to fall back on. This is the branch the
    // quieter guarded case exists to stay out of the way of: nothing covers the
    // position, so it has to reach the operator at warn.
    const out = momentum.tick(
      bandInput('8.8320', {
        openOrders: [],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('3.13'), locked: new Decimal('0') },
        },
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker).toMatchObject({
      reason: 'price-outside-exchange-band',
      detail: { guarded: false },
    });
    expect(out.logs).toEqual([
      {
        level: 'warn',
        message: 'momentum: protective stop not armed',
        context: expect.objectContaining({
          symbol: 'BTCUSDT',
          reason: 'price-outside-exchange-band',
          guarded: false,
        }),
      },
    ]);
  });

  it('re-arms and clears the blocker once the reference falls back into range', () => {
    // 7.312 / 0.9 = 8.1244 is the highest reference this stop can be placed at.
    const out = momentum.tick(
      bandInput('8.10', {
        state: heldPosition({
          protectiveStopBlocker: { reason: 'price-outside-exchange-band' },
        }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
    expect(out.decisions[0]).toMatchObject({
      type: 'replace-order',
      params: { stopPrice: '7.462', price: '7.312', quantity: '3.13' },
    });
  });

  it('is unchanged on a symbol Binance publishes no band for', () => {
    const { percentPriceBySide: _absent, ...noBand } = BAND_FILTERS;
    const out = momentum.tick(bandInput('8.8320', { filters: noBand }));
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
  });

  it('onBandBlock notify is the default and leaves the refusal in place', () => {
    // Stated explicitly so the default can never drift to a mode that changes
    // what an existing profile does.
    expect(BAND_CFG.protectiveStop?.onBandBlock).toBe('notify');
    const out = momentum.tick(bandInput('8.8320'));
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('price-outside-exchange-band');
  });

  it('onBandBlock clamp raises the stop until the exchange will take the order', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'clamp',
          },
        }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
    const place = out.decisions[0];
    if (place?.type !== 'replace-order') throw new Error('expected a replace-order');
    const params = place.params as { stopPrice: string; price: string };
    // The trigger moved off the operator's 7.462 to the exchange floor.
    expect(params.stopPrice).toBe('8.193');
    // The one criterion that decides whether Binance accepts it: the LIMIT leg,
    // the lower of the two, must clear `reference * askMultiplierDown`.
    expect(new Decimal(params.price).gte(new Decimal('8.8320').mul('0.9'))).toBe(true);
  });

  // Fast fall: last trade 0.780, but the 1m highs five minutes back were 0.828, so the exchange's 5-minute average is far above the last trade. Flooring from the last trade alone priced the limit leg at 0.630, under the real floor, and the order was refused -1013.
  it('onBandBlock clamp floors against the recent 1m high, not the last trade, in a fast fall', () => {
    const minute = (closeTimeMs: number, high: string): Candle => ({
      openTimeMs: closeTimeMs - 60_000,
      closeTimeMs,
      open: high,
      high,
      low: '0.780',
      close: '0.780',
      volume: '1',
      isClosed: true,
    });
    const out = momentum.tick(
      bandInput('0.780', {
        config: cfg({
          trailingStopPct: '0.3',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98', onBandBlock: 'clamp' },
        }),
        closes: mkCandles(['0.8', '0.8', '0.8', '0.8']),
        state: heldPosition({ entryPrice: '0.830', highSinceEntry: '0.800', heldQuantity: '100' }),
        openOrders: [],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('100'), locked: new Decimal('0') },
        },
        filters: {
          ...BAND_FILTERS,
          percentPriceBySide: { ...BAND_FILTERS.percentPriceBySide!, askMultiplierDown: '0.8' },
        },
        oneMinute: [minute(-600_000, '0.900'), minute(-120_000, '0.828')],
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    const place = out.decisions[0];
    if (place?.type !== 'place-order') throw new Error('expected a place-order');
    const params = place.params as { stopPrice: string; price: string };
    expect(new Decimal(params.price).gte(new Decimal('0.828').mul('0.8'))).toBe(true);
    // The 0.900 high closed more than 5 minutes before the last traded candle opened, so the standing average no longer holds it and it must not lift the floor further.
    expect(new Decimal(params.price).lt(new Decimal('0.900').mul('0.8'))).toBe(true);
  });

  // One price step is 0.44% of 0.0228 here. Rounding the clamped trigger down and then its limit down again left the limit at 0.0183, only 0.33% above the 0.01824 band floor, so the exchange refused it once its average moved to 0.0229. Rounding both legs up keeps the limit at or above reference x 0.8 x 1.01.
  it('onBandBlock clamp keeps its whole margin on a coarse price grid', () => {
    const out = momentum.tick(
      bandInput('0.0228', {
        config: cfg({
          trailingStopPct: '0.3',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98', onBandBlock: 'clamp' },
        }),
        closes: mkCandles(['0.0228', '0.0228', '0.0228', '0.0228']),
        state: heldPosition({
          entryPrice: '0.0190',
          highSinceEntry: '0.0228',
          heldQuantity: '600',
        }),
        openOrders: [],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('600'), locked: new Decimal('0') },
        },
        filters: {
          ...BAND_FILTERS,
          tickSize: '0.0001',
          minPrice: '0.0001',
          percentPriceBySide: { ...BAND_FILTERS.percentPriceBySide!, askMultiplierDown: '0.8' },
        },
      }),
    );
    const place = out.decisions[0];
    if (place?.type !== 'place-order') throw new Error('expected a place-order');
    const params = place.params as { stopPrice: string; price: string };
    expect(params.stopPrice).toBe('0.0189');
    expect(params.price).toBe('0.0185');
    expect(new Decimal(params.price).gte(new Decimal('0.0228').mul('0.8').mul('1.01'))).toBe(true);
  });

  // The 0.960 high lifts the floor to 0.7915, above the 0.780 last trade. A trigger at or above the market fires on contact, so the clamp must stand aside rather than market-sell a position seconds after a dip entry.
  it('onBandBlock clamp never sells when the raised floor would sit above the last trade', () => {
    const out = momentum.tick(
      bandInput('0.780', {
        config: cfg({
          trailingStopPct: '0.3',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98', onBandBlock: 'clamp' },
        }),
        closes: mkCandles(['0.8', '0.8', '0.8', '0.8']),
        state: heldPosition({ entryPrice: '0.970', highSinceEntry: '0.800', heldQuantity: '100' }),
        openOrders: [],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('100'), locked: new Decimal('0') },
        },
        filters: {
          ...BAND_FILTERS,
          percentPriceBySide: { ...BAND_FILTERS.percentPriceBySide!, askMultiplierDown: '0.8' },
        },
        oneMinute: [
          {
            openTimeMs: -180_000,
            closeTimeMs: -120_000,
            open: '0.960',
            high: '0.960',
            low: '0.780',
            close: '0.780',
            volume: '1',
            isClosed: true,
          },
        ],
      }),
    );
    expect(out.nextState.heldQuantity).toBe('100');
    expect(out.metrics).not.toContainEqual(expect.objectContaining({ name: 'momentum.exit' }));
    expect(JSON.stringify(out.decisions)).not.toContain('"reason":"exit"');
  });

  const CLAMP_CFG = cfg({
    trailingStopPct: '0.15',
    protectiveStop: { enabled: true, limitOffsetPercentage: '0.98', onBandBlock: 'clamp' },
  });

  it('never lets the clamped level fire the in-process exit, at any reference', () => {
    // The one direction the clamp could break a position outright. It only ever
    // RAISES the trail, and it raises it toward the same price the trail is
    // compared against — so if the floor ever reached the reference, enabling
    // clamp would market-sell every held position on the next tick. It cannot:
    // `askMultiplierDown / limitOffset x margin` is 0.928 here, and
    // `clampStopToExchangeFloor` declines outright when the floor is not strictly
    // below the reference. Swept rather than sampled because the margin is
    // arithmetic that holds for today's bands, not by construction.
    for (const price of ['8.8320', '8.20', '8.1245', '8.00']) {
      const out = momentum.tick(bandInput(price, { config: CLAMP_CFG }));
      expect(out.decisions.map((d) => d.type)).not.toContain('noop');
      expect(out.decisions).not.toContainEqual(
        expect.objectContaining({ intent: expect.objectContaining({ reason: 'exit' }) }),
      );
      expect(out.nextState.heldQuantity).toBe('3.13');
    }
  });

  it('still exits at the operator level, which is where the clamp goes inert', () => {
    // At a reference of 7.40 the floor is 6.86, well under the configured 7.462,
    // so the clamp returns the level untouched and the two modes must agree
    // exactly. A clamp that moved this boundary would be selling at a level the
    // operator never chose.
    for (const config of [CLAMP_CFG, BAND_CFG]) {
      const out = momentum.tick(bandInput('7.40', { config }));
      // The exit fuses with the retraction of the resting stop, so the close rides the replacement's successor intent rather than a standalone placement.
      expect(out.decisions).toContainEqual(
        expect.objectContaining({
          type: 'replace-order',
          cancelOrderId: 555,
          intent: expect.objectContaining({ side: 'SELL', reason: 'exit' }),
          params: expect.objectContaining({ type: 'MARKET', quantity: '3.13' }),
        }),
      );
      expect(out.metrics).toContainEqual({
        name: 'momentum.exit',
        value: 1,
        tags: { reason: 'trailing-stop' },
      });
      expect(out.nextState.heldQuantity).toBeNull();
    }
  });

  it('marks the refusal terminal when the limit offset can never clear the floor', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.9' },
        }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker?.detail).toMatchObject({ terminal: true });
  });

  const TRAIL_BOUNDS = {
    minTrailingAboveDelta: 10,
    maxTrailingAboveDelta: 2000,
    minTrailingBelowDelta: 10,
    maxTrailingBelowDelta: 2000,
  };

  it('onBandBlock native-trail hands the operator distance to Binance instead of tightening it', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        filters: { ...BAND_FILTERS, trailingDelta: TRAIL_BOUNDS },
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'native-trail',
          },
        }),
      }),
    );
    expect(out.nextState.protectiveStopBlocker).toBeNull();
    expect(out.decisions.map((d) => d.type)).toEqual(['replace-order']);
    const place = out.decisions[0];
    if (place?.type !== 'replace-order') throw new Error('expected a replace-order');
    // `trailingStopPct: 0.15` straight through as 1500 bips: the distance the
    // operator configured, where `clamp` would have moved the trigger to 8.193
    // and left barely 7% of room.
    expect(place.params).toEqual({
      type: 'STOP_LOSS',
      quantity: '3.13',
      trailingDelta: 1500,
    });
  });

  it('sends a first native trail as unskippable, with no stop left resting behind it', () => {
    // The re-arm case above carries `deferrable`, because the stop it replaces
    // keeps resting until the paired cancel lands. A FIRST arm has no such
    // fallback: skipping it on an exhausted order budget leaves the position
    // with nothing at all, so the flag must be absent here.
    const out = momentum.tick(
      bandInput('8.8320', {
        openOrders: [],
        balances: {
          USDT: QUOTE_BALANCE,
          BTC: { asset: 'BTC', free: new Decimal('3.13'), locked: new Decimal('0') },
        },
        filters: { ...BAND_FILTERS, trailingDelta: TRAIL_BOUNDS },
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'native-trail',
          },
        }),
      }),
    );
    expect(out.decisions.map((d) => d.type)).toEqual(['place-order']);
    const place = out.decisions[0];
    if (place?.type !== 'place-order') throw new Error('expected a place-order');
    expect(place.intent.deferrable).toBeUndefined();
    expect(place.params).toEqual({
      type: 'STOP_LOSS',
      quantity: '3.13',
      trailingDelta: 1500,
    });
  });

  it('falls back to the refusal when the symbol publishes no TRAILING_DELTA bounds', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'native-trail',
          },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('price-outside-exchange-band');
  });
  // The two escapes leave no blocker behind — nothing was refused in the end —
  // so a metric is the only trace that the stop resting at Binance is not the
  // one the operator configured.
  it('reports the clamp as a band adjustment on the metric series', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'clamp',
          },
        }),
      }),
    );
    expect(out.metrics).toContainEqual({
      name: 'protective_stop_band_adjusted',
      value: 1,
      tags: { symbol: 'BTCUSDT', reason: 'floor-clamped' },
    });
  });

  it('reports the native-trail substitution on the same series', () => {
    const out = momentum.tick(
      bandInput('8.8320', {
        filters: { ...BAND_FILTERS, trailingDelta: TRAIL_BOUNDS },
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'native-trail',
          },
        }),
      }),
    );
    expect(out.metrics).toContainEqual({
      name: 'protective_stop_band_adjusted',
      value: 1,
      tags: { symbol: 'BTCUSDT', reason: 'native-trail' },
    });
  });

  it('counts adjustments applied, not ticks spent holding an adjusted stop', () => {
    // The clamp still binds — `level.floorClamped` is true — but the clamped stop
    // is already resting at exactly this level, so nothing is sent. Counting the
    // held tick would give this name per-tick semantics here and per-order
    // semantics in the sibling strategy, which is what makes a cross-strategy sum
    // meaningless. 8.193 * 0.98 = 8.029 is the limit the clamped arm derives.
    const out = momentum.tick(
      bandInput('8.8320', {
        openOrders: [psOrder({ stopPrice: '8.193', price: '8.029', origQty: '3.13' })],
        config: cfg({
          trailingStopPct: '0.15',
          protectiveStop: {
            enabled: true,
            limitOffsetPercentage: '0.98',
            onBandBlock: 'clamp',
          },
        }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.metrics.map((m) => m.name)).not.toContain('protective_stop_band_adjusted');
  });

  it('stays silent while the band leaves the configured stop alone', () => {
    // The default `notify` mode substitutes nothing, so the series must not fire
    // on the ordinary refusal — that one is already a blocker and a skip metric.
    const out = momentum.tick(bandInput('8.8320'));
    expect(out.metrics.map((m) => m.name)).not.toContain('protective_stop_band_adjusted');
  });
});

describe('momentum.tick — below-trend breakout layer', () => {
  // sma(6) = 93/6 = 15.5, so price 12 is under the line and the primary 5-bar range (high 20) is far above it; the 2-bar range before the last candle is 10..11, which 12 clears.
  const DOWNTREND = ['20', '20', '20', '10', '11', '12'];
  const layerCfg = (over: Record<string, unknown> = {}) =>
    cfg({
      entryTrigger: 'breakout',
      breakoutLookback: 5,
      trendFilter: { enabled: true, period: 6 },
      atrTrailingStop: { enabled: true, period: 3, multiple: '4' },
      belowTrendBreakout: { enabled: true, lookback: 2, atrMultiple: '2' },
      ...over,
    });

  it('enters on a short breakout while price is under the trend line and stamps the layer', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(DOWNTREND),
        currentPrice: '12',
        state: flat(),
        config: layerCfg(),
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.nextState.entryLayer).toBe('below-trend');
    expect(out.logs[0]?.message).toBe('momentum: entry on breakout below the trend line');
  });

  // The choppiness gate needs more than 14 candles, so the downtrend is padded on the left with the 20s the primary range already sees.
  it('refuses the short breakout at or above maxChoppiness and enters below it', () => {
    const closes = mkCandles([...Array.from({ length: 17 }, () => '20'), '10', '11', '12']);
    const chop = choppiness(closes).toDecimalPlaces(4, Decimal.ROUND_FLOOR);
    const tickWith = (maxChoppiness: string) =>
      momentum.tick(
        mkInput({
          closes,
          currentPrice: '12',
          state: flat(),
          config: layerCfg({
            belowTrendBreakout: { enabled: true, lookback: 2, atrMultiple: '2', maxChoppiness },
          }),
        }),
      );
    expect(tickWith(chop.toFixed()).decisions).toEqual([{ type: 'noop' }]);
    expect(tickWith(chop.plus('0.0001').toFixed()).nextState.entryLayer).toBe('below-trend');
  });

  it('stays a below-trend refusal when the layer is off', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(DOWNTREND),
        currentPrice: '12',
        state: flat(),
        config: layerCfg({ belowTrendBreakout: { enabled: false, lookback: 2, atrMultiple: '2' } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).not.toHaveProperty('belowTrendBreakoutLevel');
    expect(out.logs[0]?.context).not.toHaveProperty('riseToBelowTrendBreakoutPercent');
  });

  it('holds while the close only matches the short range, and names that level in the trace', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['20', '20', '20', '10', '11', '11']),
        currentPrice: '11',
        state: flat(),
        config: layerCfg(),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    // sma(6) = 92/6 ≈ 15.33 sits above the close of 11, so the primary gate answers below-trend; 20/11 - 1 = 81.82%.
    expect(out.logs[0]?.context).toMatchObject({
      breakoutLevel: '20',
      riseToBreakoutPercent: '81.82',
      belowTrendBreakoutLevel: '11',
      riseToBelowTrendBreakoutPercent: '0.00',
      trendGate: 'below-trend',
    });
  });

  it('does not fire above the trend line, where only the primary range counts', () => {
    // sma(3) of [10,11,12] = 11 sits under price 12, so the gate passes and the primary 5-bar range (20) is not cleared.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(DOWNTREND),
        currentPrice: '12',
        state: flat(),
        config: layerCfg({ trendFilter: { enabled: true, period: 3 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it("is inert on a trend filter whose side is already 'below'", () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(DOWNTREND),
        currentPrice: '12',
        state: flat(),
        config: layerCfg({ trendFilter: { enabled: true, period: 6, side: 'below' } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('is inert under a trigger other than breakout', () => {
    // A cross trigger with no cross on this window: without the breakout gate the layer would buy the 2-bar range break.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(DOWNTREND),
        currentPrice: '12',
        state: flat(),
        config: layerCfg({ entryTrigger: 'cross' }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('stamps no layer on a primary breakout above the line', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['10', '12', '11', '11', '13', '14']),
        currentPrice: '14',
        state: flat(),
        config: layerCfg({ breakoutLookback: 3, trendFilter: { enabled: true, period: 3 } }),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(out.nextState.entryLayer).toBeNull();
  });

  it("sizes the entry against the layer's own, tighter stop", () => {
    // sma(6) = 20.6 is above 19.4 and the 2-bar range high 19.2 is cleared. On 1000 USDT a 1% risk cap binds below the 140 fixed size, and the 2x layer stop sits half as far below entry as the 4x main one, so the layer buys more coins for the same risk.
    const calm = ['22', '22', '22', '19', '19.2', '19.4'];
    const qty = (atrMultiple: string) => {
      const out = momentum.tick(
        mkInput({
          closes: mkCandles(calm),
          currentPrice: '19.4',
          state: flat(),
          balances: {
            USDT: { asset: 'USDT', free: new Decimal('1000'), locked: new Decimal('0') },
          },
          config: layerCfg({
            riskSizing: { enabled: true, riskPct: '0.01' },
            belowTrendBreakout: { enabled: true, lookback: 2, atrMultiple },
          }),
        }),
      );
      const d = out.decisions[0];
      if (d?.type !== 'place-order' || d.params.type !== 'MARKET')
        throw new Error('expected a market buy');
      return new Decimal(d.params.quantity);
    };
    expect(qty('2').gt(qty('4').mul('1.3'))).toBe(true);
  });

  describe('exit trail', () => {
    // Same window as the ATR suite: ATR(3) ≈ 1.7778 from a 15 high, so the 2x stop is 11.44 and the 4x stop 7.89.
    const CANDLES = ['10', '12', '11', '14', '13', '15'];
    const sells = (entryLayer: 'below-trend' | null) =>
      momentum
        .tick(
          mkInput({
            closes: mkCandles(CANDLES),
            currentPrice: '11',
            state: longState({ entryPrice: '10', highSinceEntry: '15', entryLayer }),
            config: layerCfg(),
          }),
        )
        .decisions.filter((d) => d.type === 'place-order' && d.intent.side === 'SELL');

    it("trails a layer position at the layer's multiple", () => {
      expect(sells('below-trend')).toHaveLength(1);
    });

    it('trails a primary position at the main multiple', () => {
      expect(sells(null)).toHaveLength(0);
    });

    it('clears the layer on the exit it takes', () => {
      const out = momentum.tick(
        mkInput({
          closes: mkCandles(CANDLES),
          currentPrice: '11',
          state: longState({ entryPrice: '10', highSinceEntry: '15', entryLayer: 'below-trend' }),
          config: layerCfg(),
        }),
      );
      expect(out.nextState.entryLayer).toBeNull();
    });
  });

  it('keeps the layer through its own buy fill and drops it on a full exit or a cleared basis', () => {
    const held = longState({ entryLayer: 'below-trend' });
    expect(
      momentumPositionAdapter.applyFill(held, {
        kind: 'buy',
        avgEntryPrice: '101',
        heldQuantity: '1',
      })?.entryLayer,
    ).toBe('below-trend');
    expect(momentumPositionAdapter.applyFill(held, { kind: 'empty' })?.entryLayer).toBeNull();
    expect(
      momentumPositionAdapter.clearPosition({ ...held, heldQuantity: null })?.entryLayer,
    ).toBeNull();
  });

  describe('under the MA cluster trigger', () => {
    // 198 closes at 20 then 10, 11, 12: the averages are far apart, so the cluster cannot fire; sma(6) = 15.5 sits over 12 and the 2-bar range before the last candle tops at 11. Choppiness(14) of this tail is about 6.9.
    const FALLING = mkCandles([...Array.from({ length: 198 }, () => '20'), '10', '11', '12']);
    const macLayer = (over: Record<string, unknown> = {}) =>
      cfg({
        entryTrigger: 'maCluster',
        trendFilter: { enabled: false, period: 6 },
        atrTrailingStop: { enabled: true, period: 3, multiple: '4' },
        belowTrendBreakout: { enabled: true, lookback: 2, atrMultiple: '2' },
        ...over,
      });
    const tickOn = (closes: Candle[], price: string, config: MomentumConfig) =>
      momentum.tick(mkInput({ closes, currentPrice: price, state: flat(), config }));

    it("buys a short breakout under the trend filter's line with the filter off", () => {
      const out = tickOn(FALLING, '12', macLayer());
      expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
      expect(out.nextState.entryLayer).toBe('below-trend');
    });

    it('does not buy above the line', () => {
      // sma(3) of 10, 11, 12 is 11, under price 12.
      const out = tickOn(FALLING, '12', macLayer({ trendFilter: { enabled: false, period: 3 } }));
      expect(out.decisions).toEqual([{ type: 'noop' }]);
    });

    it('does not buy while the trend line is longer than the window', () => {
      const out = tickOn(FALLING, '12', macLayer({ trendFilter: { enabled: false, period: 400 } }));
      expect(out.decisions).toEqual([{ type: 'noop' }]);
    });

    it('refuses the break at or above maxChoppiness and buys below it', () => {
      const layer = (maxChoppiness: string) => ({
        belowTrendBreakout: { enabled: true, lookback: 2, atrMultiple: '2', maxChoppiness },
      });
      expect(tickOn(FALLING, '12', macLayer(layer('6'))).decisions).toEqual([{ type: 'noop' }]);
      expect(tickOn(FALLING, '12', macLayer(layer('50'))).nextState.entryLayer).toBe('below-trend');
    });

    it('names the below-trend level in the flat cluster trace', () => {
      const closes = mkCandles([...Array.from({ length: 198 }, () => '20'), '10', '11', '11']);
      const out = tickOn(closes, '11', macLayer());
      expect(out.decisions).toEqual([{ type: 'noop' }]);
      expect(out.logs[0]?.message).toBe('momentum: flat, no MA cluster break');
      expect(out.logs[0]?.context).toMatchObject({
        belowTrendBreakoutLevel: '11',
        riseToBelowTrendBreakoutPercent: '0.00',
      });
    });

    it('lets the cluster break win when both rules fire on one candle', () => {
      // 50 closes at 30 lift sma(250) to about 13.98, over 10.05, while the last 201 closes are the bunched cluster that 10.05 breaks.
      const closes = mkCandles([
        ...Array.from({ length: 50 }, () => '30'),
        ...Array.from({ length: 200 }, () => '10'),
        '10.05',
      ]);
      const out = tickOn(
        closes,
        '10.05',
        macLayer({ trendFilter: { enabled: false, period: 250 } }),
      );
      expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
      expect(out.nextState.entryLayer).toBeNull();
    });
  });

  it('defaults the block to off with a 120-candle range, a 2x stop and no choppiness gate', () => {
    expect(cfg({ belowTrendBreakout: {} }).belowTrendBreakout).toEqual({
      enabled: false,
      lookback: 120,
      atrMultiple: '2',
      maxChoppiness: '',
    });
    expect(MomentumStateSchema.parse({ ...flat(), entryLayer: undefined }).entryLayer).toBeNull();
  });
});

describe('momentum.tick — weekendGap trigger', () => {
  const HOUR = 3_600_000;
  const FRIDAY_OPEN = Date.parse('2026-10-30T20:00:00Z');
  const wgCfg = (over: Record<string, unknown> = {}) =>
    cfg({ entryTrigger: 'weekendGap', ...over });
  // Hourly candles from Friday 20:00 UTC (close `ref`) to Sunday 22:00 UTC (close `sunday`), then `after` more candles closing at `afterClose`. Closes between are 100.
  const wgCandles = (sunday: string, after = 0, afterClose = '100', ref = '100'): Candle[] =>
    Array.from({ length: 51 + after }, (_, i) => {
      const close = i === 0 ? ref : i === 50 ? sunday : i > 50 ? afterClose : '100';
      const openTimeMs = FRIDAY_OPEN + i * HOUR;
      return {
        openTimeMs,
        closeTimeMs: openTimeMs + HOUR - 1,
        open: close,
        high: close,
        low: close,
        close,
        volume: '1',
        isClosed: true,
      };
    });
  const STAMP = FRIDAY_OPEN + 51 * HOUR - 1;
  const heldAt = (stamp: number | null, entryLayer: 'weekend-gap' | null = 'weekend-gap') =>
    longState({
      entryPrice: '98',
      highSinceEntry: '98',
      heldQuantity: '1',
      lastEntryCandleMs: stamp,
      entryLayer,
    });
  const exitReason = (out: ReturnType<typeof momentum.tick>): string | undefined =>
    out.metrics.find((m) => m.name === 'momentum.exit')?.tags?.reason;
  const tickHeld = (
    candles: Candle[],
    currentPrice: string,
    stamp: number | null,
    config = wgCfg({ weekendGap: { maxHoldBars: 2 } }),
    entryLayer: 'weekend-gap' | null = 'weekend-gap',
  ) =>
    momentum.tick(
      mkInput({ closes: candles, currentPrice, state: heldAt(stamp, entryLayer), config }),
    );

  it('enters on a Sunday 22:00 UTC candle that closed under the Friday close, and stamps its close time', () => {
    const out = momentum.tick(
      mkInput({ closes: wgCandles('98'), currentPrice: '98', state: flat(), config: wgCfg() }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.logs[0]?.message).toBe('momentum: entry on weekend gap below the Friday close');
    expect(out.nextState.lastEntryCandleMs).toBe(STAMP);
    expect(out.nextState.entryLayer).toBe('weekend-gap');
    expect(weekendGapTarget(wgCandles('98'), STAMP)?.toString()).toBe('100');
  });

  it('holds and names the leg that is short of firing', () => {
    const at = (candles: Candle[], config = wgCfg()) =>
      momentum.tick(mkInput({ closes: candles, currentPrice: '98', state: flat(), config }));
    const small = at(wgCandles('99.5'));
    expect(small.decisions).toEqual([{ type: 'noop' }]);
    expect(small.logs[0]?.message).toBe('momentum: flat, no weekend gap');
    expect(small.logs[0]?.context).toMatchObject({
      refClose: '100',
      gapPercent: '0.5',
      waitingFor: 'close-below-friday-close',
    });
    expect(at(wgCandles('98', 1)).logs[0]?.context).toMatchObject({
      refClose: null,
      waitingFor: 'sunday-22utc-candle',
    });
    expect(at(wgCandles('98').slice(1)).logs[0]?.context).toMatchObject({
      waitingFor: 'weekend-gap-history',
    });
  });

  it('never enters on a non-1h interval', () => {
    const candles = wgCandles('98');
    const base = mkInput({
      closes: candles,
      currentPrice: '98',
      state: flat(),
      config: wgCfg({ candleInterval: '4h' }),
    });
    const out = momentum.tick({
      ...base,
      market: { ...base.market, candlesByInterval: { '4h': candles } },
    });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({ waitingFor: 'one-hour-candles-only' });
  });

  it('exits gap-filled once price reaches the Friday close, not before', () => {
    const c = wgCandles('98', 1);
    expect(tickHeld(c, '99.99', STAMP).decisions.some((d) => d.type === 'place-order')).toBe(false);
    const out = tickHeld(c, '100', STAMP);
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(true);
    expect(exitReason(out)).toBe('gap-filled');
  });

  it('exits time-stop once the hold limit has elapsed, not before', () => {
    expect(tickHeld(wgCandles('98', 1), '99', STAMP).decisions).toEqual([{ type: 'noop' }]);
    const out = tickHeld(wgCandles('98', 2), '99', STAMP);
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(true);
    expect(exitReason(out)).toBe('time-stop');
  });

  it('reads the default 72-candle hold limit when the block is absent', () => {
    const c = wgCandles('98', 72);
    expect(exitReason(tickHeld(c, '99', STAMP, wgCfg()))).toBe('time-stop');
    expect(tickHeld(wgCandles('98', 71), '99', STAMP, wgCfg()).decisions).toEqual([
      { type: 'noop' },
    ]);
  });

  it('keeps neither the target nor the time leg when the position has no entry stamp', () => {
    const out = tickHeld(wgCandles('98', 2), '100', null);
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(exitReason(out)).toBeUndefined();
  });

  it('fails open on the target leg when the Friday candle left the window', () => {
    expect(tickHeld(wgCandles('98', 1).slice(1), '100', STAMP).decisions).toEqual([
      { type: 'noop' },
    ]);
  });

  it('lets the trailing stop win over the gap legs', () => {
    // Friday close 90 makes the target 90; the closes of 100 lift the high so the 5% trail rests at 95; price 94 trips both.
    const out = tickHeld(wgCandles('80', 2, '100', '90'), '94', STAMP);
    expect(exitReason(out)).toBe('trailing-stop');
  });

  it('lets the EMA cross-down win over a gap leg', () => {
    // The last close drops from a flat 100, so the fast EMA crosses under the slow one on the same tick price reaches the Friday close of 100. The trail rests near 93, so it does not fire.
    const out = tickHeld(wgCandles('100', 1, '90'), '100', STAMP);
    expect(exitReason(out)).toBe('ema-cross');
  });

  it('does not buy when the live price is already at or above the Friday close', () => {
    const at = (currentPrice: string) =>
      momentum.tick(
        mkInput({ closes: wgCandles('98'), currentPrice, state: flat(), config: wgCfg() }),
      );
    expect(at('98').decisions[0]).toMatchObject({ type: 'place-order' });
    expect(at('100').decisions).toEqual([{ type: 'noop' }]);
    expect(at('101').decisions).toEqual([{ type: 'noop' }]);
  });

  it('applies neither gap leg to a position another trigger opened, even on the Sunday signal candle', () => {
    // Opened by `trend` on the same Sunday 22:00 candle (no entryLayer), then the operator switched to weekendGap.
    const wgFilled = tickHeld(wgCandles('98', 1), '100', STAMP, undefined, null);
    expect(wgFilled.decisions).toEqual([{ type: 'noop' }]);
    expect(exitReason(wgFilled)).toBeUndefined();
    // Two candles past the 2 bar hold limit.
    const wgTimed = tickHeld(wgCandles('98', 2), '99', STAMP, undefined, null);
    expect(wgTimed.decisions).toEqual([{ type: 'noop' }]);
    expect(exitReason(wgTimed)).toBeUndefined();
  });

  it('keeps both gap legs on a weekend-gap position after the operator switches triggers', () => {
    const switched = cfg({ weekendGap: { maxHoldBars: 2 } });
    expect(exitReason(tickHeld(wgCandles('98', 1), '100', STAMP, switched))).toBe('gap-filled');
    expect(exitReason(tickHeld(wgCandles('98', 2), '99', STAMP, switched))).toBe('time-stop');
  });

  it('applies neither gap leg on a non-1h interval', () => {
    const c = wgCandles('98', 2);
    const base = mkInput({
      closes: c,
      currentPrice: '100',
      state: heldAt(STAMP),
      config: wgCfg({ candleInterval: '4h', weekendGap: { maxHoldBars: 2 } }),
    });
    const out = momentum.tick({
      ...base,
      market: { ...base.market, candlesByInterval: { '4h': c } },
    });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('accepts entryTrigger weekendGap with defaults and rejects out-of-range leaves', () => {
    expect(MomentumConfigSchema.safeParse(wgCfg()).success).toBe(true);
    expect(MomentumConfigSchema.parse(cfg({ weekendGap: {} })).weekendGap).toEqual({
      minGap: '0.01',
      maxHoldBars: 72,
    });
    expect(MomentumConfigSchema.safeParse(cfg({ weekendGap: { maxHoldBars: 947 } })).success).toBe(
      true,
    );
    for (const bad of [
      { minGap: '0' },
      { minGap: '1' },
      { maxHoldBars: 0 },
      { maxHoldBars: 1.5 },
      { maxHoldBars: 948 },
    ])
      expect(MomentumConfigSchema.safeParse({ ...cfg(), weekendGap: bad }).success).toBe(false);
  });
});

describe('momentum.tick — break-even lock', () => {
  // The high passed the 1.5% activation (entry 100), then price fell back. The 50% retrace keeps the hard leg far below the floor at 100.5.
  const lockCfg = (over: Record<string, unknown> = {}) =>
    cfg({
      trailingStopPct: '0.5',
      breakEvenLock: { enabled: true, activationPct: '0.015', floorPct: '0.005' },
      ...over,
    });
  const held = () =>
    longState({ highSinceEntry: '110', lastEntryCandleMs: 1, profitTrailSinceMs: 0 });
  // Flat closes well above the 101.5 activation, all closed after the epoch of 0, so the lock reads its own high from them.
  const HIGH_CLOSES = ['110', '110', '110', '110'];

  it('exits when price falls through the floor', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '100',
        state: held(),
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { reason: 'exit' } });
    expect(out.metrics).toEqual([
      { name: 'momentum.exit', value: 1, tags: { reason: 'trailing-stop' } },
    ]);
  });

  it('holds at the same price when the position epoch is unknown', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '100',
        state: longState({ highSinceEntry: '110', lastEntryCandleMs: 1, profitTrailSinceMs: null }),
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toEqual({ type: 'noop' });
  });

  it('holds at the same price when the lock is off', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '100',
        state: held(),
        config: lockCfg({ breakEvenLock: undefined }),
      }),
    );
    expect(out.decisions[0]).toEqual({ type: 'noop' });
  });

  it('rests the protective stop at the floored trigger', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '105',
        state: held(),
        config: lockCfg({ protectiveStop: { enabled: true } }),
        balances: ARM_BALANCES,
      }),
    );
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { reason: 'protective-stop' },
      params: { type: 'STOP_LOSS_LIMIT', stopPrice: '100.50' },
    });
  });

  it('holds a position adopted after an exit when the only high is a close from before it', () => {
    // The adapter leaves the old entry stamp and clears the epoch and high on an adopted buy. The 110 close predates the position, so it must not arm the lock; the first held tick sets the epoch to the newest 1m close.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        oneMinute: mkCandles(['110']).map((c) => ({
          ...c,
          openTimeMs: LAST_CLOSE_MS,
          closeTimeMs: LAST_CLOSE_MS + 60_000,
        })),
        currentPrice: '100',
        state: longState({
          highSinceEntry: null,
          lastEntryCandleMs: 1,
          profitTrailSinceMs: null,
        }),
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toEqual({ type: 'noop' });
    expect(out.nextState.profitTrailSinceMs).toBe(LAST_CLOSE_MS + 60_000);
  });

  it('keeps the floor once armed even though no window close qualifies', () => {
    // The activating candle has left the window: every close is below activation, so only the latch holds the 100.5 floor.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: { ...held(), breakEvenArmed: true },
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { reason: 'exit' } });
    expect(out.nextState.breakEvenArmed).toBeUndefined();
  });

  it('persists the latch on the tick that arms it and never writes it when unarmed', () => {
    const armed = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '105',
        state: held(),
        config: lockCfg(),
      }),
    );
    expect(armed.nextState.breakEvenArmed).toBe(true);
    const unarmed = momentum.tick(
      mkInput({
        closes: mkCandles(['100', '100', '100', '100']),
        currentPrice: '100',
        state: held(),
        config: lockCfg(),
      }),
    );
    expect(Object.hasOwn(unarmed.nextState, 'breakEvenArmed')).toBe(false);
  });

  it('clears the latch on an exit', () => {
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '100',
        state: { ...held(), breakEvenArmed: true },
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toMatchObject({ type: 'place-order', intent: { reason: 'exit' } });
    expect(Object.hasOwn(out.nextState, 'breakEvenArmed')).toBe(false);
  });

  it('does not let a close at or before the entry signal candle arm the lock', () => {
    // The epoch is 0 but the signal candle closed after every window close, so none may arm.
    const out = momentum.tick(
      mkInput({
        closes: mkCandles(HIGH_CLOSES),
        currentPrice: '100',
        state: longState({
          highSinceEntry: '110',
          lastEntryCandleMs: LAST_CLOSE_MS,
          profitTrailSinceMs: 0,
        }),
        config: lockCfg(),
      }),
    );
    expect(out.decisions[0]).toEqual({ type: 'noop' });
  });
});

describe('momentum.tick — deepDip trigger', () => {
  const HOUR = 3_600_000;
  // Candles span 99 to 101 around a flat 100 close, so ATR(14) is exactly 2 and the default dip level is 100 - 4.5 * 2 = 91 and the target from a 91 entry is 91 + 4 * 2 = 99.
  const ddCandles = (length: number, intervalMs = HOUR): Candle[] =>
    Array.from({ length }, (_, i) => ({
      openTimeMs: i * intervalMs,
      closeTimeMs: (i + 1) * intervalMs - 1,
      open: '100',
      high: '101',
      low: '99',
      close: '100',
      volume: '1',
      isClosed: true,
    }));
  const ddCfg = (over: Record<string, unknown> = {}) => cfg({ entryTrigger: 'deepDip', ...over });
  // Close time of the 20th candle, the signal candle every held case below was bought on.
  const STAMP = 20 * HOUR - 1;
  const heldDip = (entryLayer: 'deep-dip' | null = 'deep-dip') =>
    longState({
      entryPrice: '91',
      highSinceEntry: '91',
      heldQuantity: '1',
      lastEntryCandleMs: STAMP,
      entryLayer,
    });
  const exitReason = (out: ReturnType<typeof momentum.tick>): string | undefined =>
    out.metrics.find((m) => m.name === 'momentum.exit')?.tags?.reason;
  const tickHeld = (
    after: number,
    currentPrice: string,
    config = ddCfg({ deepDip: { maxHoldBars: 2 } }),
    entryLayer: 'deep-dip' | null = 'deep-dip',
    intervalMs = HOUR,
  ) => {
    const candles = ddCandles(20 + after, intervalMs);
    const base = mkInput({
      closes: candles,
      currentPrice,
      state: { ...heldDip(entryLayer), lastEntryCandleMs: 20 * intervalMs - 1 },
      config,
    });
    return momentum.tick({
      ...base,
      market: { ...base.market, candlesByInterval: { [config.candleInterval]: candles } },
    });
  };
  const tickFlat = (currentPrice: string, candles = ddCandles(20), state = flat()) =>
    momentum.tick(mkInput({ closes: candles, currentPrice, state, config: ddCfg() }));

  it('buys when the live price reaches the dip level and stamps the deep-dip layer', () => {
    const out = tickFlat('91');
    expect(out.decisions[0]).toMatchObject({
      type: 'place-order',
      intent: { side: 'BUY', reason: 'entry' },
    });
    expect(out.logs[0]?.message).toBe('momentum: entry on a deep dip under the last close');
    // The entry row is the durable record of the dip: the level and ATR it was judged on, and the sibling count (0 required with the gate off).
    expect(out.logs[0]?.context).toEqual({
      symbol: 'BTCUSDT',
      price: '91',
      quantity: expect.any(String),
      dipLevel: '91',
      atr: '2',
      fallingSiblings: 0,
      requiredSiblings: 0,
    });
    expect(out.nextState.entryLayer).toBe('deep-dip');
    expect(out.nextState.lastEntryCandleMs).toBe(STAMP);
    expect(tickFlat('80').decisions[0]).toMatchObject({ type: 'place-order' });
  });

  it('does not buy one tick above the level and says how far price still has to fall', () => {
    const out = tickFlat('91.01');
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: flat, no deep dip');
    expect(out.logs[0]?.context).toMatchObject({
      symbol: 'BTCUSDT',
      dipLevel: '91',
      dropToDipPercent: '0.01',
      atr: '2',
      trendGate: 'pass',
      waitingFor: 'price-to-fall-to-dip-level',
    });
  });

  it('reports deep-dip-history while the window is too short to measure ATR', () => {
    const out = tickFlat('50', ddCandles(14));
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      dipLevel: null,
      dropToDipPercent: null,
      atr: null,
      waitingFor: 'deep-dip-history',
    });
  });

  it('does not buy twice on the same candle', () => {
    const out = tickFlat('91', ddCandles(20), { ...flat(), lastEntryCandleMs: STAMP });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
    expect(out.logs[0]?.message).toBe('momentum: entry suppressed, already entered on this candle');
  });

  it('does not buy on the candle that closed before the last exit', () => {
    const out = tickFlat('91', ddCandles(20), { ...flat(), lastExitMs: STAMP + 1 });
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('sells at the target with reason dip-target, and holds just under it', () => {
    expect(tickHeld(1, '98.99').decisions).toEqual([{ type: 'noop' }]);
    const out = tickHeld(1, '99');
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(true);
    expect(exitReason(out)).toBe('dip-target');
  });

  it('traces where a held dip position sells: the target, the rise still needed, and the time-stop deadline', () => {
    const out = tickHeld(1, '97');
    expect(out.logs[0]?.message).toBe('momentum: holding long');
    expect(out.logs[0]?.context).toMatchObject({
      dipTarget: '99',
      riseToDipTargetPercent: '2.06',
      dipTimeStopAtMs: STAMP + 2 * HOUR,
    });
    // The deadline follows the candle length, like the time stop it describes.
    const fourH = ddCfg({ candleInterval: '4h', deepDip: { maxHoldBars: 2 } });
    expect(tickHeld(1, '97', fourH, 'deep-dip', 4 * HOUR).logs[0]?.context).toMatchObject({
      dipTimeStopAtMs: 20 * 4 * HOUR - 1 + 2 * 4 * HOUR,
    });
  });

  it('traces a null target once the signal candle has left the window, and no dip legs on a position another trigger opened', () => {
    const candles = ddCandles(21).slice(8);
    const base = mkInput({
      closes: candles,
      currentPrice: '97',
      state: heldDip(),
      config: ddCfg(),
    });
    const short = momentum.tick({
      ...base,
      market: { ...base.market, candlesByInterval: { '1h': candles } },
    });
    expect(short.logs[0]?.context).toMatchObject({
      dipTarget: null,
      riseToDipTargetPercent: null,
      dipTimeStopAtMs: STAMP + 48 * HOUR,
    });
    const foreign = tickHeld(1, '97', undefined, null).logs[0];
    expect(foreign?.message).toBe('momentum: holding long');
    expect(foreign?.context).not.toHaveProperty('dipTarget');
    expect(foreign?.context).not.toHaveProperty('dipTimeStopAtMs');
  });

  it('sells with time-stop exactly at maxHoldBars candles, and holds one candle earlier', () => {
    expect(tickHeld(1, '96').decisions).toEqual([{ type: 'noop' }]);
    const out = tickHeld(2, '96');
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(true);
    expect(exitReason(out)).toBe('time-stop');
  });

  it('reads the candle length off the window, so the time stop holds on a 4h interval too', () => {
    const fourH = ddCfg({ candleInterval: '4h', deepDip: { maxHoldBars: 2 } });
    expect(tickHeld(1, '96', fourH, 'deep-dip', 4 * HOUR).decisions).toEqual([{ type: 'noop' }]);
    expect(exitReason(tickHeld(2, '96', fourH, 'deep-dip', 4 * HOUR))).toBe('time-stop');
    expect(exitReason(tickHeld(1, '99', fourH, 'deep-dip', 4 * HOUR))).toBe('dip-target');
  });

  it('reads the default 48-candle hold limit when the block is absent', () => {
    expect(exitReason(tickHeld(48, '96', ddCfg()))).toBe('time-stop');
    expect(tickHeld(47, '96', ddCfg()).decisions).toEqual([{ type: 'noop' }]);
  });

  it('gives a position another trigger opened neither leg', () => {
    expect(tickHeld(1, '99', undefined, null).decisions).toEqual([{ type: 'noop' }]);
    expect(tickHeld(2, '96', undefined, null).decisions).toEqual([{ type: 'noop' }]);
  });

  it('gives a deep-dip position with no entry stamp neither leg', () => {
    const candles = ddCandles(22);
    const out = momentum.tick(
      mkInput({
        closes: candles,
        currentPrice: '99',
        state: { ...heldDip(), lastEntryCandleMs: null },
        config: ddCfg({ deepDip: { maxHoldBars: 2 } }),
      }),
    );
    expect(out.decisions).toEqual([{ type: 'noop' }]);
  });

  it('does not sell a deep-dip position on the EMA cross-down, and still sells any other one', () => {
    const held = (entryLayer: 'deep-dip' | null) =>
      momentum.tick(
        mkInput({
          closes: mkCandles(CROSS_DOWN),
          currentPrice: '6',
          state: longState({
            entryPrice: '6',
            highSinceEntry: '6',
            heldQuantity: '10',
            entryLayer,
          }),
        }),
      );
    expect(held('deep-dip').decisions).toEqual([{ type: 'noop' }]);
    expect(exitReason(held(null))).toBe('ema-cross');
  });

  it('keeps both legs on a deep-dip position after the operator switches triggers', () => {
    const switched = cfg({ deepDip: { maxHoldBars: 2 } });
    expect(exitReason(tickHeld(1, '99', switched))).toBe('dip-target');
    expect(exitReason(tickHeld(2, '96', switched))).toBe('time-stop');
  });

  // ddCandles(20): close 100 and ATR 2, so the dip level is 91 and a sibling counts as falling at 98 or under. Marks are stamped with the last closed candle, STAMP.
  const gateCfg = ddCfg({ deepDip: { minFallingSiblings: 2 } });
  const fallKey = (s: string): string => `momentum:deep-dip-falling:${s}`;
  const fallen = (...symbols: string[]) =>
    Object.fromEntries(
      symbols.map((s) => [
        fallKey(s),
        { candleOpenMs: STAMP - HOUR + 1, candleCloseMs: STAMP, multiple: '1', atrPeriod: 14 },
      ]),
    );
  const ownMark = {
    type: 'set-kv',
    key: fallKey('BTCUSDT'),
    value: { candleOpenMs: STAMP - HOUR + 1, candleCloseMs: STAMP, multiple: '1', atrPeriod: 14 },
  };
  const tickGated = (currentPrice: string, profileKv?: Record<string, unknown>, config = gateCfg) =>
    momentum.tick(
      mkInput({
        closes: ddCandles(20),
        currentPrice,
        state: flat(),
        config,
        ...(profileKv === undefined ? {} : { profileKv }),
      }),
    );

  it('refuses a dip no other coin shares, names the gate, and still marks itself as falling', () => {
    for (const kv of [undefined, {}, fallen('ETHUSDT'), fallen('BTCUSDT', 'ETHUSDT')]) {
      const out = tickGated('91', kv);
      expect(out.decisions.at(-1), JSON.stringify(kv)).toEqual({ type: 'noop' });
      expect(out.nextState.entryBlocker).toEqual({ reason: 'deep-dip-alone' });
      // The worker persists this state through the schema, so the reason must be in its vocabulary.
      expect(MomentumStateSchema.safeParse(out.nextState).success).toBe(true);
      expect(out.metrics).toContainEqual(
        expect.objectContaining({
          name: 'momentum.skip',
          tags: { side: 'entry', reason: 'deep-dip-alone' },
        }),
      );
    }
    const out = tickGated('91', fallen('ETHUSDT'));
    expect(out.decisions).toEqual([ownMark, { type: 'noop' }]);
    expect(out.logs[0]?.context).toMatchObject({
      gate: 'deep-dip-alone',
      fallingSiblings: 1,
      requiredSiblings: 2,
      waitingFor: 'other-coins-to-fall-too',
    });
  });

  it('buys the dip once enough other coins are falling in the same candle', () => {
    const out = tickGated('91', fallen('ETHUSDT', 'SOLUSDT'));
    // The mark comes first, so a refused order cannot take it down.
    expect(out.decisions[0]).toEqual(ownMark);
    expect(out.decisions[1]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    // Three falling against two required, so the two counts cannot be swapped unnoticed.
    expect(tickGated('91', fallen('ETHUSDT', 'SOLUSDT', 'XRPUSDT')).logs[0]?.context).toMatchObject(
      { fallingSiblings: 3, requiredSiblings: 2 },
    );
    expect(out.nextState.entryLayer).toBe('deep-dip');
    // Marks from the previous candle have lapsed with its level.
    const stale = Object.fromEntries(
      ['ETHUSDT', 'SOLUSDT'].map((s) => [
        fallKey(s),
        {
          candleOpenMs: STAMP - 2 * HOUR + 1,
          candleCloseMs: STAMP - HOUR,
          multiple: '1',
          atrPeriod: 14,
        },
      ]),
    );
    expect(tickGated('91', stale).decisions.at(-1)).toEqual({ type: 'noop' });
  });

  it('marks a falling coin above its own dip level and a held one, once per candle', () => {
    // 98 is 1 ATR under the close: falling, but 7 above the 91 dip level.
    const flatOut = tickGated('98');
    expect(flatOut.decisions).toEqual([ownMark, { type: 'noop' }]);
    expect(flatOut.logs[0]?.context).toMatchObject({ waitingFor: 'price-to-fall-to-dip-level' });
    expect(tickGated('98.01').decisions).toEqual([{ type: 'noop' }]);
    expect(tickGated('98', fallen('BTCUSDT')).decisions).toEqual([{ type: 'noop' }]);
    const held = momentum.tick(
      mkInput({ closes: ddCandles(20), currentPrice: '97', state: heldDip(), config: gateCfg }),
    );
    expect(held.decisions).toContainEqual(ownMark);
  });

  it('leaves the store alone with the gate off or under another trigger', () => {
    expect(tickFlat('91').decisions.some((d) => d.type === 'set-kv')).toBe(false);
    const other = cfg({ deepDip: { minFallingSiblings: 2 } });
    expect(tickGated('91', undefined, other).decisions.some((d) => d.type === 'set-kv')).toBe(
      false,
    );
    // The gate belongs to the deep dip only: the same leaves under the cross trigger refuse nothing.
    const cross = momentum.tick(
      mkInput({ closes: mkCandles(CROSS_UP), currentPrice: '14', state: flat(), config: other }),
    );
    expect(cross.decisions[0]).toMatchObject({ type: 'place-order', intent: { side: 'BUY' } });
    expect(momentum.needsProfileKvFor?.(gateCfg)).toBe(true);
    expect(momentum.needsProfileKvFor?.(ddCfg())).toBe(false);
    expect(momentum.needsProfileKvFor?.(other)).toBe(false);
  });

  it('accepts entryTrigger deepDip with defaults and rejects out-of-range leaves', () => {
    expect(MomentumConfigSchema.parse(cfg({ deepDip: {} })).deepDip).toEqual({
      dropAtrMultiple: '4.5',
      targetAtrMultiple: '4',
      atrPeriod: 14,
      maxHoldBars: 48,
      minFallingSiblings: 0,
      siblingDropAtrMultiple: '1',
    });
    expect(MomentumConfigSchema.parse(cfg({ deepDip: { atrPeriod: 21 } })).deepDip?.atrPeriod).toBe(
      21,
    );
    expect(MomentumConfigSchema.safeParse(ddCfg()).success).toBe(true);
    for (const bad of [
      { dropAtrMultiple: '0' },
      { targetAtrMultiple: '-1' },
      { maxHoldBars: 0 },
      { maxHoldBars: 1.5 },
      { maxHoldBars: 899 },
      { atrPeriod: 6 },
      { atrPeriod: 29 },
      { atrPeriod: 21.5 },
      { minFallingSiblings: -1 },
      { minFallingSiblings: 1.5 },
      { minFallingSiblings: 51 },
      { siblingDropAtrMultiple: '0' },
    ])
      expect(MomentumConfigSchema.safeParse({ ...cfg(), deepDip: bad }).success).toBe(false);
    expect(
      MomentumConfigSchema.safeParse({ ...cfg(), deepDip: { maxHoldBars: 898 } }).success,
    ).toBe(true);
  });
});
