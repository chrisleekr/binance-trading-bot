import { describe, expect, it } from 'vitest';
import { Decimal } from '@app/money';
import type { Candle, Clock, Decision, TickExecutorContext } from '@app/strategy-core';
import { BacktestExecutor } from '../src/executor.js';
import { OhlcvFillModel } from '../src/ohlcv-fill.js';
import { SYMBOL, SYMBOL_INFO } from './_fixtures.js';

const bar = (ts: number, low: string, high: string): Candle => ({
  openTimeMs: ts,
  closeTimeMs: ts + 59_999,
  open: low,
  high,
  low,
  close: high,
  volume: '1',
  isClosed: true,
});

const ctxAt = (ms: number): TickExecutorContext => {
  const clock: Clock = { nowMs: () => ms };
  return { userId: 'u', profileId: 'p', clock, strategyName: 'test' };
};

const limitBuy = (price: string, qty: string, clientOrderId = 'g1'): Decision => ({
  type: 'place-order',
  intent: { symbol: SYMBOL, side: 'BUY', reason: 'grid-buy', clientOrderId },
  params: { type: 'LIMIT', price, quantity: qty },
});

const make = (volumeCapPct?: number, usdt = '10000') =>
  new BacktestExecutor(
    new OhlcvFillModel({
      makerBps: 10,
      takerBps: 10,
      slippageBps: 0,
      ...(volumeCapPct === undefined ? {} : { volumeCapPct }),
    }),
    { USDT: usdt },
    [SYMBOL_INFO],
    true,
  );

describe('BacktestExecutor order history', () => {
  it('keeps a filled order after it leaves the book, with its fill and fee', async () => {
    const ex = make();
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('95', '1'));
    ex.setMarketContext(SYMBOL, new Decimal('96'), bar(60_000, '94', '100'));
    expect(ex.openOrders()).toHaveLength(0);
    const [order] = ex.getOrderHistory();
    expect(order).toMatchObject({
      orderId: 1,
      symbol: SYMBOL,
      status: 'FILLED',
      placedTsMs: 0,
      closedTsMs: 60_000 + 59_999,
      intent: { reason: 'grid-buy', clientOrderId: 'g1' },
      params: { type: 'LIMIT', price: '95', quantity: '1' },
    });
    expect(order?.fills).toEqual([
      { price: '95', qty: '1', feeQuote: '0.095', tsMs: expect.any(Number) as number },
    ]);
  });

  it('keeps a cancelled order, closed at the cancelling tick', async () => {
    const ex = make();
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('95', '1'));
    await ex.apply(ctxAt(5_000), { type: 'cancel-order', orderId: 1, reason: 'grid-reset' });
    expect(ex.getOrderHistory()).toMatchObject([
      { orderId: 1, status: 'CANCELED', closedTsMs: 5_000, fills: [] },
    ]);
  });

  it('closes the replaced order as cancelled and lists its successor as a new one', async () => {
    const ex = make();
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('95', '1'));
    await ex.apply(ctxAt(7_000), {
      type: 'replace-order',
      cancelOrderId: 1,
      reason: 'trail',
      intent: { symbol: SYMBOL, side: 'BUY', reason: 'grid-buy', clientOrderId: 'g2' },
      params: { type: 'LIMIT', price: '96', quantity: '1' },
    });
    expect(ex.getOrderHistory().map((o) => [o.orderId, o.status])).toEqual([
      [1, 'CANCELED'],
      [2, 'NEW'],
    ]);
  });

  it('marks a volume-capped order partially filled until it completes, with one fill per candle', async () => {
    const ex = make(50);
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('100', '1'));
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(60_000, '99', '101'));
    expect(ex.getOrderHistory()[0]).toMatchObject({ status: 'PARTIALLY_FILLED', closedTsMs: null });
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(120_000, '99', '101'));
    const [order] = ex.getOrderHistory();
    expect(order?.status).toBe('FILLED');
    expect(order?.fills.map((f) => f.qty)).toEqual(['0.5', '0.5']);
  });

  it('lists an order the book refused as rejected', async () => {
    const ex = make(undefined, '1000');
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('100', '20'));
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(60_000, '99', '101'));
    expect(ex.getOrderHistory()).toMatchObject([{ status: 'REJECTED', fills: [] }]);
  });

  it('expires a partly filled order whose remainder the book refuses, keeping its fill', async () => {
    const ex = new BacktestExecutor(
      new OhlcvFillModel({ makerBps: 10, takerBps: 10, slippageBps: 0, volumeCapPct: 50 }),
      { USDT: '10000' },
      [{ ...SYMBOL_INFO, filters: { ...SYMBOL_INFO.filters, minNotional: '40' } }],
      true,
    );
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('100', '0.8'));
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(60_000, '99', '101'));
    expect(ex.getOrderHistory()[0]).toMatchObject({ status: 'PARTIALLY_FILLED' });
    // The 0.3 remainder is a 30 USDT notional, under the 40 minimum.
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(120_000, '99', '101'));
    const [order] = ex.getOrderHistory();
    expect(order).toMatchObject({ status: 'EXPIRED', closedTsMs: 120_000 + 59_999 });
    expect(order?.fills.map((f) => f.qty)).toEqual(['0.5']);
  });

  it('keeps nothing unless asked, so a run nobody reads the history of costs nothing', async () => {
    const ex = new BacktestExecutor(
      new OhlcvFillModel({ makerBps: 10, takerBps: 10, slippageBps: 0 }),
      { USDT: '10000' },
      [SYMBOL_INFO],
    );
    ex.setMarketContext(SYMBOL, new Decimal('100'), bar(0, '99', '101'));
    await ex.apply(ctxAt(0), limitBuy('95', '1'));
    ex.setMarketContext(SYMBOL, new Decimal('96'), bar(60_000, '94', '100'));
    expect(ex.getTrades()).toHaveLength(1);
    expect(ex.getOrderHistory()).toEqual([]);
  });
});
