// The exit blocker is state, not a decision: a held tick that emits nothing must
// still leave a readable record of the rung it stopped at, and a flat position
// must not keep one. These drive the whole tick(), so they also pin the two
// gates the sell ladder never sees (sell disabled, an exit already resting).

import { Decimal } from '@app/money';
import type { OpenOrder, SymbolFilters, TickInput } from '@app/strategy-core';
import { describe, expect, it } from 'vitest';

import {
  trailingTrade,
  TTBundleSchema,
  TTConfigSchema,
  TTStateSchema,
  type TTBundle,
  type TTConfig,
  type TTState,
} from '../src/index.js';

const NOW_MS = 1_700_000_000_000;

const cfg = (sell: Record<string, unknown> = {}): TTConfig =>
  TTConfigSchema.parse({
    symbol: 'BTCUSDT',
    buy: {
      enabled: false,
      entrySizing: { mode: 'fixed', amount: '50' },
      avgEntryPriceRemoveThreshold: '0',
    },
    sell: { enabled: true, stopLossPercentage: '0', triggerPercentage: '1.05', ...sell },
  });

const state = (o: Partial<TTState> = {}): TTState =>
  TTStateSchema.parse({ schemaVersion: '2.0.0', triggers: { override: null }, ...o });

const restingSell = (): OpenOrder => ({
  orderId: 9,
  clientOrderId: 'resting-sell',
  symbol: 'BTCUSDT',
  side: 'SELL',
  type: 'LIMIT',
  status: 'NEW',
  price: '52000',
  origQty: '0.001',
  executedQty: '0',
  timeMs: NOW_MS,
});

const input = (o: {
  config?: TTConfig;
  state: TTState;
  openOrders?: readonly OpenOrder[];
  currentPrice?: string;
  filters?: SymbolFilters;
  minuteHigh?: string;
}): TickInput<TTConfig, TTState, TTBundle> => ({
  clock: { nowMs: () => NOW_MS },
  rng: { next: () => 0 },
  trigger: { kind: 'tick' },
  profile: {
    id: 'p1',
    userId: 'u1',
    binanceMode: 'test',
    status: 'running',
    strategyVersion: '1.0.0',
  },
  config: o.config ?? cfg(),
  state: o.state,
  market: {
    symbol: 'BTCUSDT',
    currentPrice: o.currentPrice ?? '50000',
    candlesByInterval:
      o.minuteHigh === undefined
        ? {}
        : {
            '1m': [
              {
                openTimeMs: NOW_MS - 60_000,
                closeTimeMs: NOW_MS - 1,
                open: o.minuteHigh,
                high: o.minuteHigh,
                low: o.minuteHigh,
                close: o.minuteHigh,
                volume: '1',
                isClosed: true,
              },
            ],
          },
    symbolInfo: {
      symbol: 'BTCUSDT',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      status: 'TRADING',
      filters: o.filters ?? {
        minNotional: '10',
        tickSize: '0.01',
        stepSize: '0.0001',
        minQty: '0.0001',
        maxQty: '9000',
        minPrice: '0.01',
        maxPrice: '1000000',
      },
    },
  },
  account: {
    balances: { BTC: { asset: 'BTC', free: new Decimal('0.001'), locked: new Decimal(0) } },
    readable: true,
  },
  openOrders: o.openOrders ?? [],
  bundle: TTBundleSchema.parse({
    technicals: {
      config: { useOnlyWithinMin: 2, ifExpires: 'do-not-buy', intervals: [] },
      signals: [],
    },
    override: null,
  }),
  limits: { weightUsed1m: 0, weightLimit1m: 1200, headroomBps: 10000 },
});

const HELD = { avgEntryPrice: '50000', heldQuantity: '0.001' };

