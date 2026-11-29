// Exchange-side protective STOP_LOSS_LIMIT SELL (default-off). When
// `config.sell.protectiveStop.enabled` and a position is open, tick() arms a
// resting STOP_LOSS_LIMIT SELL at `avgEntryPrice × stopLossPercentage` (full
// held quantity, intent reason `protective-stop`) so the holding stays defended
// while the bot is offline. The in-process MARKET stop-loss is the primary
// path; this is the backstop, retired by the same `cancelReplace` that transmits
// the closing sell.

import { describe, expect, it } from 'vitest';
import { Decimal } from '@app/money';
import { PROTECTIVE_STOP_BLOCKER_REASONS } from '@app/strategy-core';
import type {
  Decision,
  OpenOrder,
  PercentPriceBySideFilter,
  TickInput,
  TrailingDeltaFilter,
} from '@app/strategy-core';

import {
  trailingTrade,
  TTConfigSchema,
  TTBundleSchema,
  TTStateSchema,
  type TTState,
  type TTBundle,
  type TTConfig,
} from '../src/index.js';
import {
  closingSellDecisions,
  evaluateProtectiveStop,
  evaluateProtectiveStopArm,
  findRestingProtectiveStop,
} from '../src/branches/protective-stop.js';
import { buildProtectiveStopReplace, buildSellDecision } from '../src/decisions.js';
import { reclaimableOwnSellBase, resolveHeldForSell } from '../src/branches/sell-gate.js';
import { protectiveStopClientOrderId } from '../src/client-order-id.js';

const NOW_MS = 1_700_000_000_000;
const PROFILE_ID = 'p1';
const SYMBOL = 'BTCUSDT';
const PROTECTIVE_ID = protectiveStopClientOrderId(PROFILE_ID, SYMBOL);

type TechnicalsConfig = TTConfig['technicals'];
type Signal = NonNullable<TTBundle['technicals']['signals'][number]['signal']>;

interface BuildOpts {
  readonly protectiveStop?: {
    enabled: boolean;
    limitOffsetPercentage?: string;
    onBandBlock?: 'notify' | 'clamp' | 'native-trail';
  };
  readonly stopLossPercentage?: string;
  readonly trailingStopPercentage?: string;
  readonly avgEntryPrice?: string | null;
  readonly heldQuantity?: string | null;
  readonly highSinceBuy?: string | null;
  readonly currentPrice?: string;
  readonly openOrders?: readonly OpenOrder[];
  readonly tickSize?: string;
  readonly stepSize?: string;
  readonly percentPriceBySide?: PercentPriceBySideFilter;
  readonly trailingDelta?: TrailingDeltaFilter;
  // Sell-side trigger / technicals / regime knobs needed to drive each closing
  // path to its terminal MARKET sell in the ordering tests below.
  readonly technicals?: TechnicalsConfig;
  readonly signals?: readonly { interval: string; signal: Signal | null }[];
  readonly regime?: TTConfig['regime'];
  readonly dailyCloses?: readonly string[];
  readonly minuteHigh?: string;
  readonly override?: TTBundle['override'];
}

// A closed daily kline series; the regime MA reads `close`. isClosed=true so the
// regime evaluator counts each candle (a forming candle is excluded).
const dayCandles = (closes: readonly string[]): unknown[] =>
  closes.map((close, i) => ({
    openTimeMs: i * 86_400_000,
    closeTimeMs: i * 86_400_000 + 86_399_999,
    open: close,
    high: close,
    low: close,
    close,
    volume: '1',
    isClosed: true,
  }));

const buildInput = (o: BuildOpts = {}): TickInput<TTConfig, TTState, TTBundle> => {
  const base = TTConfigSchema.parse({
    symbol: SYMBOL,
    buy: {
      enabled: true,
      entrySizing: { mode: 'fixed', amount: '50' },
      avgEntryPriceRemoveThreshold: '0',
    },
    sell: {
      enabled: true,
      stopLossPercentage: o.stopLossPercentage ?? '0.96',
      triggerPercentage: '1.05',
      ...(o.trailingStopPercentage ? { trailingStopPercentage: o.trailingStopPercentage } : {}),
    },
    ...(o.technicals ? { technicals: o.technicals } : {}),
    ...(o.regime ? { regime: o.regime } : {}),
  }) as TTConfig;

  const config = {
    ...base,
    sell: {
      ...base.sell,
      protectiveStop: o.protectiveStop ?? { enabled: true, limitOffsetPercentage: '0.995' },
    },
  } as unknown as TTConfig;

  const heldState: TTState = {
    ...trailingTrade.initialState(base),
    avgEntryPrice: o.avgEntryPrice === undefined ? '100' : o.avgEntryPrice,
    heldQuantity: o.heldQuantity === undefined ? '2' : o.heldQuantity,
    highSinceBuy: o.highSinceBuy ?? null,
    currentGridTradeIndex: 0,
  };

  const bundle = TTBundleSchema.parse({
    technicals: {
      config: o.technicals ?? { useOnlyWithinMin: 2, ifExpires: 'do-not-buy', intervals: [] },
      signals: o.signals ?? [],
    },
    override: o.override ?? null,
  });

  return {
    clock: { nowMs: () => NOW_MS },
    rng: { next: () => 0 },
    trigger: { kind: 'tick' },
    profile: {
      id: PROFILE_ID,
      userId: 'u1',
      binanceMode: 'test',
      status: 'running',
      strategyVersion: '1.0.0',
    },
    config,
    state: heldState,
    market: {
      symbol: SYMBOL,
      // Above the 96 stop and below the 105 sell trigger: no terminal sell
      // fires, so only the protective stop can arm.
      currentPrice: o.currentPrice ?? '105.00',
      candlesByInterval: {
        ...(o.dailyCloses ? { '1d': dayCandles(o.dailyCloses) } : {}),
        ...(o.minuteHigh
          ? {
              '1m': [
                {
                  openTimeMs: NOW_MS - 120_000,
                  closeTimeMs: NOW_MS - 60_000,
                  open: o.minuteHigh,
                  high: o.minuteHigh,
                  low: '100',
                  close: '100',
                  volume: '1',
                  isClosed: true,
                },
              ],
            }
          : {}),
      } as TickInput<TTConfig, TTState, TTBundle>['market']['candlesByInterval'],
      symbolInfo: {
        symbol: SYMBOL,
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        status: 'TRADING',
        filters: {
          minNotional: '10',
          tickSize: o.tickSize ?? '0.01',
          stepSize: o.stepSize ?? '0.0001',
          minQty: '0.0001',
          maxQty: '9000',
          minPrice: '0.01',
          maxPrice: '1000000',
          ...(o.percentPriceBySide ? { percentPriceBySide: o.percentPriceBySide } : {}),
          ...(o.trailingDelta ? { trailingDelta: o.trailingDelta } : {}),
        },
      },
    },
    account: {
      balances: { BTC: { asset: 'BTC', free: new Decimal(2), locked: new Decimal(0) } },
      readable: true,
    },
    openOrders: o.openOrders ?? [],
    bundle,
    limits: { weightUsed1m: 0, weightLimit1m: 1200, headroomBps: 10000 },
  };
};

