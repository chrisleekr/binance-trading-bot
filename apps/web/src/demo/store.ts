import {
  AccountHealthResponse,
  AccountList,
  AccountResponse,
  AccountSettingsResponse,
  BacktestListResponse,
  BacktestRunDetailSchema,
  ClosedTradesResponse,
  DashboardAggregateResponse,
  DiscoveryDashboardResponse,
  DiscoveryConfigSchema,
  DiscoveryScoreboardResponse,
  CandleList,
  EntryBlockerResponse,
  EquitySnapshotsResponse,
  ExchangeInfoResponse,
  OrderBook,
  OrderList,
  RecentTradeList,
  SymbolLogList,
  SymbolStateResponse,
  Ticker24hr,
  GateStatusResponse,
  ProfileArchiveListResponse,
  TechnicalsHealthResponseSchema,
  MarketTrendResponseSchema,
  OnboardingStatus,
  ProfileDashboardResponse,
  ProfileResponse,
  ProfileSymbolList,
  ProfileSymbolResponse,
  StatusResponse,
  asDecimalString,
  candleIntervalMs,
  decimalSub,
  deriveEntryAt,
  deriveExitAt,
  deriveExitIntent,
  rollupByExitIntent,
  rollupBySource,
  type ArchiveRollupItem,
} from '@app/contracts';
import { classifyTrend, computeBreadth } from '@app/indicators/market-trend';
import { Decimal } from '@app/money';
import type { AnyStrategy, Candle, SymbolInfo } from '@app/strategy-core';
import type { z } from 'zod';

import {
  getBacktestProgress,
  getSnapshot,
  initialBalanceOf,
  type EngineSnapshot,
} from '@/demo/engine/engine';
import { MARKET_SYMBOLS } from '@/demo/engine/needs';
import {
  candleIntervalOf,
  DAY_MS,
  EXTENDED_WINDOW_DAYS,
  QUOTE_ASSET,
  replayParams,
  uuidFrom,
} from '@/demo/engine/plan';
import type { ReplayOutput } from '@/demo/engine/replay';
import { ACCOUNT_ID, TT_PROFILE_ID, type DemoAccount, type DemoProfile } from '@/demo/engine/seed';
import { strategyOf } from '@/demo/engine/strategy';
import { requireAccount } from '@/demo/engine/world';
import {
  filledQty,
  filledQuote,
  isLive,
  orderClosedAt,
  orderRow,
  walkFills,
  type Cycle,
} from '@/demo/ledger';

export { ACCOUNT_ID, TT_PROFILE_ID };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = DAY_MS;

/** Wall-clock stamp `ms` before now, so a timestamp that is not data stays relative to the page. */
export const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const iso = (ms: number): string => new Date(ms).toISOString();

const D = (value: Decimal.Value): Decimal => new Decimal(value);
// Rounds only when a dp is given, so money leaves unrounded like the real API; asDecimalString is the wire encoder, which never switches to exponent form.
const wire = (value: Decimal, dp?: number): string =>
  asDecimalString(dp === undefined ? value : value.toDecimalPlaces(dp));
const sum = (values: readonly Decimal[]): Decimal => values.reduce((a, b) => a.plus(b), D(0));
const QUOTE = QUOTE_ASSET;
const baseOf = (symbol: string): string => symbol.slice(0, -QUOTE.length);

interface Position {
  readonly symbol: string;
  readonly avg: Decimal;
  readonly qty: Decimal;
}

/** One closed buy/sell cycle, as the trade archive records it. */
interface ClosedTrade extends Cycle {
  readonly id: string;
  /** Net of fees, as the replay reports it. */
  readonly net: Decimal;
  readonly fees: Decimal;
}

/** Everything below is derived from one engine snapshot, computed once per snapshot and profile. A number on screen comes from the replay or the loaded candles, never from a literal. */
interface View {
  readonly snap: EngineSnapshot;
  readonly profile: DemoProfile;
  readonly account: DemoAccount;
  readonly strategy: AnyStrategy | undefined;
  /** The profile's latest replay, or null before its first one lands or while it holds no symbols. */
  readonly replay: ReplayOutput | null;
  readonly positions: readonly Position[];
  /** The orders still resting on the book, which is what the open-order lists hold. */
  readonly orders: readonly ReturnType<typeof orderRow>[];
  /** Every order the replay placed that rested, newest first, as the order history lists them. */
  readonly history: readonly ReturnType<typeof orderRow>[];
  readonly trades: readonly ClosedTrade[];
  /** The worker's fill log lines for the replay's executed orders, oldest first. */
  readonly fillLogs: ReturnType<typeof walkFills>['logs'];
}

const closeSeries = (snap: EngineSnapshot, symbol: string, interval = '1m'): readonly Candle[] =>
  snap.series.get(`${symbol}|${interval}`) ?? [];

