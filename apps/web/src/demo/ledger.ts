import { asDecimalString, deriveExitIntent, type OrderResponse } from '@app/contracts';
import { Decimal } from '@app/money';
import type { OrderRecord } from '@app/strategy-backtest';
import type { z } from 'zod';

import { uuidFrom } from '@/demo/engine/plan';

const iso = (ms: number): string => new Date(ms).toISOString();
const D = (value: Decimal.Value): Decimal => new Decimal(value);

/**
 * @param o - The replay's record of one order.
 * @returns The base quantity its fills executed, summed in fill order.
 */
export const filledQty = (o: OrderRecord): Decimal =>
  o.fills.reduce((sum, f) => sum.plus(f.qty), D(0));

/**
 * @param o - The replay's record of one order.
 * @returns The quote its fills moved: each fill's price times quantity, summed in fill order.
 */
export const filledQuote = (o: OrderRecord): Decimal =>
  o.fills.reduce((sum, f) => sum.plus(D(f.price).times(f.qty)), D(0));

/**
 * An order as the API's order list and open-order list serve it, built from the replay's own record of the order so a filled or cancelled order stays listed after it leaves the book, as it does in the live `orders` table.
 *
 * @param profileId - The profile the order belongs to, so ids never collide across profiles.
 * @param o - The replay's record of one order.
 * @returns The wire row; `raw` carries the Binance-shaped fields the order panels read.
 */
export const orderRow = (profileId: string, o: OrderRecord) => {
  const lastMs = o.fills.at(-1)?.tsMs;
  return {
    id: uuidFrom(`order|${profileId}|${o.symbol}|${o.orderId}`),
    symbol: o.symbol,
    side: o.intent.side,
    intent: o.intent.reason,
    binanceOrderId: String(o.orderId),
    clientOrderId: o.intent.clientOrderId,
    status: o.status,
    raw: {
      type: o.params.type,
      price: o.params.price ?? '0',
      origQty: o.params.quantity,
      executedQty: asDecimalString(filledQty(o)),
      cummulativeQuoteQty: asDecimalString(filledQuote(o)),
      ...(o.params.stopPrice === undefined ? {} : { stopPrice: o.params.stopPrice }),
    },
    createdAt: iso(o.placedTsMs),
    updatedAt: iso(o.closedTsMs ?? lastMs ?? o.placedTsMs),
    closedAt: o.closedTsMs === null ? null : iso(o.closedTsMs),
  } satisfies z.input<typeof OrderResponse>;
};

/** Whether the order still rests on the book, which is what the live open-order list holds. */
export const isLive = (o: OrderRecord): boolean =>
  o.status === 'NEW' || o.status === 'PARTIALLY_FILLED';

/** One completed buy/sell cycle of a symbol: every order from the first buy to the sell that emptied the position. */
export interface Cycle {
  readonly symbol: string;
  readonly orders: readonly OrderRecord[];
  readonly openedAtMs: number;
  readonly closedAtMs: number;
  readonly entryIntent: string;
  readonly exitIntent: string;
  /** Gross spent on the buys and received from the sells, before fees. */
  readonly buy: Decimal;
  readonly sell: Decimal;
}

/** What the worker's fill adopter logs for one filled order, in the same words. */
export interface FillLog {
  readonly timeMs: number;
  readonly symbol: string;
  readonly msg: string;
  readonly ctx: Record<string, unknown>;
}

/**
 * The time an order last executed, which is when the worker adopts it.
 *
 * @param o - An order with at least one fill.
 * @returns The last fill's time.
 */
const lastFillMs = (o: OrderRecord): number => o.fills.at(-1)?.tsMs ?? o.placedTsMs;

/**
 * Walks every order that executed in the order the worker adopts them and applies the live definitions: a cycle runs from the first buy to the sell that empties the position (`fill-adopter`), and each adopted order writes the fill log line it writes there. A position still open at the end is no cycle yet, and a partial fill of a volume-capped sell is part of its order, never a trade of its own.
 *
 * @param orders - The replay's order records, in any order.
 * @param stepSize - A symbol's quantity step, because a remainder below it is dust the worker treats as flat.
 * @returns The finished cycles and the fill log lines, both oldest first.
 */
export function walkFills(
  orders: readonly OrderRecord[],
  stepSize: (symbol: string) => string,
): { cycles: Cycle[]; logs: FillLog[] } {
  const executed = orders
    .filter((o) => o.fills.length > 0)
    .sort((a, b) => lastFillMs(a) - lastFillMs(b) || a.orderId - b.orderId);
  const held = new Map<string, { qty: Decimal; cost: Decimal; open: OrderRecord[] }>();
  const cycles: Cycle[] = [];
  const logs: FillLog[] = [];
  for (const o of executed) {
    const position = held.get(o.symbol) ?? { qty: D(0), cost: D(0), open: [] };
    held.set(o.symbol, position);
    const qty = filledQty(o);
    const quote = filledQuote(o);
    const ctx = { source: 'fill', side: o.intent.side, orderId: o.orderId };
    const timeMs = lastFillMs(o);
    if (o.intent.side === 'BUY') {
      position.qty = position.qty.plus(qty);
      position.cost = position.cost.plus(quote);
      position.open.push(o);
      logs.push({
        timeMs,
        symbol: o.symbol,
        msg: `Bought ${o.symbol}`,
        ctx: {
          ...ctx,
          avgEntryPrice: asDecimalString(position.cost.div(position.qty).toDecimalPlaces(8)),
          heldQuantity: asDecimalString(position.qty),
        },
      });
      continue;
    }
    if (position.open.length === 0) continue;
    const avg = position.cost.div(position.qty);
    position.qty = position.qty.minus(qty);
    position.cost = avg.times(position.qty);
    position.open.push(o);
    if (position.qty.gt(0) && position.qty.gte(stepSize(o.symbol))) {
      logs.push({
        timeMs,
        symbol: o.symbol,
        msg: `Sold part of ${o.symbol}`,
        ctx: { ...ctx, outcome: 'partial', remainingQuantity: asDecimalString(position.qty) },
      });
      continue;
    }
    logs.push({
      timeMs,
      symbol: o.symbol,
      msg: `Closed ${o.symbol} position (sold out)`,
      ctx: { ...ctx, outcome: 'position-emptied' },
    });
    const cycleOrders = position.open;
    const fills = cycleOrders.flatMap((c) => c.fills);
    const sum = (side: 'BUY' | 'SELL'): Decimal =>
      cycleOrders
        .filter((c) => c.intent.side === side)
        .flatMap((c) => c.fills)
        .reduce((total, f) => total.plus(D(f.price).times(f.qty)), D(0));
    cycles.push({
      symbol: o.symbol,
      orders: cycleOrders,
      openedAtMs: Math.min(...fills.map((f) => f.tsMs)),
      closedAtMs: Math.max(...fills.map((f) => f.tsMs)),
      entryIntent: cycleOrders.find((c) => c.intent.side === 'BUY')?.intent.reason ?? 'unknown',
      exitIntent: deriveExitIntent(
        cycleOrders.map((c) => ({
          side: c.intent.side,
          intent: c.intent.reason,
          closedAt: iso(lastFillMs(c)),
        })),
      ),
      buy: sum('BUY'),
      sell: sum('SELL'),
    });
    held.set(o.symbol, { qty: D(0), cost: D(0), open: [] });
  }
  return { cycles, logs };
}

/**
 * The order's own closing time as the archive carries it: when it last executed.
 *
 * @param o - An order that executed.
 * @returns The ISO instant.
 */
export const orderClosedAt = (o: OrderRecord): string => iso(lastFillMs(o));