const restingProtectiveStop = (over: Partial<OpenOrder> = {}): OpenOrder => ({
  orderId: 9001,
  clientOrderId: PROTECTIVE_ID,
  symbol: SYMBOL,
  side: 'SELL',
  type: 'STOP_LOSS_LIMIT',
  status: 'NEW',
  price: '95.52',
  origQty: '2',
  executedQty: '0',
  cummulativeQuoteQty: '0',
  stopPrice: '96.00',
  timeInForce: 'GTC',
  transactTimeMs: NOW_MS - 60_000,
  updateTimeMs: NOW_MS - 60_000,
  ...over,
});

const isPlace = (d: Decision): d is Extract<Decision, { type: 'place-order' }> =>
  d.type === 'place-order';
const isCancel = (d: Decision): d is Extract<Decision, { type: 'cancel-order' }> =>
  d.type === 'cancel-order';
const isReplace = (d: Decision): d is Extract<Decision, { type: 'replace-order' }> =>
  d.type === 'replace-order';

describe('trailingTrade tick — protective stop arms a resting STOP_LOSS_LIMIT SELL', () => {
  it('arms STOP_LOSS_LIMIT SELL at avgEntry x stopLoss when none resting', () => {
    const out = trailingTrade.tick(buildInput());

    const stop = out.decisions.find(
      (d) => d.type === 'place-order' && d.intent?.reason === 'protective-stop',
    );
    expect(stop).toBeDefined();
    if (stop === undefined || stop.type !== 'place-order') {
      throw new Error('expected a protective-stop place-order');
    }

    expect(stop.intent.side).toBe('SELL');
    expect(stop.intent.reason).toBe('protective-stop');
    expect(stop.params.type).toBe('STOP_LOSS_LIMIT');
    expect(stop.intent.clientOrderId).toBe(PROTECTIVE_ID);

    // stopPrice = avgEntry × stopLoss = 100 × 0.96 = 96.00 (tickSize 0.01).
    expect(new Decimal(stop.params.stopPrice as string).toNumber()).toBeCloseTo(96, 2);
    // limit price = stopPrice × limitOffsetPercentage = 96 × 0.995 = 95.52.
    expect(
      new Decimal(stop.params.price as string).lt(new Decimal(stop.params.stopPrice as string)),
    ).toBe(true);
  });

  it('preserves the position state on arm (arm is not a sell)', () => {
    const out = trailingTrade.tick(buildInput());
    expect(out.nextState.avgEntryPrice).toBe('100');
    expect(out.nextState.heldQuantity).toBe('2');
  });
});