const buildView = (snap: EngineSnapshot, profile: DemoProfile): View => {
  const account = snap.world.accounts.find((a) => a.id === profile.accountId) as DemoAccount;
  const strategy = strategyOf(profile.strategy);
  const replay = snap.runs.get(profile.id) ?? null;
  const positions: Position[] = [];
  // In the profile's symbol order, so the dashboard and the aggregate list positions the same way.
  const bySymbol = [...(replay?.final.states ?? [])].sort(
    ([a], [b]) => profile.symbols.indexOf(a) - profile.symbols.indexOf(b),
  );
  for (const [symbol, state] of bySymbol) {
    const held = strategy?.position?.readPosition(state);
    if (held?.avgEntryPrice && held.heldQuantity && D(held.heldQuantity).gt(0)) {
      positions.push({ symbol, avg: D(held.avgEntryPrice), qty: D(held.heldQuantity) });
    }
  }
  const records = replay?.final.orders ?? [];
  const stepOf = (symbol: string): string =>
    snap.infos.find((i) => i.symbol === symbol)?.filters.stepSize ?? '0';
  const { cycles, logs } = walkFills(records, stepOf);
  const roundTrips = replay?.result.roundTrips ?? [];
  // A cycle's result is the replay's own round trips that closed inside it, so a sell split across candles by the volume cap is one trade with the sum of its slices. Ids come from the cycle's own times, not its position in the list, so a longer window that re-finds the same trade keeps its id.
  const trades = cycles.map((c): ClosedTrade => {
    const inside = roundTrips.filter(
      (r) => r.symbol === c.symbol && r.closeTsMs >= c.openedAtMs && r.closeTsMs <= c.closedAtMs,
    );
    return {
      ...c,
      id: uuidFrom(`trade|${profile.id}|${c.symbol}|${c.openedAtMs}|${c.closedAtMs}`),
      net: sum(inside.map((r) => D(r.pnlQuote))),
      fees: sum(inside.map((r) => D(r.feeQuote))),
    };
  });
  return {
    snap,
    profile,
    account,
    strategy,
    replay,
    positions,
    orders: records.filter(isLive).map((o) => orderRow(profile.id, o)),
    history: records
      .map((o) => orderRow(profile.id, o))
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          Number(b.binanceOrderId) - Number(a.binanceOrderId),
      ),
    trades,
    fillLogs: logs,
  };
};

const views = new WeakMap<EngineSnapshot, Map<string, View>>();
const view = (profileId: string): View => {
  const snap = getSnapshot();
  let byProfile = views.get(snap);
  if (!byProfile) {
    byProfile = new Map();
    views.set(snap, byProfile);
  }
  let cached = byProfile.get(profileId);
  if (!cached) {
    // The profile comes from the snapshot's own world, so every number on one page agrees with the list beside it.
    const profile = snap.world.profiles.find((p) => p.id === profileId);
    if (!profile) throw new Error(`no profile ${profileId}`);
    cached = buildView(snap, profile);
    byProfile.set(profileId, cached);
  }
  return cached;
};

const priceOf = (symbol: string): Decimal => {
  const last = closeSeries(getSnapshot(), symbol).at(-1);
  return last ? D(last.close) : D(0);
};
/**
 * Prices a symbol off the newest loaded one-minute candle, so every page quotes the same last price.
 *
 * @param symbol - Pair such as BTCUSDT.
 * @returns The last close as a wire decimal, or null when no candle for the symbol has loaded.
 */
export const currentPrice = (symbol: string): string | null => {
  const last = closeSeries(getSnapshot(), symbol).at(-1);
  return last ? wire(D(last.close), 8) : null;
};

/**
 * Reads only the orders still resting on the book, because the open-order lists and counts must not show filled or cancelled ones.
 *
 * @param profileId - The profile whose replay holds the orders.
 * @param symbol - One pair; orders on other symbols are dropped.
 * @returns The live (resting) orders on that symbol only, not the order history.
 */
export const ordersOf = (profileId: string, symbol: string) =>
  view(profileId).orders.filter((o) => o.symbol === symbol);

const deployed = (profileId: string): Decimal =>
  sum(view(profileId).positions.map((p) => p.avg.times(p.qty)));
// Every demo profile quotes QUOTE, so the account-wide sum needs no quote filter.
const deployedForAccount = (accountId: string): Decimal =>
  sum(profilesOf(accountId).map((p) => deployed(p.id)));
// Calendar windows are cut in UTC because the demo account's timezone is fixed to UTC.
type Period = 'a' | 'd' | 'w' | 'm';
const windowStart = (period: Period, now: number): number => {
  const day = Math.floor(now / DAY) * DAY;
  if (period === 'a') return 0;
  if (period === 'd') return day;
  if (period === 'w') return day - ((new Date(now).getUTCDay() + 6) % 7) * DAY;
  const at = new Date(now);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1);
};
// Windows end at the data's own tip: on the frozen candles every replayed trade predates the wall clock, so "today" would otherwise read empty beside a full archive.
const dataNowMs = (): number => getSnapshot().tipMs || Date.now();
const tradesIn = (profileId: string, period: Period) => {
  const from = windowStart(period, dataNowMs());
  return view(profileId).trades.filter((t) => t.closedAtMs >= from);
};
const realised = (profileId: string, period: Period) => {
  const rows = tradesIn(profileId, period);
  // Before fees and rounded per trade like the archive row, so the total is the sum of the recorded profits.
  const profit = sum(rows.map((t) => t.net.plus(t.fees).toDecimalPlaces(8)));
  const spent = sum(rows.map((t) => t.buy));
  return {
    profit,
    // Percent of the quote spent on the buys, the only base the archive rows can support.
    percent: spent.isZero() ? D(0) : profit.div(spent).times(100),
    count: rows.length,
  };
};

export const onboardingStatus = {
  masterExists: true,
  demoMode: true,
} satisfies z.input<typeof OnboardingStatus>;

/** The profiles of one account, in the order the list shows them. */
const profilesOf = (accountId: string): readonly DemoProfile[] =>
  getSnapshot().world.profiles.filter((p) => p.accountId === accountId);

/**
 * Gives every demo account the same configured-key look, because the demo holds no real keys.
 *
 * @param account - One account of the seeded world.
 * @returns The account as the account endpoints serve it.
 */
export const accountRow = (account: DemoAccount) =>
  ({
    id: account.id,
    name: account.name,
    binanceMode: account.binanceMode,
    apiKeyConfigured: true,
    createdAt: ago(30 * DAY),
  }) satisfies z.input<typeof AccountResponse>;

