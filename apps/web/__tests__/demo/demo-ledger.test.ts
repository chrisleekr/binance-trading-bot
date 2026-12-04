import {
  ClosedTradesResponse,
  DiscoveryDashboardResponse,
  DiscoveryScoreboardResponse,
  OrderList,
  ProfileArchiveListResponse,
  SymbolLogList,
  SymbolStateResponse,
  TradeArchiveDetailResponse,
} from '@app/contracts';
import type { OrderRecord } from '@app/strategy-backtest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { walkFills } from '@/demo/ledger';

import { binanceStub } from './_binance-stub';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const prof = (id: string, account = ACCOUNT) => `/api/accounts/${account}/profiles/${id}`;

afterEach(() => vi.restoreAllMocks());

/** An order record the way the replay leaves it, filled by the given `[tsMs, qty]` slices at one price. */
const order = (
  orderId: number,
  side: 'BUY' | 'SELL',
  reason: string,
  slices: [number, string][],
  price = '100',
): OrderRecord => ({
  orderId,
  symbol: 'DOGEUSDT',
  intent: { symbol: 'DOGEUSDT', side, reason, clientOrderId: `c${orderId}` },
  params: { type: 'MARKET', quantity: slices.reduce((s, [, q]) => s + Number(q), 0).toString() },
  placedTsMs: (slices[0]?.[0] ?? 0) - 60_000,
  status: 'FILLED',
  fills: slices.map(([tsMs, qty]) => ({ price, qty, feeQuote: '0.1', tsMs })),
  closedTsMs: slices.at(-1)?.[0] ?? null,
});

describe('walkFills', () => {
  const step = () => '1';

  it('makes one cycle of a sell the volume cap split across many candles', () => {
    const buy = order(1, 'BUY', 'entry', [[1_000, '9']]);
    // Nine one-minute slices of one sell order, the shape that used to read as nine trades.
    const sell = order(
      2,
      'SELL',
      'exit',
      Array.from({ length: 9 }, (_, i) => [10_000 + i * 60_000, '1'] as [number, string]),
    );
    const { cycles } = walkFills([sell, buy], step);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]).toMatchObject({ openedAtMs: 1_000, closedAtMs: 10_000 + 8 * 60_000 });
    expect(cycles[0]?.orders.map((o) => o.orderId)).toEqual([1, 2]);
    expect(cycles[0]?.exitIntent).toBe('exit');
  });

  it('closes a cycle only when the sell empties the position, and starts the next from the next buy', () => {
    const { cycles, logs } = walkFills(
      [
        order(1, 'BUY', 'entry', [[1_000, '4']]),
        order(2, 'SELL', 'trim', [[2_000, '1']]),
        order(3, 'SELL', 'exit', [[3_000, '3']]),
        order(4, 'BUY', 'entry', [[4_000, '2']]),
      ],
      step,
    );
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.orders.map((o) => o.orderId)).toEqual([1, 2, 3]);
    // The closing sell names the exit, not the earlier trim.
    expect(cycles[0]?.exitIntent).toBe('exit');
    // The worker's own fill lines: a buy, a partial sell with what remains, the sell that emptied it, the next buy.
    expect(logs.map((l) => l.msg)).toEqual([
      'Bought DOGEUSDT',
      'Sold part of DOGEUSDT',
      'Closed DOGEUSDT position (sold out)',
      'Bought DOGEUSDT',
    ]);
    expect(logs[1]?.ctx).toMatchObject({ outcome: 'partial', remainingQuantity: '3' });
    expect(logs[0]?.ctx).toMatchObject({
      source: 'fill',
      side: 'BUY',
      orderId: 1,
      avgEntryPrice: '100',
      heldQuantity: '4',
    });
  });

  it('treats a remainder below the quantity step as sold out, as the worker does', () => {
    const { cycles } = walkFills(
      [order(1, 'BUY', 'entry', [[1_000, '5']]), order(2, 'SELL', 'exit', [[2_000, '4.5']])],
      step,
    );
    expect(cycles).toHaveLength(1);
  });

  it('leaves a position that is still held as no cycle', () => {
    expect(walkFills([order(1, 'BUY', 'entry', [[1_000, '5']])], step).cycles).toEqual([]);
  });
});