describe('evaluateProtectiveStopArm — arming logic', () => {
  it('places when none resting; full held qty floored to step', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ heldQuantity: '2.00009' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '2.00009',
    });
    expect(decisions).toHaveLength(1);
    const place = decisions[0];
    expect(isPlace(place)).toBe(true);
    if (!isPlace(place)) throw new Error('expected place');
    // 2.00009 floored to stepSize 0.0001 = 2.0000.
    expect(place.params.quantity).toBe('2.0000');
    expect(place.params.stopPrice).toBe('96.00');
    expect(place.params.price).toBe('95.52');
  });

  it('does not re-arm when the resting stop matches (drift below band)', () => {
    const input = buildInput({ openOrders: [restingProtectiveStop()] });
    const out = trailingTrade.tick(input);
    // No protective-stop place-order, no cancel: the resting order is left alone.
    expect(out.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
    expect(out.decisions.some(isCancel)).toBe(false);
  });

  it('leaves its own resting stop in place even when that stop locks the whole free balance (no self-cancel churn)', () => {
    // Regression: a resting STOP_LOSS_LIMIT locks the base on Binance, so the
    // wallet `free` reads 0 while the held position is 2. Without reclaiming the
    // qty our own stop locks, the sizing skipped, `desired` went null, and the
    // arm cancelled its own stop — then re-placed it once unlocked, ~15x/min.
    // The reclaim makes the sizing succeed, so the matched stop is left in place.
    const base = buildInput({ openOrders: [restingProtectiveStop()] });
    const input = {
      ...base,
      account: {
        balances: { BTC: { asset: 'BTC', free: new Decimal(0), locked: new Decimal(2) } },
        readable: true,
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;
    const decisions = evaluateProtectiveStopArm(input, {
      ...trailingTrade.initialState(base.config),
      avgEntryPrice: '100',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('re-arms with one replace-order when avgEntry drifts past the band', () => {
    // avgEntry 110 → stop 105.60; resting stop is 96.00, far past the 0.1% band.
    const decisions = evaluateProtectiveStopArm(
      buildInput({ avgEntryPrice: '110', openOrders: [restingProtectiveStop()] }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '110',
        heldQuantity: '2',
      },
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      type: 'replace-order',
      cancelOrderId: 9001,
      reason: 'tt-protective-stop-superseded',
      params: { stopPrice: '105.60' },
    });
  });

  // Guard: a priced re-arm must carry the former successor through one atomic replace-order.
  it('re-arms a drifted priced stop with one replace-order and no cancel-order', () => {
    const resting = restingProtectiveStop();
    const decisions = evaluateProtectiveStopArm(
      buildInput({ avgEntryPrice: '110', openOrders: [resting] }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '110',
        heldQuantity: '2',
      },
    );
    const successor = {
      type: 'place-order' as const,
      intent: {
        symbol: SYMBOL,
        side: 'SELL' as const,
        reason: 'protective-stop',
        clientOrderId: PROTECTIVE_ID,
        deferrable: true,
      },
      params: {
        type: 'STOP_LOSS_LIMIT' as const,
        stopPrice: '105.60',
        price: '105.07',
        quantity: '2.0000',
        timeInForce: 'GTC' as const,
      },
    };
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toEqual({
      type: 'replace-order',
      cancelOrderId: resting.orderId,
      reason: 'tt-protective-stop-superseded',
      intent: successor.intent,
      params: successor.params,
    });
    expect(decisions.some((decision) => decision.type === 'cancel-order')).toBe(false);
  });

  it('leaves a resting stop with no readable stopPrice in place (no cancel/replace churn)', () => {
    // Regression: some Binance open-orders snapshots return an empty/zero
    // stopPrice for a resting STOP_LOSS_LIMIT (seen on the cold-load REST path).
    // The resting order is still ours (matched by clientOrderId) and valid; if
    // we treated an unreadable readback as "drifted" we'd cancel + re-place an
    // identical stop every tick — an exchange-weight storm that never converges.
    const decisions = evaluateProtectiveStopArm(
      buildInput({ openOrders: [restingProtectiveStop({ stopPrice: undefined })] }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '2',
      },
    );
    expect(decisions).toHaveLength(0);
  });

  it('leaves a resting stop with an unparseable stopPrice in place (no churn)', () => {
    const decisions = evaluateProtectiveStopArm(
      buildInput({ openOrders: [restingProtectiveStop({ stopPrice: 'not-a-number' })] }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '2',
      },
    );
    expect(decisions).toHaveLength(0);
  });

  it('disabled ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(
      buildInput({ protectiveStop: { enabled: false } }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '2',
      },
    );
    expect(decisions).toEqual([]);
  });

  // Guard: pins buildCancel, not buildReplace, when the resting stop has no successor to hand back.
  it('no resolved level with a resting stop ⇒ one bare cancel-order', () => {
    const resting = restingProtectiveStop();
    const decisions = evaluateProtectiveStopArm(
      buildInput({ stopLossPercentage: '', openOrders: [resting] }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '2',
      },
    );
    expect(decisions).toEqual([
      {
        type: 'cancel-order',
        orderId: resting.orderId,
        symbol: resting.symbol,
        reason: 'tt-protective-stop-superseded',
      },
    ]);
    expect(decisions.some((decision) => decision.type === 'replace-order')).toBe(false);
  });

  it('missing protectiveStop block (raw stored config) ⇒ no decisions', () => {
    const input = buildInput();
    // Simulate a pre-feature raw config row: drop the block entirely.
    const config = {
      ...input.config,
      sell: { ...input.config.sell, protectiveStop: undefined },
    } as unknown as TTConfig;
    const decisions = evaluateProtectiveStopArm(
      { ...input, config },
      { ...trailingTrade.initialState(input.config), avgEntryPrice: '100', heldQuantity: '2' },
    );
    expect(decisions).toEqual([]);
  });

  it('no position (avgEntryPrice null) ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ avgEntryPrice: null }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: null,
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('zero held quantity ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ heldQuantity: '0' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '0',
    });
    expect(decisions).toEqual([]);
  });

  it('null held quantity ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ heldQuantity: null }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: null,
    });
    expect(decisions).toEqual([]);
  });

  it('position decayed below minNotional WHILE a stop is resting ⇒ leaves it resting and reports base-below-exchange-minimum', () => {
    // The resting stop still protects more than the wallet can currently arm, and cancelling it would leave the held position naked with no replacement possible.
    const input = buildInput({
      currentPrice: '100',
      heldQuantity: '0.05',
      openOrders: [restingProtectiveStop()],
    });
    const out = trailingTrade.tick(input);
    const decisions = out.decisions;
    const arm = evaluateProtectiveStop(input, {
      ...trailingTrade.initialState(input.config),
      avgEntryPrice: '100',
      heldQuantity: '0.05',
    });
    expect(decisions.some((d) => d.type === 'cancel-order')).toBe(false);
    expect(arm.decisions).toEqual([]);
    expect(out.nextState.protectiveStopBlocker?.reason).toBe('base-below-exchange-minimum');
    expect(out.logs).toEqual([
      expect.objectContaining({
        level: 'warn',
        message: 'tt-protective-stop-blocked',
        context: expect.objectContaining({ reason: 'base-below-exchange-minimum' }),
      }),
    ]);
  });

  it('position decayed below minNotional with NO stop resting ⇒ records the exchange minimum blocker', () => {
    // Same decay, but nothing resting: there is nothing to cancel; the tick records the sizing refusal with no resting stop detail.
    const input = buildInput({ heldQuantity: '0.05' });
    const out = trailingTrade.tick(input);

    expect(out.decisions.some((d) => d.type === 'cancel-order')).toBe(false);
    expect(out.nextState.protectiveStopBlocker).toMatchObject({
      reason: 'base-below-exchange-minimum',
      detail: expect.objectContaining({ resting: null }),
    });
  });

  it('non-positive avgEntryPrice ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ avgEntryPrice: '0' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '0',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it.each(['', '0', '1'])('stopLossPercentage %s (no loss-side stop) ⇒ no decisions', (sl) => {
    const decisions = evaluateProtectiveStopArm(buildInput({ stopLossPercentage: sl }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('unparseable limitOffsetPercentage ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(
      buildInput({ protectiveStop: { enabled: true, limitOffsetPercentage: 'bad' } }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '2',
      },
    );
    expect(decisions).toEqual([]);
  });

  it('non-positive tickSize ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ tickSize: '0' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('unparseable tickSize ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ tickSize: 'bad' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('non-positive stepSize ⇒ no decisions', () => {
    const decisions = evaluateProtectiveStopArm(buildInput({ stepSize: '0' }), {
      ...trailingTrade.initialState(buildInput().config),
      avgEntryPrice: '100',
      heldQuantity: '2',
    });
    expect(decisions).toEqual([]);
  });

  it('quantity floored below step ⇒ no decisions (degenerate sized qty)', () => {
    // held 0.00005 < stepSize 0.0001 floors to 0.
    const decisions = evaluateProtectiveStopArm(
      buildInput({ heldQuantity: '0.00005', stepSize: '0.0001' }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '100',
        heldQuantity: '0.00005',
      },
    );
    expect(decisions).toEqual([]);
  });

  it('stop floored below a tick ⇒ no decisions (degenerate stop level)', () => {
    // avgEntry 0.0001 × 0.96 = 0.000096 floors to 0 at tickSize 0.01.
    const decisions = evaluateProtectiveStopArm(
      buildInput({ avgEntryPrice: '0.0001', tickSize: '0.01' }),
      {
        ...trailingTrade.initialState(buildInput().config),
        avgEntryPrice: '0.0001',
        heldQuantity: '2',
      },
    );
    expect(decisions).toEqual([]);
  });
});

// A resting SELL that is NOT ours: an operator's manual order, or a ghost left
// behind by a deleted profile. It locks base we cannot release, so the stop is
// unfundable — the position is left undefended and today nothing says so.
const foreignRestingSell = (over: Partial<OpenOrder> = {}): OpenOrder =>
  restingProtectiveStop({
    orderId: 7777,
    clientOrderId: 'ghost-deleted-profile-stop',
    ...over,
  });

// The blocker is not on TTState yet; read it structurally so the test compiles
// today (RED on the assertion, not on the type).
const blockerOf = (
  state: unknown,
): { reason?: string; detail?: Record<string, unknown> } | null | undefined =>
  (
    state as {
      protectiveStopBlocker?: { reason?: string; detail?: Record<string, unknown> } | null;
    }
  ).protectiveStopBlocker;