/**
 * Lists the world's own accounts, so a page and the list beside it never disagree.
 *
 * @returns Every account of the current snapshot's world.
 */
export const accounts = () =>
  getSnapshot().world.accounts.map(accountRow) satisfies z.input<typeof AccountList>;

/**
 * Serves one account's row by id, failing like the API for an id the demo does not own.
 *
 * @param accountId - An account id from the route.
 * @returns The account's row.
 * @throws {Refusal} NOT_FOUND for an id that is not one of the demo's accounts.
 */
export const accountById = (accountId: string) => accountRow(requireAccount(accountId));

export const status = {
  api: { sha: 'demo', bootedAt: ago(2 * DAY) },
  worker: { sha: 'demo', bootedAt: ago(2 * DAY) },
  study: { sha: 'demo', bootedAt: ago(2 * DAY) },
  db: { latestMigrationAppliedAt: ago(2 * DAY) },
  fleet: { total: 1, ready: 1 },
} satisfies z.input<typeof StatusResponse>;

export const accountSettings = { timezone: 'UTC' } satisfies z.input<
  typeof AccountSettingsResponse
>;

/**
 * Sums today's realised profit across the account's profiles, so the health card matches the profile pages.
 *
 * @param accountId - An account id from the route.
 * @returns The health payload with an empty halt list and the account's realised quote for the data's own day.
 */
export const accountHealth = (accountId: string) => {
  const mode = requireAccount(accountId).binanceMode;
  return {
    asOf: ago(0),
    worker: { status: 'live', sha: 'demo', bootedAt: ago(2 * DAY) },
    halts: [],
    todayRealized: [
      {
        quoteAsset: QUOTE,
        binanceMode: mode,
        realizedQuote: wire(sum(profilesOf(accountId).map((p) => realised(p.id, 'd').profit))),
      },
    ],
    approachingLimit: [],
  } satisfies z.input<typeof AccountHealthResponse>;
};

/**
 * Classifies the trend from the loaded daily candles with the worker's own function and adds breadth from the exchange's all-symbols tickers, so the card matches the cron.
 *
 * @returns The trend with symbol rows and breadth, or a null trend while the daily candles or tickers have not loaded.
 */
export const marketTrend = () => {
  const snap = getSnapshot();
  const symbols = MARKET_SYMBOLS.flatMap((symbol) => {
    const row = classifyTrend(symbol, closeSeries(snap, symbol, '1d'));
    return row ? [row] : [];
  });
  const breadth = computeBreadth(snap.breadth);
  // The API's own warming state: no trend until the daily candles have loaded.
  if (symbols.length === 0 || !breadth) {
    return { trend: null } satisfies z.input<typeof MarketTrendResponseSchema>;
  }
  return {
    trend: { computedAtMs: snap.publishedAtMs, symbols, breadth },
  } satisfies z.input<typeof MarketTrendResponseSchema>;
};

/**
 * Reads the strategy version and mode from the profile's own view, so the row matches its replay.
 *
 * @param profile - One profile of the seeded world.
 * @returns The profile as the profile endpoints serve it.
 */
export const profileRow = (profile: DemoProfile) => {
  const run = view(profile.id);
  return {
    id: profile.id,
    accountId: profile.accountId,
    name: profile.name,
    strategyName: profile.strategy,
    strategyVersion: run.strategy?.version ?? '1',
    config: profile.config,
    enabled: true,
    binanceMode: run.account.binanceMode,
    quoteAsset: QUOTE,
    createdAt: ago(29 * DAY),
    updatedAt: ago(1 * DAY),
  } satisfies z.input<typeof ProfileResponse>;
};

/**
 * Serves one account's row by id, failing like the API for an id the demo does not own.
 *
 * @param accountId - An account id from the route.
 * @returns The account's profiles as the list endpoint serves them.
 */
export const profiles = (accountId: string) =>
  profilesOf(accountId).map(profileRow) satisfies z.input<typeof ProfileResponse>[];

/**
 * Lists a profile's whole symbol set, one row per symbol, for the symbol picker. Not `profileSymbol`, which builds a single row.
 *
 * @param profileId - The profile whose symbols are listed.
 * @returns One row per symbol in the profile's own order.
 */
export const profileSymbols = (profileId: string) =>
  view(profileId).profile.symbols.map((symbol) =>
    profileSymbol(profileId, symbol),
  ) satisfies z.input<typeof ProfileSymbolList>;

/**
 * Builds one symbol's membership row. Every demo symbol is manual and unpinned, because discovery is not simulated. Not `profileSymbols`, which lists them all.
 *
 * @param profileId - The profile the symbol belongs to.
 * @param symbol - The one pair the row is for.
 * @returns A single manual, unpinned membership row.
 */
export const profileSymbol = (profileId: string, symbol: string) => {
  return {
    symbol,
    overrideConfig: null,
    source: 'manual',
    pinned: false,
    pinnedAt: null,
  } satisfies z.input<typeof ProfileSymbolResponse>;
};

const positionRows = (profileId: string) =>
  view(profileId).positions.map((p) => ({
    symbol: p.symbol,
    avgEntryPrice: wire(p.avg, 8),
    currentPrice: currentPrice(p.symbol),
    quantity: wire(p.qty, 8),
  }));

/**
 * The account's wallet: every profile's final balances added together, so the totals reconcile with what each profile holds.
 */