describe('the demo ledger on a replayed world', () => {
  /** A clean engine, server and store with Binance served from the frozen candles, because the engine keeps module state. */
  const started = async () => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = await import('@/demo/engine/engine');
    const { demoApp } = await import('@/demo/server');
    const ready = new Promise<void>((resolve) => {
      const off = engine.subscribe((snap) => {
        if (snap.status === 'ready') {
          off();
          resolve();
        }
      });
    });
    engine.startEngine(binanceStub().fetch);
    await ready;
    await engine.whenIdle();
    const json = async (path: string) =>
      (await demoApp.fetch(new Request(`http://localhost${path}`))).json() as Promise<unknown>;
    return { engine, json };
  };

  it('lists every order the replay placed, filled and cancelled included, newest first', async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    let checked = 0;
    for (const profile of snap.world.profiles) {
      const records = snap.runs.get(profile.id)?.final.orders ?? [];
      for (const symbol of profile.symbols) {
        const { items } = OrderList.parse(
          await json(`${prof(profile.id, profile.accountId)}/symbols/${symbol}/orders`),
        );
        const mine = records.filter((o) => o.symbol === symbol);
        expect(items, `${profile.name} ${symbol}`).toHaveLength(mine.length);
        expect(items.map((o) => o.createdAt)).toEqual(
          [...items.map((o) => o.createdAt)].sort().reverse(),
        );
        for (const row of items) {
          const raw = row.raw as { executedQty: string; origQty: string };
          if (row.status === 'FILLED') expect(Number(raw.executedQty)).toBe(Number(raw.origQty));
          checked += 1;
        }
      }
    }
    // A replay with no orders at all would pass every check above.
    expect(checked).toBeGreaterThan(0);
    const statuses = new Set(
      [...snap.runs.values()].flatMap((r) => r.final.orders.map((o) => o.status)),
    );
    expect(statuses.has('FILLED')).toBe(true);
  }, 120_000);

  it('folds chart candles from a loaded series when the nearest coarser one did not load', async () => {
    const { engine } = await started();
    const { candles } = await import('@/demo/store');
    const series = engine.getSnapshot().series as Map<string, unknown>;
    series.delete('BTCUSDT|1h');
    series.delete('BTCUSDT|1d');
    const bars = candles('BTCUSDT', '1h', '', '');
    // One bar, or bars at minute spacing, would mean the fold did not bucket by the hour.
    expect(bars.length).toBeGreaterThan(1);
    const times = bars.map((bar) => Date.parse(bar.time));
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBe(3_600_000);
  }, 120_000);

  it('shows a held position its buy in the order history', async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    const tt = snap.world.profiles[0]!;
    const held = [...(snap.runs.get(tt.id)?.final.states.keys() ?? [])].find((symbol) =>
      snap.runs.get(tt.id)?.result.trades.some((t) => t.symbol === symbol && t.side === 'BUY'),
    );
    expect(held).toBeDefined();
    const { items } = OrderList.parse(await json(`${prof(tt.id)}/symbols/${held}/orders`));
    expect(items.some((o) => o.side === 'BUY' && o.status === 'FILLED')).toBe(true);
  }, 120_000);

  it('archives each closed cycle once, with the commission paid per asset and every order of the cycle', async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    let cycles = 0;
    for (const profile of snap.world.profiles) {
      const archive = ProfileArchiveListResponse.parse(
        await json(`${prof(profile.id, profile.accountId)}/trade-archive`),
      );
      const entries = new Set<string>();
      for (const item of archive.items) {
        cycles += 1;
        // The commission column reads this record, and it carries the same total as the quote roll-up.
        expect(item.fees, item.symbol).toEqual({ USDT: item.feesQuote });
        // A sell split across candles must not reappear as another trade with the same entry.
        const key = `${item.symbol}|${item.entryAt}`;
        expect(entries.has(key), key).toBe(false);
        entries.add(key);
        const detail = TradeArchiveDetailResponse.parse(
          await json(`${prof(profile.id, profile.accountId)}/trade-archive/${item.id}`),
        );
        const sides = detail.orders.map((o) => o.side);
        expect(sides).toContain('BUY');
        expect(sides.at(-1)).toBe('SELL');
      }
    }
    expect(cycles).toBeGreaterThan(0);
  }, 120_000);

  it("serves the strategy state the replay ended in, so a state panel reads the strategy's real state", async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    const tt = snap.world.profiles[0]!;
    const final = snap.runs.get(tt.id)!.final.states;
    expect(final.size).toBeGreaterThan(0);
    let held = 0;
    for (const [symbol, state] of final) {
      const res = SymbolStateResponse.parse(await json(`${prof(tt.id)}/symbols/${symbol}/state`));
      // The state is stored as JSON in the real worker, so a round trip is what the symbol page receives.
      expect(res.strategy.state).toEqual(JSON.parse(JSON.stringify(state)));
      expect(res.strategy.config).toEqual(tt.config);
      const open = (state as { heldQuantity?: string }).heldQuantity;
      if (res.avgEntryPrice) {
        held += 1;
        expect(Number(res.avgEntryPrice.quantity)).toBe(Number(open));
      }
    }
    expect(held).toBeGreaterThan(0);
  }, 120_000);

  it("writes fill log lines in the worker's words, with its context", async () => {
    const { engine, json } = await started();
    const snap = engine.getSnapshot();
    const tt = snap.world.profiles[0]!;
    const lines = SymbolLogList.parse(await json(`${prof(tt.id)}/symbols/${tt.symbols[0]}/logs`));
    const all = (
      await Promise.all(
        tt.symbols.map(async (symbol) =>
          SymbolLogList.parse(await json(`${prof(tt.id)}/symbols/${symbol}/logs`)),
        ),
      )
    ).flat();
    expect(lines.length + all.length).toBeGreaterThan(0);
    for (const line of all) {
      expect(line.msg).toMatch(
        /^(Bought [A-Z]+|Sold part of [A-Z]+|Closed [A-Z]+ position \(sold out\))$/,
      );
      expect(line.ctx).toMatchObject({ source: 'fill' });
    }
  }, 120_000);

  describe('week window', () => {
    // Fake Date must not leak into later tests, even when an assertion throws first.
    afterEach(() => {
      vi.useRealTimers();
    });

    it('counts the replayed trades in the week window when the wall clock is long past the data tip', async () => {
      // Only Date is faked: the engine still needs real timers.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 30 * 86_400_000);
      const { engine, json } = await started();
      const snap = engine.getSnapshot();
      const tt = snap.world.profiles[0]!;
      // The week count equals the all-time count only while the replay sits inside the tip's ISO week (Monday 00:00 UTC start); a regenerated fixture that crosses a Monday needs a different assertion.
      const tipDay = new Date(snap.tipMs - 1);
      const weekStartMs =
        Date.UTC(tipDay.getUTCFullYear(), tipDay.getUTCMonth(), tipDay.getUTCDate()) -
        ((tipDay.getUTCDay() + 6) % 7) * 86_400_000;
      expect(
        snap.runs.get(tt.id)!.fromMs,
        'the fixture window crosses a Monday 00:00 UTC; regenerate the fixture or rework this test',
      ).toBeGreaterThanOrEqual(weekStartMs);
      const all = ClosedTradesResponse.parse(await json(`${prof(tt.id)}/closed-trades?period=a`));
      const week = ClosedTradesResponse.parse(await json(`${prof(tt.id)}/closed-trades?period=w`));
      expect(all.tradeCount).toBeGreaterThan(0);
      expect(week.tradeCount).toBe(all.tradeCount);
      expect(week.to).toBe(new Date(snap.tipMs).toISOString());
    }, 120_000);
  });

  it('serves the discovery scoreboards as the API does for a profile with no discovery trades', async () => {
    const { engine, json } = await started();
    const tt = engine.getSnapshot().world.profiles[0]!;
    const dashboard = DiscoveryDashboardResponse.parse(await json(`${prof(tt.id)}/discovery`));
    // `exact` is what lets the page show Net results instead of "a commission is unaccounted for".
    expect(dashboard.scoreboard).toMatchObject({
      feeBasis: 'exact',
      feeBasis7d: 'exact',
      totalFees: '0',
      netProfit: '0',
      tradeCount: 0,
    });
    const board = DiscoveryScoreboardResponse.parse(
      await json(`${prof(tt.id)}/discovery-scoreboard?period=a`),
    );
    expect(board).toMatchObject({ feeBasis: 'exact', netProfit: '0', totalFees: '0' });
    // The operator's own trades are a manual slice, not discovery's.
    expect(board.bySource.every((s) => s.source === 'manual')).toBe(true);
    expect(board.bySource.length).toBeGreaterThan(0);
  }, 120_000);
});