describe('protective stop — a foreign resting SELL holding the base (#613)', () => {
  it('reports a blocker naming the foreign order instead of failing silently', () => {
    // Held 2, but a foreign SELL locks the whole position ⇒ free is 0 and the
    // reclaim (own-order only) is 0 ⇒ the stop cannot be sized. Today the tick
    // emits nothing at all: no order, no cancel, no signal. The operator's
    // position is unprotected and the dashboard cannot say why.
    const base = buildInput({ openOrders: [foreignRestingSell({ origQty: '2' })] });
    const input = {
      ...base,
      account: {
        balances: { BTC: { asset: 'BTC', free: new Decimal(0), locked: new Decimal(2) } },
        readable: true,
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    const out = trailingTrade.tick(input);

    expect(out.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
    const blocker = blockerOf(out.nextState);
    expect(blocker?.reason).toBe('base-locked-by-foreign-order');
    expect(blocker?.detail).toMatchObject({ foreignOrderId: 7777 });
  });
});

// No foreign order to blame: the wallet holds less base than the tracked position (drift, a withdrawal, or coins locked by an order this profile cannot see). Silence here is the same defect as the foreign-lock silence, so it gets its own blocker — and the resting stop is LEFT alone: cancelling a live stop we merely cannot resize strips real protection.
describe('protective stop — nothing armable and no foreign order to name', () => {
  it('blocks (and keeps the resting stop) when the free base is below the exchange minimum', () => {
    // The wallet holds only what our own dust stop locks: 0.05 at stop 96 = 4.8,
    // below minNotional 10.
    const base = buildInput({
      openOrders: [restingProtectiveStop({ origQty: '0.05' })],
    });
    const input = {
      ...base,
      account: {
        balances: { BTC: { asset: 'BTC', free: new Decimal(0), locked: new Decimal('0.05') } },
        readable: true,
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    const out = trailingTrade.tick(input);
    expect(blockerOf(out.nextState)).toMatchObject({
      reason: 'base-below-exchange-minimum',
      detail: { required: '2.0000', free: '0', available: '0.05' },
    });
    expect(out.decisions.some(isCancel)).toBe(false);
    expect(out.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
  });

  it('blocks with base-short-of-tracked-position when no base is free at all', () => {
    const base = buildInput();
    const input = {
      ...base,
      account: {
        balances: { BTC: { asset: 'BTC', free: new Decimal(0), locked: new Decimal(0) } },
        readable: true,
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    expect(blockerOf(trailingTrade.tick(input).nextState)?.reason).toBe(
      'base-short-of-tracked-position',
    );
  });
});

describe('protective stop — the blocker is position-scoped', () => {
  it('clears a stale blocker once the position is gone', () => {
    const base = buildInput({ avgEntryPrice: null, heldQuantity: null });
    const input = {
      ...base,
      state: { ...base.state, protectiveStopBlocker: { reason: 'base-locked-by-foreign-order' } },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    expect(blockerOf(trailingTrade.tick(input).nextState)).toBeNull();
  });

  it('still clears the blocker on a basis-less body that kept its coins', () => {
    // Deliberately NOT the adapter's rule. A running tick re-derives the refusal from live exchange state and re-publishes it, so a record it can no longer re-derive must not be left standing: frozen band prices would keep alerting with a remedy that can never resolve. The adapter is the conservative one precisely because it has no tick to re-derive anything.
    const base = buildInput({ avgEntryPrice: null, heldQuantity: '2' });
    const input = {
      ...base,
      state: { ...base.state, protectiveStopBlocker: { reason: 'base-locked-by-foreign-order' } },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    expect(blockerOf(trailingTrade.tick(input).nextState)).toBeNull();
  });

  it('clears the blocker on the operator trigger-sell that closes the position', () => {
    // The override branch is TERMINAL: it returns before the flat-path clears further down the chain, so whatever its reset omits is what gets committed. The operator's usual reason for force-closing is that the stop was refused, which makes this the common path, not a corner — and a kill-switch or symbol pause after it means no later tick ever heals the row.
    const base = buildInput({
      avgEntryPrice: '100',
      currentPrice: '105.00',
      override: {
        kind: 'trigger-sell',
        overrideActionId: '01234567-89ab-4cde-89ab-cdef0123456a',
      },
    });
    const input = {
      ...base,
      state: {
        ...base.state,
        protectiveStopBlocker: { reason: 'base-locked-by-foreign-order' },
        exitBlocker: { reason: 'no-exit-configured' },
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    const next = trailingTrade.tick(input).nextState;
    expect(blockerOf(next)).toBeNull();
    expect(next.exitBlocker).toBeNull();
  });

  it('applies the shared full-exit reset on an operator trigger-sell', () => {
    // Pins the helper, not the field list: this branch kept its own hand-copy of the reset and had already drifted from the three strategy-initiated sell sites, leaving the bull-pyramid counters alive across a manual close.
    const base = buildInput({
      avgEntryPrice: '100',
      currentPrice: '105.00',
      override: {
        kind: 'trigger-sell',
        overrideActionId: '01234567-89ab-4cde-89ab-cdef0123456b',
      },
    });
    const input = {
      ...base,
      state: { ...base.state, bullAddCount: 2, lastBullAddPrice: '104', entryConfirmCount: 3 },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;

    const next = trailingTrade.tick(input).nextState;
    expect(next.bullAddCount).toBeNull();
    expect(next.lastBullAddPrice).toBeNull();
    expect(next.entryConfirmCount).toBe(0);
    expect(next.forceSellFirstSeenAtMs).toBeNull();
    expect(next.avgEntryPrice).toBeNull();
    expect(next.currentGridTradeIndex).toBeNull();
  });
});

describe('protective stop — quantity drift on the resting stop (#613)', () => {
  it('re-arms at the full quantity when a foreign lock cleared and free grew back', () => {
    // Our stop was armed at 0.5 while a foreign order locked the rest of the
    // position. That lock has cleared: free is back to the full 2, so the desired
    // quantity is 2. The stopPrice is UNCHANGED (96.00 = avgEntry × stopLoss), so
    // the price-drift band does not fire — and quantity is never compared, so the
    // position stays 75% unprotected forever.
    const input = buildInput({
      openOrders: [restingProtectiveStop({ origQty: '0.5', stopPrice: '96.00' })],
    });

    const out = trailingTrade.tick(input);

    const replacement = out.decisions.find((d) => d.type === 'replace-order');
    expect(replacement).toBeDefined();
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect(replacement.cancelOrderId).toBe(9001);
    expect(replacement.reason).toBe('tt-protective-stop-superseded');
    expect(replacement.intent.reason).toBe('protective-stop');
    expect(replacement.params.quantity).toBe('2.0000');
    expect(replacement.params.stopPrice).toBe('96.00');
    expect(out.decisions.some((d) => isCancel(d) && d.orderId === 9001)).toBe(false);
  });
});

describe('findRestingProtectiveStop — status + identity filter', () => {
  it('matches a NEW protective stop', () => {
    const found = findRestingProtectiveStop([restingProtectiveStop()], PROFILE_ID, SYMBOL);
    expect(found?.orderId).toBe(9001);
  });

  it('matches a PARTIALLY_FILLED protective stop', () => {
    const found = findRestingProtectiveStop(
      [restingProtectiveStop({ status: 'PARTIALLY_FILLED' })],
      PROFILE_ID,
      SYMBOL,
    );
    expect(found?.orderId).toBe(9001);
  });

  it.each(['FILLED', 'CANCELED'] as const)('does not match a %s protective stop', (status) => {
    const found = findRestingProtectiveStop(
      [restingProtectiveStop({ status })],
      PROFILE_ID,
      SYMBOL,
    );
    expect(found).toBeUndefined();
  });

  it('matches a PENDING_CANCEL protective stop so it cannot double-arm', () => {
    // A cancel in flight is not off-book: the stop still locks base and must
    // suppress a re-arm. The canonical isRestingSell denylist keeps it resting;
    // the old inline NEW/PARTIALLY_FILLED allowlist wrongly dropped it (fail-OPEN).
    const found = findRestingProtectiveStop(
      [restingProtectiveStop({ status: 'PENDING_CANCEL' })],
      PROFILE_ID,
      SYMBOL,
    );
    expect(found?.orderId).toBe(9001);
  });

  it('does not match a foreign clientOrderId', () => {
    const found = findRestingProtectiveStop(
      [restingProtectiveStop({ clientOrderId: 'tt-other-s' })],
      PROFILE_ID,
      SYMBOL,
    );
    expect(found).toBeUndefined();
  });

  it('does not match a BUY with the protective id', () => {
    const found = findRestingProtectiveStop(
      [restingProtectiveStop({ side: 'BUY' })],
      PROFILE_ID,
      SYMBOL,
    );
    expect(found).toBeUndefined();
  });
});

describe('closingSellDecisions', () => {
  const closingSell = (): Decision =>
    buildSellDecision(buildInput(), 'grid-stop-loss', '2', 'stop-100');

  it('fuses the retraction and the close into one replace-order when a protective stop is resting', () => {
    const sell = closingSell();
    if (!isPlace(sell)) throw new Error('expected a place-order sell');
    const decisions = closingSellDecisions(
      buildInput({ openOrders: [restingProtectiveStop()] }),
      sell,
    );
    expect(decisions).toHaveLength(1);
    const fused = decisions[0];
    if (!isReplace(fused)) throw new Error('expected replace');
    expect(fused.cancelOrderId).toBe(9001);
    expect(fused.reason).toBe('tt-protective-stop-superseded');
    // The successor is the exit verbatim: fusing changes when the base is claimable, never what is sold.
    expect(fused.intent).toEqual(sell.intent);
    expect(fused.params).toEqual(sell.params);
    // A close is never sheddable. Deferring it under budget pressure would retire the stop and leave the position open behind nothing.
    expect('deferrable' in fused.intent).toBe(false);
  });

  it('returns the sell untouched when no protective stop is resting', () => {
    const sell = closingSell();
    const decisions = closingSellDecisions(buildInput(), sell);
    expect(decisions).toHaveLength(1);
    // Identity, not equality: the common no-stop path cannot drift from the plain close by construction.
    expect(decisions[0]).toBe(sell);
  });
});

describe('buildProtectiveStopReplace', () => {
  it('rejects a non-place successor', () => {
    expect(() =>
      buildProtectiveStopReplace(
        restingProtectiveStop(),
        { type: 'noop' },
        'tt-protective-stop-superseded',
      ),
    ).toThrow('protective stop replacement requires a place-order successor');
  });
});

describe('reclaimableOwnSellBase — base locked by the bot’s own resting protective stop', () => {
  it('returns the resting protective stop’s origQty', () => {
    const input = buildInput({ openOrders: [restingProtectiveStop({ origQty: '2' })] });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('2');
  });

  it('is zero when no protective stop is resting', () => {
    expect(reclaimableOwnSellBase(buildInput()).toFixed()).toBe('0');
  });

  it('ignores a foreign clientOrderId (an operator’s own resting SELL)', () => {
    const input = buildInput({
      openOrders: [restingProtectiveStop({ clientOrderId: 'tt-someone-else-s' })],
    });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('0');
  });

  it('ignores a BUY carrying the protective id', () => {
    const input = buildInput({ openOrders: [restingProtectiveStop({ side: 'BUY' })] });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('0');
  });

  it.each(['FILLED', 'CANCELED'] as const)(
    'ignores a %s protective stop (not resting)',
    (status) => {
      const input = buildInput({ openOrders: [restingProtectiveStop({ status })] });
      expect(reclaimableOwnSellBase(input).toFixed()).toBe('0');
    },
  );

  it('ignores a non-positive / unparseable origQty', () => {
    const input = buildInput({
      openOrders: [
        restingProtectiveStop({ origQty: '0' }),
        restingProtectiveStop({ origQty: 'x' }),
      ],
    });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('0');
  });

  it('reclaims only the unfilled remainder of a partially-filled stop', () => {
    // origQty 2, executedQty 0.5 ⇒ only 1.5 is still locked on Binance.
    const input = buildInput({
      openOrders: [
        restingProtectiveStop({ status: 'PARTIALLY_FILLED', origQty: '2', executedQty: '0.5' }),
      ],
    });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('1.5');
  });

  it('treats an unparseable executedQty as zero filled (reclaims full origQty)', () => {
    const input = buildInput({
      openOrders: [restingProtectiveStop({ origQty: '2', executedQty: 'x' })],
    });
    expect(reclaimableOwnSellBase(input).toFixed()).toBe('2');
  });
});

describe('resolveHeldForSell — reclaimable adds back own-order-locked base', () => {
  const state = (heldQuantity: string | null): TTState => ({ heldQuantity }) as unknown as TTState;
  const balances = (free: string, locked: string) =>
    ({
      balances: { BTC: { asset: 'BTC', free: new Decimal(free), locked: new Decimal(locked) } },
      readable: true,
    }) as never;

  it('caps held against free + reclaimable (so a self-locked stop still sizes)', () => {
    // free 0, held 2, reclaim 2 ⇒ min(2, 0+2) = 2 (the prior cap of min(2,0)=0 churned).
    expect(resolveHeldForSell(state('2'), 'BTC', balances('0', '2'), new Decimal(2))).toBe('2');
  });

  it('still caps at held when free + reclaimable exceeds it', () => {
    expect(resolveHeldForSell(state('2'), 'BTC', balances('1', '2'), new Decimal(2))).toBe('2');
  });

  it('defaults reclaimable to zero (byte-identical to the prior signature)', () => {
    expect(resolveHeldForSell(state('2'), 'BTC', balances('0', '0'))).toBe('0');
  });

  it('null heldQuantity falls back to free + reclaimable (total wallet holdings)', () => {
    expect(resolveHeldForSell(state(null), 'BTC', balances('0', '2'), new Decimal(2))).toBe('2');
  });
});

describe('TTConfigSchema — protectiveStop defaults', () => {
  it('parses a minimal config to a disabled protective stop with the default offset', () => {
    const parsed = TTConfigSchema.parse({
      symbol: SYMBOL,
      buy: {
        enabled: true,
        entrySizing: { mode: 'fixed', amount: '50' },
        avgEntryPriceRemoveThreshold: '0',
      },
      sell: { enabled: true, stopLossPercentage: '0.96', triggerPercentage: '1.05' },
    });
    expect(parsed.sell.protectiveStop.enabled).toBe(false);
    expect(parsed.sell.protectiveStop.limitOffsetPercentage).toBe('0.995');
    // `notify` is the pre-existing behaviour, so a profile that never set this
    // leaf keeps replaying byte-identically.
    expect(parsed.sell.protectiveStop.onBandBlock).toBe('notify');
  });
});

describe('buildSellDecision — MARKET shape unchanged when stopLimit omitted', () => {
  it('emits a plain MARKET SELL with the seed-hashed id', () => {
    const decision = buildSellDecision(buildInput(), 'grid-stop-loss', '2', 'stop-100');
    expect(decision.type).toBe('place-order');
    if (decision.type !== 'place-order') throw new Error('expected place');
    expect(decision.params).toEqual({ type: 'MARKET', quantity: '2' });
    expect(decision.intent.side).toBe('SELL');
    expect(decision.intent.reason).toBe('grid-stop-loss');
    // Seed-hashed id (not the protective-stop id).
    expect(decision.intent.clientOrderId).not.toBe(PROTECTIVE_ID);
    expect(decision.intent.clientOrderId.endsWith('-s')).toBe(true);
  });
});

// Fusion tests: for each position-closing sell path, with a protective stop resting, ONE replace-order both retires the stop and places the close. Ordering was never enough — between a separate cancel request and a separate place request the same base is claimable by the stop and by the exit, which is how one position gets sold twice.
describe('closing-sell fusion — one replace-order retires the stop and closes the position', () => {
  const fusedClose = (
    decisions: readonly Decision[],
    reason: string,
  ): Extract<Decision, { type: 'replace-order' }> => {
    const replaces = decisions.filter(isReplace);
    expect(replaces).toHaveLength(1);
    const fused = replaces[0];
    expect(fused.cancelOrderId).toBe(9001);
    expect(fused.reason).toBe('tt-protective-stop-superseded');
    expect(fused.intent.reason).toBe(reason);
    expect(fused.intent.side).toBe('SELL');
    expect(fused.params.type).toBe('MARKET');
    // The split shape is exactly what the fusion removes: no standalone retraction, and no second SELL placement behind it.
    expect(decisions.filter(isCancel)).toHaveLength(0);
    expect(decisions.filter((d) => isPlace(d) && d.intent.side === 'SELL')).toHaveLength(0);
    return fused;
  };

  it('stop-loss close fuses the retraction into the MARKET sell', () => {
    const out = trailingTrade.tick(
      buildInput({
        // Below 96 stop ⇒ in-process MARKET stop-loss fires.
        currentPrice: '90.00',
        openOrders: [restingProtectiveStop()],
      }),
    );
    fusedClose(out.decisions, 'grid-stop-loss');
  });

  it('sizes the in-process stop-loss off the real position when the resting stop locks the whole free balance', () => {
    // The exit path sizes via resolveHeldForSell too: a resting STOP_LOSS_LIMIT
    // locks the full position, so without reclaiming its qty `free` reads 0 and
    // the stop-loss would skip — the position could never close in-process while
    // its own protective stop rests. With the reclaim it sizes the full 2.
    const base = buildInput({ currentPrice: '90.00', openOrders: [restingProtectiveStop()] });
    const input = {
      ...base,
      account: {
        balances: { BTC: { asset: 'BTC', free: new Decimal(0), locked: new Decimal(2) } },
        readable: true,
      },
    } as unknown as TickInput<TTConfig, TTState, TTBundle>;
    const out = trailingTrade.tick(input);
    const fused = fusedClose(out.decisions, 'grid-stop-loss');
    // Full position, floored to stepSize 0.0001 (not skipped to no-balance).
    expect(fused.params.quantity).toBe('2.0000');
  });

  it('trailing-stop close fuses the retraction into the MARKET sell', () => {
    const out = trailingTrade.tick(
      buildInput({
        // highSinceBuy 110, trailingStop 0.98 ⇒ trailing sell at <= 107.8.
        // 100 is above the 96 stop (no stop-loss) and below 107.8 ⇒ trailing fires.
        avgEntryPrice: '100',
        highSinceBuy: '110',
        trailingStopPercentage: '0.98',
        currentPrice: '100.00',
        openOrders: [restingProtectiveStop()],
      }),
    );
    fusedClose(out.decisions, 'grid-sell');
  });

  it('technicals-force-sell close fuses the retraction into the MARKET sell', () => {
    const technicals: TTConfig['technicals'] = {
      useOnlyWithinMin: 2,
      ifExpires: 'do-not-buy',
      intervals: [
        {
          interval: '1m',
          whenStrongBuy: false,
          whenBuy: false,
          whenSell: false,
          whenStrongSell: true,
          whenNeutral: false,
        },
      ],
      // Opt out of the sub-1h confirm/cooldown defaults so the force-sell emits
      // on this single tick (a 1m row would otherwise arm a 1-minute window).
      forceSellConfirmMinutes: 0,
      forceSellReentryCooldownMinutes: 0,
    } as unknown as TTConfig['technicals'];
    const out = trailingTrade.tick(
      buildInput({
        // 102 is in profit (above 100), below the 105 trigger, above the 96 stop:
        // only the technicals force-sell branch can fire.
        avgEntryPrice: '100',
        currentPrice: '102.00',
        technicals,
        signals: [
          {
            interval: '1m',
            signal: {
              symbol: SYMBOL,
              recommendation: 'STRONG_SELL',
              maRecommendation: null,
              oscRecommendation: null,
              receivedAtMs: NOW_MS,
              indicators: null,
            },
          },
        ],
        openOrders: [restingProtectiveStop()],
      }),
    );
    fusedClose(out.decisions, 'technicals-force-sell');
  });

  it('regime-exit close fuses the retraction into the MARKET sell', () => {
    const out = trailingTrade.tick(
      buildInput({
        // No stop-loss configured (so neither the in-process stop nor the
        // protective arm interferes); a confirmed daily bear drives the
        // cash-rotation exit. The resting protective stop in openOrders is
        // injected directly to exercise the cancel.
        stopLossPercentage: '',
        avgEntryPrice: '100',
        currentPrice: '95.00',
        regime: { ma: 'sma', period: 3, confirmBars: 2, onBear: { exitToCash: true } },
        dailyCloses: ['100', '100', '100', '90', '88'],
        openOrders: [restingProtectiveStop()],
      }),
    );
    fusedClose(out.decisions, 'regime-exit');
  });

  it('operator trigger-sell override fuses the retraction into the MARKET sell', () => {
    const out = trailingTrade.tick(
      buildInput({
        avgEntryPrice: '100',
        currentPrice: '105.00',
        override: {
          kind: 'trigger-sell',
          overrideActionId: '01234567-89ab-4cde-89ab-cdef01234567',
        },
        openOrders: [restingProtectiveStop()],
      }),
    );
    const fused = fusedClose(out.decisions, 'manual');
    // Attribution rides the successor intent. Lose it in the fusion and an operator-triggered close becomes indistinguishable from an automated one.
    expect(fused.intent.overrideActionId).toBe('01234567-89ab-4cde-89ab-cdef01234567');
  });

  it('manual-order SELL override fuses the retraction into the MARKET sell', () => {
    const out = trailingTrade.tick(
      buildInput({
        avgEntryPrice: '100',
        currentPrice: '105.00',
        override: {
          kind: 'manual-order',
          overrideActionId: '01234567-89ab-4cde-89ab-cdef01234568',
          payload: { side: 'SELL', type: 'MARKET', quantity: '2' },
        },
        openOrders: [restingProtectiveStop()],
      }),
    );
    const fused = fusedClose(out.decisions, 'manual');
    expect(fused.intent.overrideActionId).toBe('01234567-89ab-4cde-89ab-cdef01234568');
  });

  // The fusion places the operator's sell AS the successor, and a `replace-order` carries exactly one. A partial sell that retired the stop would leave the remainder with no protective order at all until a later tick armed one, and this branch returns before `evaluateProtectiveStop`, so on an hourly or daily profile that is an hour or a day rather than a moment.
  it('manual-order SELL smaller than the position leaves the stop resting', () => {
    const out = trailingTrade.tick(
      buildInput({
        avgEntryPrice: '100',
        currentPrice: '105.00',
        heldQuantity: '2',
        override: {
          kind: 'manual-order',
          overrideActionId: '01234567-89ab-4cde-89ab-cdef0123456a',
          payload: { side: 'SELL', type: 'MARKET', quantity: '1' },
        },
        openOrders: [restingProtectiveStop()],
      }),
    );
    expect(out.decisions.some(isReplace)).toBe(false);
    expect(out.decisions.some(isCancel)).toBe(false);
    expect(out.decisions.some((d) => isPlace(d) && d.intent.side === 'SELL')).toBe(true);
  });

  // Fails closed: an unknown position size is not evidence of a full close, and retiring the stop off a number the strategy does not have trades the protection for nothing.
  it('manual-order SELL with no tracked position leaves the stop resting', () => {
    const out = trailingTrade.tick(
      buildInput({
        avgEntryPrice: '100',
        currentPrice: '105.00',
        heldQuantity: null,
        override: {
          kind: 'manual-order',
          overrideActionId: '01234567-89ab-4cde-89ab-cdef0123456b',
          payload: { side: 'SELL', type: 'MARKET', quantity: '2' },
        },
        openOrders: [restingProtectiveStop()],
      }),
    );
    expect(out.decisions.some(isReplace)).toBe(false);
  });

  it('manual-order BUY override does NOT retire the resting protective stop', () => {
    const out = trailingTrade.tick(
      buildInput({
        avgEntryPrice: '100',
        currentPrice: '105.00',
        override: {
          kind: 'manual-order',
          overrideActionId: '01234567-89ab-4cde-89ab-cdef01234569',
          payload: { side: 'BUY', type: 'MARKET', quoteAmount: '50' },
        },
        openOrders: [restingProtectiveStop()],
      }),
    );
    // A BUY adds exposure; the stop stays correctly in place ⇒ neither a cancel nor a replacement retires it.
    expect(out.decisions.some(isCancel)).toBe(false);
    expect(out.decisions.some(isReplace)).toBe(false);
    expect(out.decisions.some((d) => isPlace(d) && d.intent.side === 'BUY')).toBe(true);
  });
});

describe('protective stop — outside Binance’s PERCENT_PRICE_BY_SIDE band', () => {
  const BAND: PercentPriceBySideFilter = {
    bidMultiplierUp: '1.1',
    bidMultiplierDown: '0.5',
    askMultiplierUp: '2',
    askMultiplierDown: '0.95',
    avgPriceMins: 5,
  };

  it('emits neither the place nor the cancel and records the refusal', () => {
    // stop 96.00 / limit 95.52 against a floor of 105 × 0.95 = 99.75.
    const out = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    expect(out.decisions.some(isCancel)).toBe(false);
    expect(out.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
    expect(blockerOf(out.nextState)).toMatchObject({
      reason: 'price-outside-exchange-band',
      detail: { stopPrice: '96.00', price: '95.52', floor: '99.75', terminal: false },
    });
  });

  it('round-trips the new blocker through the persisted-state schema', () => {
    // The blocker is written to `symbol_states` and re-parsed on the next tick's
    // load: a reason the schema does not know reads back as a corrupt row.
    const blocked = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    ).nextState;

    const reloaded = TTStateSchema.parse(JSON.parse(JSON.stringify(blocked)));

    expect(reloaded.protectiveStopBlocker?.reason).toBe('price-outside-exchange-band');
  });

  it('accepts every reason the core vocabulary defines, not just this one', () => {
    // The schema's reason enum is a hand-copy of the core list. The round trip
    // above only ever feeds it the one reason this file is about, so it passes
    // with the other three missing. Drive the loop off the exported list and the
    // failure names the reason that went missing.
    const serialised: unknown = JSON.parse(
      JSON.stringify(
        trailingTrade.tick(
          buildInput({ openOrders: [restingProtectiveStop({ stopPrice: '80.00' })] }),
        ).nextState,
      ),
    );

    for (const reason of PROTECTIVE_STOP_BLOCKER_REASONS) {
      const parsed = TTStateSchema.parse({
        ...(serialised as object),
        protectiveStopBlocker: { reason },
      });
      expect(parsed.protectiveStopBlocker).toEqual({ reason });
    }
    // Without this the loop survives the enum being widened to z.string(),
    // which is a plausible repair when a parse blows up somewhere else.
    expect(() =>
      TTStateSchema.parse({
        ...(serialised as object),
        protectiveStopBlocker: { reason: 'not-a-real-reason' },
      }),
    ).toThrow();
  });

  it('onBandBlock notify is the default and leaves the refusal in place', () => {
    // Pinned so the default can never drift to a mode that changes what an
    // existing profile does the moment it is deployed.
    const parsed = TTConfigSchema.parse({
      symbol: SYMBOL,
      buy: {
        enabled: true,
        entrySizing: { mode: 'fixed', amount: '50' },
        avgEntryPriceRemoveThreshold: '0',
      },
      sell: { enabled: true, stopLossPercentage: '0.96', triggerPercentage: '1.05' },
    });
    expect(parsed.sell.protectiveStop.onBandBlock).toBe('notify');
  });

  it('onBandBlock clamp raises the stop until the exchange will take the order', () => {
    const out = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    expect(blockerOf(out.nextState)).toBeNull();
    const replacement = out.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect(replacement.intent.reason).toBe('protective-stop');
    const params = replacement.params as { stopPrice: string; price: string };
    // The trigger moved off the configured `100 × 0.96` to the exchange floor.
    expect(params.stopPrice).toBe('101.25');
    // The criterion that decides whether Binance accepts it: the LIMIT leg, the
    // lower of the two, must clear `reference × askMultiplierDown`. The trigger
    // is floored onto the tick grid AFTER the clamp, so this also proves that
    // rounding cannot drop it back under the floor.
    expect(new Decimal(params.price).gte(new Decimal('105').mul('0.95'))).toBe(true);
  });

  it('onBandBlock clamp floors against the recent 1m high, which the exchange average can sit at', () => {
    // A last trade of 105 with a 106 high a minute ago: the exchange bands against its 5-minute average, so the floor is measured from 106 and not 105 (101.25 without it).
    const out = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        minuteHigh: '106',
        protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    const replacement = out.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect((replacement.params as { stopPrice: string }).stopPrice).toBe('102.21');
  });

  it('onBandBlock clamp leaves a stop the band already accepts exactly where it is', () => {
    // The configured 100 × 0.96 = 96 clears a floor of 99 × 0.95 ÷ 0.995 × 1.01
    // ≈ 95.47, so the clamp is inert. The operator's stop must not creep upward
    // on a mode that exists only to rescue a refusal.
    const out = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        currentPrice: '99.00',
        protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    const replacement = out.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect(replacement.intent.reason).toBe('protective-stop');
    expect((replacement.params as { stopPrice: string }).stopPrice).toBe('96.00');
  });

  it('arms unchanged on a symbol Binance publishes no band for', () => {
    const out = trailingTrade.tick(
      buildInput({ openOrders: [restingProtectiveStop({ stopPrice: '80.00' })] }),
    );
    expect(blockerOf(out.nextState)).toBeNull();
    expect(
      out.decisions.some(
        (d) => d.type === 'replace-order' && d.intent.reason === 'protective-stop',
      ),
    ).toBe(true);
  });

  const TRAIL_BOUNDS: TrailingDeltaFilter = {
    minTrailingAboveDelta: 10,
    maxTrailingAboveDelta: 2000,
    minTrailingBelowDelta: 10,
    maxTrailingBelowDelta: 2000,
  };

  const nativeTrail = (over: BuildOpts = {}): ReturnType<typeof trailingTrade.tick> =>
    trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        trailingDelta: TRAIL_BOUNDS,
        protectiveStop: {
          enabled: true,
          limitOffsetPercentage: '0.995',
          onBandBlock: 'native-trail',
        },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
        ...over,
      }),
    );

  it('onBandBlock native-trail places a STOP_LOSS carrying only the distance', () => {
    const out = nativeTrail();
    expect(blockerOf(out.nextState)).toBeNull();
    const replacement = out.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect(replacement.intent.reason).toBe('protective-stop');
    // `sell.stopLossPercentage: 0.96` is a 4% stop, so 400 bips go to Binance —
    // the configured distance, where `clamp` would have moved the trigger up to
    // 101.25 and left under 4%.
    expect(replacement.params).toEqual({
      type: 'STOP_LOSS',
      quantity: '2.0000',
      trailingDelta: 400,
    });
    // The old priced stop goes in the same batch — leaving both would double the
    // sell size the moment either triggers.
    expect(out.decisions.some((d) => isCancel(d) && d.orderId === 9001)).toBe(false);
  });

  // Guard: pins the rearm === false arm of the native-trail build callback on a cold start, not the already-covered priced-to-native switch or native re-arm paths (both rearm: true).
  // WHY: A first arm is never deferrable because nothing is resting behind it.
  it('onBandBlock native-trail cold-start places one non-deferrable STOP_LOSS', () => {
    const out = nativeTrail({ openOrders: [] });
    expect(out.decisions).toHaveLength(1);
    const place = out.decisions[0];
    expect(isPlace(place)).toBe(true);
    if (!isPlace(place)) throw new Error('expected one protective-stop place-order');
    expect(place.params).toEqual({
      type: 'STOP_LOSS',
      quantity: '2.0000',
      trailingDelta: 400,
    });
    expect(place.intent.deferrable).toBeUndefined();
  });

  it('falls back to the refusal when the symbol publishes no TRAILING_DELTA bounds', () => {
    const { trailingDelta: _dropped, ...noBounds } = {
      trailingDelta: TRAIL_BOUNDS,
      percentPriceBySide: BAND,
    };
    const out = trailingTrade.tick(
      buildInput({
        ...noBounds,
        protectiveStop: {
          enabled: true,
          limitOffsetPercentage: '0.995',
          onBandBlock: 'native-trail',
        },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    expect(blockerOf(out.nextState)?.reason).toBe('price-outside-exchange-band');
    expect(out.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
  });

  it('leaves a resting trail alone while its distance still matches, re-arms when it does not', () => {
    // Cancel + re-place resets the high-water mark Binance has been tracking, so
    // a matching trail must be left exactly where it is.
    const trailing = (delta: number): OpenOrder =>
      restingProtectiveStop({
        type: 'STOP_LOSS',
        price: '0',
        stopPrice: undefined,
        trailingDelta: delta,
      });

    const settled = nativeTrail({ openOrders: [trailing(400)] });
    expect(settled.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
    expect(settled.decisions.some(isCancel)).toBe(false);

    const stale = nativeTrail({ openOrders: [trailing(500)] });
    const replacement = stale.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    expect(replacement.intent.reason).toBe('protective-stop');
    expect(replacement.params).toMatchObject({ trailingDelta: 400 });
  });
  // Both escapes leave no blocker behind — nothing was refused in the end — so a
  // metric is the only trace that the order resting at Binance is not the one
  // the operator configured.
  it('reports the clamp as a band adjustment on the metric series', () => {
    const out = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    expect(out.metrics).toContainEqual({
      name: 'protective_stop_band_adjusted',
      value: 1,
      tags: { symbol: SYMBOL, reason: 'floor-clamped' },
    });
  });

  it('reports the native-trail substitution on the same series', () => {
    expect(nativeTrail().metrics).toContainEqual({
      name: 'protective_stop_band_adjusted',
      value: 1,
      tags: { symbol: SYMBOL, reason: 'native-trail' },
    });
  });

  it('counts adjustments applied, not ticks spent holding an adjusted stop', () => {
    // The clamp still binds on this tick, but the clamped stop is already resting
    // at exactly the level the arm would send, so nothing goes out. The level is
    // read back off the arm rather than written down, so the fixture cannot drift
    // away from the clamp it is meant to settle on.
    const clamp = (openOrders: readonly OpenOrder[]) =>
      trailingTrade.tick(
        buildInput({
          percentPriceBySide: BAND,
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
          openOrders,
        }),
      );
    const armed = clamp([restingProtectiveStop({ stopPrice: '80.00' })]);
    const replacement = armed.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    const params = replacement.params as { stopPrice: string; price: string; quantity: string };

    const settled = clamp([
      restingProtectiveStop({
        stopPrice: params.stopPrice,
        price: params.price,
        origQty: params.quantity,
      }),
    ]);
    expect(settled.decisions.some((d) => isPlace(d) && d.intent.reason === 'protective-stop')).toBe(
      false,
    );
    expect(settled.metrics.map((m) => m.name)).not.toContain('protective_stop_band_adjusted');
  });

  it('widens the re-arm band while the exchange floor is what holds the stop up', () => {
    // The clamped level is a fraction of the CURRENT price, so it moves whenever
    // the market does. At the shared 0.1% default that rewrites the resting order
    // on almost every tick for as long as the band binds; a whole percent is what
    // makes that quiet without letting a materially stale level stand.
    const clamp = (openOrders: readonly OpenOrder[]) =>
      trailingTrade.tick(
        buildInput({
          percentPriceBySide: BAND,
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.995', onBandBlock: 'clamp' },
          openOrders,
        }),
      );
    const armed = clamp([restingProtectiveStop({ stopPrice: '80.00' })]);
    const replacement = armed.decisions.find((d) => d.type === 'replace-order');
    if (replacement === undefined || replacement.type !== 'replace-order') {
      throw new Error('expected a protective-stop replacement');
    }
    const params = replacement.params as { stopPrice: string; price: string; quantity: string };
    const drifted = (by: string): OpenOrder =>
      restingProtectiveStop({
        stopPrice: new Decimal(params.stopPrice).mul(by).toFixed(4),
        price: params.price,
        origQty: params.quantity,
      });

    const held = clamp([drifted('1.005')]);
    expect(
      held.decisions.some(
        (d) => d.type === 'replace-order' && d.intent.reason === 'protective-stop',
      ),
    ).toBe(false);

    const rewritten = clamp([drifted('1.02')]);
    expect(
      rewritten.decisions.some(
        (d) => d.type === 'replace-order' && d.intent.reason === 'protective-stop',
      ),
    ).toBe(true);
  });

  it('stays silent while the band leaves the configured stop alone', () => {
    // The default `notify` mode substitutes nothing: its refusal is already a
    // blocker on state, and a stop the band accepts is not an adjustment at all.
    const refused = trailingTrade.tick(
      buildInput({
        percentPriceBySide: BAND,
        openOrders: [restingProtectiveStop({ stopPrice: '80.00' })],
      }),
    );
    const armed = trailingTrade.tick(
      buildInput({ openOrders: [restingProtectiveStop({ stopPrice: '80.00' })] }),
    );
    for (const out of [refused, armed]) {
      expect(out.metrics.map((m) => m.name)).not.toContain('protective_stop_band_adjusted');
    }
  });
});