const balances = (accountId: string) => {
  const totals = new Map<string, { free: Decimal; locked: Decimal }>();
  for (const p of profilesOf(accountId)) {
    for (const b of Object.values(view(p.id).replay?.final.balances.balances ?? {})) {
      const t = totals.get(b.asset) ?? { free: D(0), locked: D(0) };
      totals.set(b.asset, { free: t.free.plus(b.free), locked: t.locked.plus(b.locked) });
    }
  }
  return [...totals]
    .filter(([, t]) => !t.free.plus(t.locked).isZero())
    .map(([asset, t]) => ({
      asset,
      free: wire(t.free, 8),
      locked: wire(t.locked, 8),
      usdPrice: asset === QUOTE ? '1' : wire(priceOf(`${asset}${QUOTE}`), 8),
    }));
};

const lastTickAt = (): string => iso(getSnapshot().publishedAtMs);

/**
 * Assembles the dashboard from the profile's replay and loaded candles, so each figure traces to data rather than a literal.
 *
 * @param profileId - The profile whose dashboard is built.
 * @returns Balances, profit, deployed quote and one row per symbol with its position and resting orders.
 */
export const profileDashboard = (profileId: string) => {
  const v = view(profileId);
  const { profile: p } = v;
  return {
    profileId,
    enabled: true,
    binanceMode: v.account.binanceMode,
    quoteAsset: QUOTE,
    balances: balances(p.accountId),
    totalProfit: wire(realised(profileId, 'a').profit),
    deployedQuote: wire(deployedForAccount(p.accountId)),
    enabledNotifierCount: 0,
    killSwitch: false,
    symbols: p.symbols.map((symbol) => {
      const held = v.positions.find((pos) => pos.symbol === symbol);
      const openOrders = ordersOf(profileId, symbol);
      return {
        symbol,
        enabled: true,
        source: 'manual',
        avgEntryPrice: held ? wire(held.avg, 8) : null,
        currentPrice: currentPrice(symbol),
        quantity: held ? wire(held.qty, 8) : null,
        openOrderCount: openOrders.length,
        openOrders,
        entryBlocker: null,
        protectiveStopBlocker: null,
        positionSeedRefusal: null,
      };
    }),
    cachedAt: ago(0),
  } satisfies z.input<typeof ProfileDashboardResponse>;
};

/**
 * Gives the all-profiles overview one row per profile from the same views as the per-profile pages, so the numbers agree.
 *
 * @param accountId - An account id from the route.
 * @returns One summary row per profile of the account, with its positions.
 */
export const dashboardAggregate = (accountId: string) =>
  ({
    profiles: profilesOf(accountId).map((p) => {
      const v = view(p.id);
      return {
        profileId: p.id,
        name: p.name,
        enabled: true,
        binanceMode: v.account.binanceMode,
        quoteAsset: QUOTE,
        lastTickAt: lastTickAt(),
        lastTickLatencyMs: v.replay?.replayMs ?? null,
        apiKeyConfigured: true,
        lastTickError: null,
        killSwitch: false,
        openOrderCount: v.orders.length,
        openPositionCount: v.positions.length,
        positions: positionRows(p.id),
      };
    }),
  }) satisfies z.input<typeof DashboardAggregateResponse>;

/**
 * Totals the closed trades inside a calendar window that ends at the data's own tip, so frozen candles still fill the window.
 *
 * @param profileId - The profile whose closed trades are totaled.
 * @param period - Window kind: `a` all time, `d` day, `w` week from Monday, `m` month, all cut in UTC.
 * @param tz - Timezone echoed back to the caller; windows are always cut in UTC.
 * @returns Net profit, its percent of the quote spent and the trade count for the window.
 */
export const closedTrades = (profileId: string, period: Period, tz: string) => {
  const r = realised(profileId, period);
  const now = dataNowMs();
  return {
    period,
    tz,
    from: iso(windowStart(period, now)),
    to: iso(now),
    totalProfit: wire(r.profit),
    totalProfitPercent: wire(r.percent, 8),
    tradeCount: r.count,
  } satisfies z.input<typeof ClosedTradesResponse>;
};

/**
 * Newest candle at or before `tsMs`, so each equity point can be priced against the benchmark of its own moment.
 *
 * @param series - Ascending candles.
 * @param tsMs - The instant to look up.
 * @returns The candle's close, or the first close when the instant precedes the series.
 */
const closeAtOrBefore = (series: readonly Candle[], tsMs: number): string => {
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((series[mid]?.closeTimeMs ?? Infinity) <= tsMs) lo = mid;
    else hi = mid - 1;
  }
  return series[lo]?.close ?? '0';
};

/**
 * Builds the equity curve in one pass over the replay's curve and fills: cash from the fills, the position's value from equity minus cash, its cost by average-cost accounting, so the chart's parts add up to the total.
 *
 * @param profileId - The profile whose replay is charted.
 * @returns Equity points with cash, position value and cost, plus the BTC benchmark.
 */