describe('trailingTrade.tick — exitBlocker', () => {
  it('records the rung a held position is waiting on when no exit fires', () => {
    const out = trailingTrade.tick(input({ state: state(HELD) }));
    // No order decision: the blocker is the ONLY trace this tick leaves.
    expect(out.decisions.some((d) => d.type === 'place-order')).toBe(false);
    expect(out.nextState.exitBlocker).toEqual({
      reason: 'awaiting-sell-arm',
      changeKey: 'awaiting-sell-arm|armPrice=52500',
      detail: { armPrice: '52500', currentPrice: '50000', hasDownsideExit: false },
    });
  });

  it('reports the switched-off sell side ahead of any rung', () => {
    const out = trailingTrade.tick(input({ config: cfg({ enabled: false }), state: state(HELD) }));
    expect(out.nextState.exitBlocker?.reason).toBe('sell-disabled');
  });

  it('reports an exit already resting on the book', () => {
    const out = trailingTrade.tick(input({ state: state(HELD), openOrders: [restingSell()] }));
    expect(out.nextState.exitBlocker?.reason).toBe('exit-order-open');
  });

  it('flags a held position that has no exit below the entry at all', () => {
    // No stop-loss, no break-even, no ATR trail, no time stop: the position can
    // only ever be closed by a profit exit or by the operator.
    const out = trailingTrade.tick(input({ state: state(HELD) }));
    expect(out.nextState.exitBlocker?.detail?.['hasDownsideExit']).toBe(false);
  });

  it('flags a held position whose only bar-count exit belongs to the other entry kind', () => {
    // The production shape: a discovery time stop configured on a position that
    // was NOT a discovery entry, so that rung never runs and the warning has to
    // reach the record the operator reads.
    const out = trailingTrade.tick(
      input({ config: cfg({ discoveryTimeStopBars: 24 }), state: state(HELD) }),
    );
    expect(out.nextState.exitBlocker?.detail?.['hasDownsideExit']).toBe(false);
  });

  it('does not flag the same config on an actual discovery entry', () => {
    const out = trailingTrade.tick(
      input({
        config: cfg({ discoveryTimeStopBars: 24 }),
        state: state({ ...HELD, discoveryEntry: true }),
      }),
    );
    expect(out.nextState.exitBlocker?.detail?.['hasDownsideExit']).toBe(true);
  });

  it('does not flag a position whose hard stop is configured', () => {
    const out = trailingTrade.tick(
      input({ config: cfg({ stopLossPercentage: '0.97' }), state: state(HELD) }),
    );
    expect(out.nextState.exitBlocker?.detail?.['hasDownsideExit']).toBe(true);
  });

  it('flags a held dust position whose configured stop cannot be sold', () => {
    const out = trailingTrade.tick(
      input({
        config: cfg({
          stopLossPercentage: '0.9',
          protectiveStop: { enabled: true, limitOffsetPercentage: '0.98' },
        }),
        currentPrice: '0.0118',
        filters: {
          minNotional: '0.0001',
          tickSize: '0.000001',
          stepSize: '0.001',
          minQty: '0.001',
          maxQty: '1000000',
          minPrice: '0.000001',
          maxPrice: '1000000',
        },
        state: state({ avgEntryPrice: '0.0118', heldQuantity: '0.00999' }),
      }),
    );

    expect(out.nextState.exitBlocker?.reason).toBe('stop-infeasible-dust');
    expect(out.nextState.exitBlocker?.detail).toMatchObject({
      heldQuantity: '0.00999',
      // The limit leg the arm would rest, floored onto the 1e-6 tick. Quoting the exact 0.0104076 product would name a price no order can carry, and would measure the operator's dust against a price the exchange never sees.
      stopPrice: '0.010407',
      minNotional: '0.0001',
      // The flag keeps its configured meaning: a stop IS configured; infeasibility is reported via the `stop-infeasible-dust` reason, not by falsifying this flag.
      hasDownsideExit: true,
    });
  });

  it('prices the dust rung off the raised band reference a recent 1m high sets', () => {
    // The persisted blocker must quote the stop the arm would rest. After a fast fall the 1m high inside avgPriceMins lifts the clamp floor, so the reported stop moves up with it.
    const dust = (minuteHigh?: string, sellEnabled = true) =>
      trailingTrade.tick(
        input({
          config: cfg({
            enabled: sellEnabled,
            stopLossPercentage: '0.5',
            protectiveStop: { enabled: true, onBandBlock: 'clamp', limitOffsetPercentage: '0.98' },
          }),
          currentPrice: '0.0118',
          ...(minuteHigh === undefined ? {} : { minuteHigh }),
          filters: {
            minNotional: '1',
            tickSize: '0.000001',
            stepSize: '0.001',
            minQty: '0.001',
            maxQty: '1000000',
            minPrice: '0.000001',
            maxPrice: '1000000',
            percentPriceBySide: {
              bidMultiplierUp: '1.2',
              bidMultiplierDown: '0.8',
              askMultiplierUp: '1.2',
              askMultiplierDown: '0.8',
              avgPriceMins: 5,
            },
          },
          state: state({ avgEntryPrice: '0.0118', heldQuantity: '0.00999' }),
        }),
      ).nextState.exitBlocker;
    const fromLast = dust()?.detail?.['stopPrice'];
    const fromHigh = dust('0.013')?.detail?.['stopPrice'];
    expect(typeof fromLast).toBe('string');
    expect(new Decimal(String(fromHigh)).gt(new Decimal(String(fromLast)))).toBe(true);
    // With the sell side off the ladder never runs, so the held-tick record assesses the stop itself, off the same raised reference.
    const off = dust('0.013', false);
    expect(off?.reason).toBe('sell-disabled');
    expect(off?.detail?.['hasDownsideExit']).toBe(true);
  });

  it('clears a stale blocker once the position is flat', () => {
    // "Why didn't it sell" is meaningless with nothing held; a frozen reason
    // would misreport the next entry from its very first tick.
    const out = trailingTrade.tick(
      input({
        state: state({ exitBlocker: { reason: 'awaiting-sell-arm', detail: { armPrice: '1' } } }),
      }),
    );
    expect(out.nextState.exitBlocker).toBeNull();
  });
});