export const equitySnapshots = (profileId: string) => {
  const v = view(profileId);
  const { replay } = v;
  const btc = closeSeries(v.snap, 'BTCUSDT');
  const start = D(replay?.result.params.initialQuoteBalance ?? 0);
  const fills = replay?.result.trades ?? [];
  const closed = v.trades;
  let cash = start;
  const held = new Map<string, { qty: Decimal; cost: Decimal }>();
  let f = 0;
  const points = (replay?.result.equityCurve ?? []).map((pt) => {
    for (; f < fills.length && (fills[f]?.tsMs ?? Infinity) <= pt.tsMs; f += 1) {
      const t = fills[f]!;
      const gross = D(t.price).times(t.qty);
      const lot = held.get(t.symbol) ?? { qty: D(0), cost: D(0) };
      if (t.side === 'BUY') {
        cash = cash.minus(gross).minus(t.feeQuote);
        held.set(t.symbol, {
          qty: lot.qty.plus(t.qty),
          cost: lot.cost.plus(gross).plus(t.feeQuote),
        });
      } else {
        cash = cash.plus(gross).minus(t.feeQuote);
        const sold = D(t.qty);
        const kept = lot.qty.isZero() ? D(0) : lot.cost.times(lot.qty.minus(sold)).div(lot.qty);
        held.set(t.symbol, { qty: lot.qty.minus(sold), cost: kept });
      }
    }
    const equity = D(pt.equity);
    return {
      capturedAt: iso(pt.tsMs),
      netPnlQuote: wire(equity.minus(start), 2),
      realizedNetQuote: wire(
        sum(closed.filter((t) => t.closedAtMs <= pt.tsMs).map((t) => t.net)),
        2,
      ),
      positionValueQuote: wire(equity.minus(cash), 2),
      positionCostQuote: wire(sum([...held.values()].map((l) => l.cost)), 2),
      benchmarkAsset: 'BTCUSDT',
      benchmarkPriceQuote: wire(D(closeAtOrBefore(btc, pt.tsMs)), 8),
      feeBasis: 'exact' as const,
    };
  });
  return {
    profileId,
    quoteAsset: QUOTE,
    benchmarkMode: 'btc',
    points,
  } satisfies z.input<typeof EquitySnapshotsResponse>;
};

/**
 * Reports the minute-candle load as the technicals job's one interval, so the status page has real counts.
 *
 * @returns A single `1m` interval row sized by the loaded series and the slowest replay.
 */
export const technicalsHealth = () => {
  const snap = getSnapshot();
  const loaded = [...snap.series.keys()].filter((key) => key.endsWith('|1m')).length;
  return {
    intervals: [
      {
        interval: '1m',
        fetchedAtMs: snap.publishedAtMs,
        requested: loaded,
        written: loaded,
        skippedErrored: 0,
        skippedInvalid: 0,
        latencyMs: Math.max(0, ...[...snap.runs.values()].map((r) => r.replayMs)),
      },
    ],
  } satisfies z.input<typeof TechnicalsHealthResponseSchema>;
};

export const gateStatus = {
  applicability: 'gate-off',
  ok: true,
  failure: null,
  detail: 'The enablement gate is switched off in the demo.',
} satisfies z.input<typeof GateStatusResponse>;

// Discovery only trades auto-added symbols and every demo symbol is manual, so the auto slice holds no trades. These are the figures the API returns for an auto slice with no archive rows: zero everywhere, and `exact` fees because nothing was read that could be distrusted.
const NO_DISCOVERY_TRADES = {
  realizedProfit: '0',
  realizedProfitPercent: '0',
  totalFees: '0',
  netProfit: '0',
  feeBasis: 'exact',
  tradeCount: 0,
  netTradeCount: 0,
  winRate: 0,
} as const;

/**
 * Answers the discovery dashboard with an empty one, because the demo never auto-adds symbols.
 *
 * @param profileId - The profile whose deployed quote the gauge shows.
 * @returns Default discovery config, zeroed scoreboard and no universe, holdings or activity.
 */
export const discovery = (profileId: string) =>
  ({
    config: DiscoveryConfigSchema.parse({}),
    configInvalid: false,
    quoteAsset: QUOTE,
    scoreboard: {
      ...NO_DISCOVERY_TRADES,
      realizedProfit7d: '0',
      netProfit7d: '0',
      feeBasis7d: 'exact',
      tradeCount7d: 0,
      netTradeCount7d: 0,
    },
    gauge: {
      deployedQuote: wire(deployedForAccount(view(profileId).profile.accountId)),
      maxAccountExposureQuote: null,
      autoSymbolCount: 0,
    },
    universe: null,
    holdings: [],
    autoSymbols: [],
    activity: [],
    entryModeSupported: false,
  }) satisfies z.input<typeof DiscoveryDashboardResponse>;

/**
 * Folds the window's closed trades into the per-source scoreboard, ending at the data's own tip like the other windows.
 *
 * @param profileId - The profile whose trades are folded.
 * @param period - Window kind: `a` all time, `d` day, `w` week from Monday, `m` month, all cut in UTC.
 * @param tz - Timezone echoed back to the caller; windows are always cut in UTC.
 * @returns Zeroed auto-discovery totals plus one manual slice for the trades in the window.
 */
export const discoveryScoreboard = (profileId: string, period: Period, tz: string) =>
  ({
    period,
    tz,
    from: iso(windowStart(period, dataNowMs())),
    to: iso(dataNowMs()),
    ...NO_DISCOVERY_TRADES,
    // One slice per source that traded in the window, the manual one here, as the API's grouped query returns them.
    bySource: rollupBySource(rollupRowsOf(tradesIn(profileId, period))).map((r) => ({
      source: r.source,
      realizedProfit: r.profitSum,
      totalFees: r.totalFees,
      netProfit: r.netProfit,
      feeBasis: r.feeBasis,
      tradeCount: r.tradeCount,
      netTradeCount: r.netTradeCount,
      wins: r.wins,
      losses: r.losses,
      grossProfit: r.grossProfit,
      grossLoss: r.grossLoss,
    })),
  }) satisfies z.input<typeof DiscoveryScoreboardResponse>;

const archiveOrders = (t: ClosedTrade) =>
  t.orders.map((o) => ({
    side: o.intent.side,
    intent: o.intent.reason,
    closedAt: orderClosedAt(o),
  }));

/** The cycle's quote split per `intent:side`, the generic breakdown the real archive writes. */
const breakdownOf = (t: ClosedTrade): Record<string, string> => {
  const totals = new Map<string, Decimal>();
  for (const o of t.orders) {
    const key = `${o.intent.reason}:${o.intent.side}`;
    totals.set(key, (totals.get(key) ?? D(0)).plus(filledQuote(o)));
  }
  return Object.fromEntries([...totals].map(([key, total]) => [key, wire(total, 8)]));
};

const archiveItem = (t: ClosedTrade) => {
  const orders = archiveOrders(t);
  const profit = t.net.plus(t.fees);
  return {
    id: t.id,
    symbol: t.symbol,
    baseAsset: baseOf(t.symbol),
    quoteAsset: QUOTE,
    totalBuyQuote: wire(t.buy, 8),
    totalSellQuote: wire(t.sell, 8),
    breakdown: breakdownOf(t),
    // The replay charges its commission in the quote asset, so that is the one asset paid, as the archive's per-asset commission sum records it.
    fees: { [QUOTE]: wire(t.fees, 8) },
    feesQuote: wire(t.fees, 8),
    feeBasis: 'exact' as const,
    netProfit: decimalSub(wire(profit, 8), wire(t.fees, 8)),
    profit: wire(profit, 8),
    exitIntent: deriveExitIntent(orders),
    entryAt: deriveEntryAt(orders),
    exitAt: deriveExitAt(orders),
    archivedAt: iso(t.closedAtMs),
  };
};

/** The archive rows the rollups fold. Every demo symbol is manual, because discovery is not simulated. */
const rollupRowsOf = (trades: readonly ClosedTrade[]): ArchiveRollupItem[] =>
  trades.map((t) => ({
    quoteAsset: QUOTE,
    source: 'manual',
    profit: wire(t.net.plus(t.fees), 8),
    feesQuote: wire(t.fees, 8),
    feeBasis: 'exact' as const,
    orders: archiveOrders(t),
  }));

/**
 * Lists every closed cycle newest first with its roll-ups, the shape the archive page reads.
 *
 * @param profileId - The profile whose archive is listed.
 * @returns All archived trades, intent and source roll-ups, and the replay's time range.
 */
export const tradeArchive = (profileId: string) => {
  const v = view(profileId);
  const items = [...v.trades].reverse().map(archiveItem);
  const rollupRows = rollupRowsOf(v.trades);
  return {
    items,
    nextCursor: null,
    byIntent: rollupByExitIntent(rollupRows),
    bySource: rollupBySource(rollupRows),
    from: iso(v.replay?.fromMs ?? Date.now()),
    to: ago(0),
  } satisfies z.input<typeof ProfileArchiveListResponse>;
};

/**
 * One archived trade's two orders, or null for an unknown id.
 *
 * @param profileId - The profile whose archive is read.
 * @param id - Archive row id from the archive list.
 * @returns The detail payload with the buy and sell order that closed the trade.
 */
export const tradeArchiveDetail = (profileId: string, id: string) => {
  const t = view(profileId).trades.find((row) => row.id === id);
  if (!t) return null;
  return {
    id,
    orders: t.orders.map((o) => ({
      orderId: orderRow(profileId, o).id,
      binanceOrderId: String(o.orderId),
      clientOrderId: o.intent.clientOrderId,
      intent: o.intent.reason,
      side: o.intent.side,
      status: o.status,
      executedQty: wire(filledQty(o), 8),
      cummulativeQuoteQty: wire(filledQuote(o), 8),
      closedAt: orderClosedAt(o),
    })),
  };
};

/**
 * The archive as newline-delimited JSON, the shape the API's export streams.
 *
 * @param profileId - The profile whose archive is exported.
 * @returns One JSON object per line, one line per archived trade.
 */
export const tradeArchiveNdjson = (profileId: string): string =>
  view(profileId)
    .trades.map((t) => JSON.stringify(archiveItem(t)))
    .join('\n') + '\n';

/**
 * Serves the symbol rules the engine loaded, so order forms validate against the same filters the replay used.
 *
 * @returns Every loaded symbol with its filters and the snapshot's publish time.
 */
export const exchangeInfo = () =>
  ({
    symbols: getSnapshot().infos.map((info) => ({
      symbol: info.symbol,
      baseAsset: info.baseAsset,
      quoteAsset: info.quoteAsset,
      status: info.status,
      filterTickSize: info.filters.tickSize,
      filters: info.filters,
    })),
    fetchedAt: iso(getSnapshot().publishedAtMs),
  }) satisfies z.input<typeof ExchangeInfoResponse>;

// Strategy state is stored as JSON, so a round trip is exactly what the symbol page would receive from the worker's persisted copy.
const persisted = (state: unknown): unknown =>
  state === undefined ? null : (JSON.parse(JSON.stringify(state)) as unknown);

/**
 * Returns the strategy state the replay ended in, so the symbol page reads what the worker would have persisted.
 *
 * @param profileId - The profile whose replay holds the state.
 * @param symbol - The pair whose state is read.
 * @returns Strategy state, average entry, the symbol's resting orders and any blockers the state records.
 */
export const symbolState = (profileId: string, symbol: string) => {
  const v = view(profileId);
  const held = v.positions.find((p) => p.symbol === symbol);
  const state = persisted(v.replay?.final.states.get(symbol));
  const blocker = (key: string) =>
    EntryBlockerResponse.catch(null).parse(
      (state as Record<string, unknown> | null)?.[key] ?? null,
    );
  return {
    strategy: {
      name: v.profile.strategy,
      config: v.profile.config,
      state,
      operatorActions: [],
    },
    avgEntryPrice: held
      ? {
          avgEntryPrice: wire(held.avg, 8),
          quantity: wire(held.qty, 8),
          updatedAt: iso(v.snap.publishedAtMs),
        }
      : null,
    openOrders: ordersOf(profileId, symbol),
    disable: null,
    entryBlocker: blocker('entryBlocker'),
    protectiveStopBlocker: blocker('protectiveStopBlocker'),
    exitBlocker: blocker('exitBlocker'),
  } satisfies z.input<typeof SymbolStateResponse>;
};

const DAY_BARS = 1440;
/**
 * The 24 hour figures, read off the last day of one-minute candles. Binance's public candle rows carry no quote volume, so the quote volume is volume times close per bar, an estimate.
 *
 * @param symbol - Pair to read the figures for.
 * @returns Last, change, high, low, open and volume figures over the newest 1440 bars.
 */
export const ticker = (symbol: string) => {
  const day = closeSeries(getSnapshot(), symbol).slice(-DAY_BARS);
  const last = priceOf(symbol);
  const open = D(day[0]?.open ?? last);
  const change = last.minus(open);
  return {
    symbol,
    lastPrice: wire(last, 8),
    priceChange: wire(change, 8),
    priceChangePercent: wire(open.isZero() ? D(0) : change.div(open).times(100), 2),
    highPrice: wire(day.length ? Decimal.max(...day.map((c) => c.high)) : last, 8),
    lowPrice: wire(day.length ? Decimal.min(...day.map((c) => c.low)) : last, 8),
    openPrice: wire(open, 8),
    volume: wire(sum(day.map((c) => D(c.volume))), 8),
    quoteVolume: wire(sum(day.map((c) => D(c.volume).times(c.close))), 8),
  } satisfies z.input<typeof Ticker24hr>;
};

// Which loaded series a requested interval can be built from, coarsest first so the fewest rows are folded.
const SOURCES = ['1d', '1h', '1m'] as const;

/**
 * Candles for the chart. A loaded series is served as is; any other interval is folded from the coarsest loaded series that divides it.
 *
 * @param symbol - Symbol to chart.
 * @param interval - Requested candle interval.
 * @param fromIso - Window start; empty for no lower bound.
 * @param toIso - Window end; empty for no upper bound.
 * @returns At most the newest thousand bars inside the window.
 */
export const candles = (symbol: string, interval: string, fromIso: string, toIso: string) => {
  const snap = getSnapshot();
  const stepMs = candleIntervalMs(interval) ?? HOUR;
  const source =
    SOURCES.find(
      (i) =>
        stepMs % (candleIntervalMs(i) ?? Infinity) === 0 && closeSeries(snap, symbol, i).length > 0,
    ) ?? '1m';
  const own = closeSeries(snap, symbol, interval);
  const base = own.length > 0 ? own : closeSeries(snap, symbol, source);
  const buckets = new Map<
    number,
    { open: Decimal; high: Decimal; low: Decimal; close: Decimal; volume: Decimal }
  >();
  for (const c of base) {
    const key = own.length > 0 ? c.openTimeMs : Math.floor(c.openTimeMs / stepMs) * stepMs;
    const b = buckets.get(key);
    buckets.set(key, {
      open: b?.open ?? D(c.open),
      high: b ? Decimal.max(b.high, c.high) : D(c.high),
      low: b ? Decimal.min(b.low, c.low) : D(c.low),
      close: D(c.close),
      volume: (b?.volume ?? D(0)).plus(c.volume),
    });
  }
  const from = fromIso ? Date.parse(fromIso) : -Infinity;
  const to = toIso ? Date.parse(toIso) : Infinity;
  return [...buckets]
    .filter(([time]) => time >= from && time <= to)
    .slice(-1000)
    .map(([time, b]) => ({
      time: iso(time),
      open: wire(b.open, 8),
      high: wire(b.high, 8),
      low: wire(b.low, 8),
      close: wire(b.close, 8),
      volume: wire(b.volume, 8),
    })) satisfies z.input<typeof CandleList>;
};

/**
 * Reads prints off the latest one-minute candles, one per candle, because Binance's public candles carry no trade data.
 *
 * @param symbol - Pair to build prints for.
 * @returns The newest twenty prints, newest first.
 */
export const recentTrades = (symbol: string) =>
  closeSeries(getSnapshot(), symbol)
    .slice(-20)
    .reverse()
    .map((c) => {
      const qty = D(c.volume);
      return {
        id: c.openTimeMs,
        price: wire(D(c.close), 8),
        qty: wire(qty, 8),
        quoteQty: wire(qty.times(c.close), 8),
        time: iso(c.closeTimeMs),
        isBuyerMaker: D(c.close).lt(c.open),
      };
    }) satisfies z.input<typeof RecentTradeList>;

/**
 * Builds a synthetic ladder around the last price, because the public candles carry no book data.
 *
 * @param symbol - Pair to build the ladder for.
 * @returns Ten bids and ten asks, empty when no price has loaded.
 */
export const depth = (symbol: string) => {
  const last = priceOf(symbol);
  const info: SymbolInfo | undefined = getSnapshot().infos.find((i) => i.symbol === symbol);
  const tick = D(info?.filters.tickSize ?? '0.01');
  // About half a basis point per level, rounded up to a whole tick so every price is valid.
  const stepPx = tick.times(Decimal.max(1, last.times('0.00005').div(tick).ceil()));
  const recent = closeSeries(getSnapshot(), symbol).slice(-60);
  const avgQty = recent.length ? sum(recent.map((c) => D(c.volume))).div(recent.length) : D(0);
  const level = (side: 1 | -1, i: number) => ({
    price: wire(last.plus(stepPx.times(i + 1).times(side)), 8),
    qty: wire(avgQty.times(i + 1).div(10), 8),
  });
  return {
    bids: last.isZero() ? [] : Array.from({ length: 10 }, (_, i) => level(-1, i)),
    asks: last.isZero() ? [] : Array.from({ length: 10 }, (_, i) => level(1, i)),
  } satisfies z.input<typeof OrderBook>;
};

/** Rows an order list returns when the request names no limit, the API's own default. */
const ORDER_LIST_LIMIT = 50;

/**
 * Serves the symbol page's order table from the replay's own history, so it matches the dashboard.
 *
 * @param profileId - The profile whose orders are listed.
 * @param symbol - The symbol the list is for.
 * @param limit - Most rows to return; the API's default when the request names none.
 * @returns The newest `limit` orders the replay placed on the symbol, filled and cancelled included.
 */
export const symbolOrders = (profileId: string, symbol: string, limit = ORDER_LIST_LIMIT) =>
  ({
    items: view(profileId)
      .history.filter((o) => o.symbol === symbol)
      .slice(0, limit),
  }) satisfies z.input<typeof OrderList>;

// Log lines are the worker's own fill lines for the replay's executed orders, in its words, so the feed never narrates an event the tables do not show.
const logLines = (profileId: string, symbol: string) =>
  view(profileId)
    .fillLogs.filter((l) => l.symbol === symbol)
    .map((l) => ({ time: iso(l.timeMs), symbol, level: 'info', msg: l.msg, ctx: l.ctx }))
    .reverse();

/**
 * Serves only the fill lines of one symbol, so the symbol page never narrates an event its tables do not show.
 *
 * @param profileId - The profile whose fills are logged.
 * @param symbol - The one pair whose lines are kept.
 * @returns That symbol's fill log lines, newest first.
 */
export const symbolLogs = (profileId: string, symbol: string) =>
  logLines(profileId, symbol) satisfies z.input<typeof SymbolLogList>;

/**
 * Every symbol's log lines newest first, as the profile log page serves them.
 *
 * @param profileId - The profile whose logs are read.
 * @returns Rows carrying the id and cursor token the log viewer keys on.
 */
export const profileLogs = (profileId: string) =>
  view(profileId)
    .profile.symbols.flatMap((symbol) => logLines(profileId, symbol))
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    .map((row, i) => ({
      ...row,
      id: uuidFrom(`log|${profileId}|${i}`),
      cursorToken: `demo-${i + 1}`,
    }));

/**
 * The id of a profile's one pre-computed backtest run. Derived from the profile so the id the socket announces and the id a deep link holds never drift.
 *
 * @param profileId - The profile the run belongs to.
 * @returns A stable run id.
 */
export const backtestRunId = (profileId: string): string => uuidFrom(`backtest|${profileId}`);

/** The profile's run as the list and the detail show it: running until the extended replay lands, then the finished replay. Null when the engine finished without a replay for the profile. */
const backtestOf = (profileId: string) => {
  const { snap, profile, replay } = view(profileId);
  const finished = snap.backtests?.get(profileId);
  if (snap.backtests !== null && !finished) return null;
  // Both shapes share an id and a window end, so the running row becomes the done row in place.
  const toMs = (finished ?? replay)?.toMs ?? Date.now();
  const params =
    finished?.result.params ??
    replayParams(
      profile.symbols,
      toMs,
      candleIntervalOf(profile.config),
      EXTENDED_WINDOW_DAYS,
      initialBalanceOf(profile, snap.world),
    );
  const progress = getBacktestProgress(profileId);
  return {
    runId: backtestRunId(profileId),
    finished,
    status: finished ? ('done' as const) : ('running' as const),
    pct: finished ? 100 : (progress?.pct ?? 0),
    progress,
    params,
    createdAt: iso(toMs),
    finishedAt: finished ? iso(toMs + finished.replayMs) : null,
  };
};

/**
 * Lists the one pre-computed run so the backtest page opens on it without a form.
 *
 * @param profileId - The profile whose runs are listed.
 * @returns The profile's one run, or an empty page when it has none.
 */
export const backtestList = (profileId: string) => {
  const run = backtestOf(profileId);
  const items = run
    ? [
        {
          runId: run.runId,
          status: run.status,
          progress: run.pct,
          symbols: [...run.params.symbols],
          createdAt: run.createdAt,
          finishedAt: run.finishedAt,
          fromMs: run.params.fromMs,
          toMs: run.params.toMs,
          totalReturnPct: run.finished?.result.metrics.totalReturnPct ?? null,
          configFingerprint: run.finished?.configFingerprint ?? null,
        },
      ]
    : [];
  return { items, nextCursor: null, total: items.length } satisfies z.input<
    typeof BacktestListResponse
  >;
};

/**
 * Serves the run behind a list row, so a deep link to it resolves to the same status the list shows.
 *
 * @param profileId - The profile that owns the run.
 * @param runId - A run id from the route.
 * @returns The run's status with its result once done, or null for an unknown id.
 */
export const backtestDetail = (profileId: string, runId: string) => {
  const run = backtestOf(profileId);
  if (!run || run.runId !== runId) return null;
  return {
    runId,
    profileId,
    status: run.status,
    progress: run.pct,
    // Candles are still loading until the replay reports its first update.
    progressDetail: run.finished
      ? null
      : run.progress
        ? {
            phase: run.progress.phase,
            processed: run.progress.processed,
            total: run.progress.total,
          }
        : { phase: 'backfill' as const },
    error: null,
    createdAt: run.createdAt,
    startedAt: run.createdAt,
    finishedAt: run.finishedAt,
    result: run.finished?.result ?? null,
    params: run.params,
    parentRunId: null,
    matchesProfile: run.finished !== undefined,
  } satisfies z.input<typeof BacktestRunDetailSchema>;
};
