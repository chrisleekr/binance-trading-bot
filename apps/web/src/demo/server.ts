import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  AccountHealthResponse,
  AccountList,
  AccountResponse,
  AccountSettingsResponse,
  ActionLogErrorsResponse,
  ActiveSessionList,
  ActionLogPageResponse,
  ActionLogSymbolsResponse,
  AdvisorListResponse,
  AiProviderConfigView,
  ApiKeyResponse,
  AuthSecuritySettings,
  BackupConfigResponse,
  AuditLogListResponse,
  BacktestListResponse,
  BacktestRunDetailSchema,
  CandleList,
  ClosedTradesResponse,
  DashboardAggregateResponse,
  DiscoveryDashboardResponse,
  DiscoveryScoreboardResponse,
  DustConversionHistory,
  DustTransferList,
  EquitySnapshotsResponse,
  ExchangeInfoResponse,
  GateStatusResponse,
  LIVE_DEMO_DENIED_ROUTES,
  MarketTrendResponseSchema,
  NotifyProviderList,
  NotifyProviderSavedConfig,
  OpsNotifyConfig,
  OnboardingStatus,
  OrderBook,
  OrderList,
  OrphanOrdersResponseSchema,
  OverrideActionResponse,
  ProfileArchiveListResponse,
  ProfileDashboardResponse,
  ProfileResponse,
  ProfileSymbolList,
  ProfileSymbolResponse,
  RecentTradeList,
  RetentionConfigResponse,
  RetentionStatusResponseSchema,
  RiskConfigSchema,
  RiskDashboardResponse,
  SecurityEventPage,
  SessionResponse,
  StatusResponse,
  StrategyList,
  SymbolLogList,
  SymbolStateResponse,
  TechnicalsBundleConfigSchema,
  TechnicalsHealthResponseSchema,
  TechnicalsResponse,
  Ticker24hr,
  TickTraceResponse,
  TradeArchiveDetailResponse,
  WorkerCronsResponse,
  diagnosisRunSchema,
  errorCodeToStatus,
  discoveryFunnelResponseSchema,
  toConfigJsonSchema,
  type ErrorCode,
} from '@app/contracts';
import { buildStrategyRegistry } from '@app/strategy-registry';
import { z } from 'zod';

import { getSnapshot, whenReady } from '@/demo/engine/engine';
import {
  aiProvider,
  apiKey,
  backupConfig,
  notifyProviders,
  notifyProviderSaved,
  opsNotify,
  securityEvents,
  securitySettings,
  sessions,
} from '@/demo/account';
import { Refusal, requireProfile } from '@/demo/engine/world';
import {
  accountById,
  accountHealth,
  accountSettings,
  accounts,
  backtestDetail,
  backtestList,
  closedTrades,
  candles,
  dashboardAggregate,
  depth,
  exchangeInfo,
  discovery,
  discoveryScoreboard,
  gateStatus,
  technicalsHealth,
  tradeArchive,
  tradeArchiveDetail,
  tradeArchiveNdjson,
  equitySnapshots,
  marketTrend,
  onboardingStatus,
  profileDashboard,
  profileLogs,
  profileRow,
  profileSymbol,
  recentTrades,
  symbolLogs,
  symbolOrders,
  symbolState,
  ticker,
  profiles,
  profileSymbols,
  status,
  ago,
} from '@/demo/store';

const fail = (code: ErrorCode, message: string, details?: unknown) => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/**
 * The in-browser API. The demo is read-only: every non-GET is refused by one rule, and a read is answered by a handler, the live-demo deny-list, or the NOT_SIMULATED table, never by a blanket default, so a new web read is always an explicit decision. Refusals are 403 (never 401) so the app's sign-in redirect does not fire.
 */
export const demoApp = new Hono().basePath('/api');

// Registered first: Hono runs handlers in registration order, so no later route can answer a write.
demoApp.on(['POST', 'PUT', 'PATCH', 'DELETE'], '*', (c) =>
  c.json(fail('FORBIDDEN', 'This demo is read-only. Changes cannot be saved.'), 403),
);

// Reads wait for the first replays so every query caches the same complete world instead of whatever existed when it asked.
demoApp.use('*', async (c, next) => {
  if (c.req.method === 'GET') await whenReady();
  await next();
});

const acct = '/accounts/:accountId';
const prof = `${acct}/profiles/:profileId`;
const sym = `${prof}/symbols/:symbol`;

/**
 * Web reads the demo deliberately does not simulate, each with the reason, so "not handled yet" is a written decision rather than a silent default. Answered with a 403 like the deny-list; the parity gate counts an entry here as handled. Writes are not listed: the read-only rule answers them all. A test pins the length of this list, so adding a row is a reviewed decision.
 */
export const NOT_SIMULATED: readonly (readonly [method: 'GET', path: string, reason: string])[] = [
  [
    'GET',
    `${prof}/backtests/:runId/advisor/manual/prompt`,
    'AI advisor prompts are not simulated.',
  ],
];

for (const [method, path] of NOT_SIMULATED) {
  demoApp.on(method, path, (c) => c.json(fail('FORBIDDEN', 'Not available in the demo yet.'), 403));
}

/**
 * Registers a read whose payload is parsed with the contract schema the web app parses it with. A fixture the app would reject then fails here, loudly and with the route name, instead of as a silently empty widget.
 *
 * @param path - Route path relative to the `/api` base, with `:param` segments.
 * @param schema - The contract schema the web call validates this response against.
 * @param build - Produces the payload from the request, the one place a handler reads params and query.
 */
function read(path: string, schema: z.ZodType, build: (c: Context) => unknown): void {
  demoApp.get(path, (c) => {
    const body = build(c);
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      console.error(`[demo] response failed schema validation for GET ${path}`, parsed.error);
      return c.json(fail('INTERNAL', 'Demo payload failed its schema.'), 500);
    }
    return c.json(body);
  });
}

/**
 * Narrows the `period` query to the closed-trades window codes, defaulting to the day window the app opens with.
 *
 * @param c - Request context whose `period` query is read.
 * @returns One of the four window codes.
 */
const periodOf = (c: Context): 'a' | 'd' | 'w' | 'm' => {
  const period = c.req.query('period');
  return period === 'a' || period === 'w' || period === 'm' ? period : 'd';
};
const symbolOf = (c: Context): string => c.req.param('symbol') ?? '';
/** The route's account id, proven to be one of the demo's accounts. */
const accountOf = (c: Context): string => accountById(c.req.param('accountId') ?? '').id;
/** The route's profile id, proven to belong to the route's account, as the API's ownership check does. */
const profileOf = (c: Context): string =>
  requireProfile(c.req.param('profileId') ?? '', c.req.param('accountId')).id;
/** The route's symbol, proven to be bound to the route's profile. */
const boundSymbolOf = (c: Context): string => {
  const symbol = symbolOf(c);
  if (!requireProfile(profileOf(c)).symbols.includes(symbol))
    throw new Refusal('NOT_FOUND', 'symbol');
  return symbol;
};
read('/auth/onboarding-status', OnboardingStatus, () => onboardingStatus);
// Onboarding always sets a password, so the demo operator has one like every real install.
read('/auth/session', SessionResponse, () => ({
  userId: '00000000-0000-4000-8000-000000000001',
  email: 'demo@example.com',
  displayName: 'Demo',
  hasPassword: true,
  singleSignOnLinked: false,
  singleSignOnEmail: null,
}));
read('/status', StatusResponse, () => status);
read('/account/settings', AccountSettingsResponse, () => accountSettings);
read('/accounts', AccountList, accounts);
read('/market-trend', MarketTrendResponseSchema, marketTrend);
read('/technicals/health', TechnicalsHealthResponseSchema, technicalsHealth);
read('/exchange-info', ExchangeInfoResponse, exchangeInfo);
// Built from the real registry so a new strategy plugin shows up here without a demo edit.
read('/strategies', StrategyList, () =>
  buildStrategyRegistry()
    .list()
    .map((s) => ({
      name: s.name,
      version: s.version,
      displayName: s.displayName,
      description: s.description,
      configSchema: toConfigJsonSchema(s.configSchema),
      overrideConfigSchema: toConfigJsonSchema(s.overrideConfigSchema),
      defaultConfig: s.defaultConfig as Record<string, unknown>,
      operatorActions: [...s.capabilities.operatorActions],
      exitsWithinCandle: s.capabilities.exitsWithinCandle === true,
    })),
);
// Each of these is on the live-demo deny-list because the hosted API would return credentials; here they are secret-free projections, so a page that reads them shows its normal view instead of an error.
read('/account/ai-provider', AiProviderConfigView, aiProvider);
read('/account/ops-notify', OpsNotifyConfig, opsNotify);
read('/backup/config', BackupConfigResponse, backupConfig);
read('/auth/sessions', ActiveSessionList, sessions);
read('/auth/security-settings', AuthSecuritySettings, securitySettings);
read('/auth/security-events', SecurityEventPage, securityEvents);
read('/worker/crons', WorkerCronsResponse, () => ({
  asOf: ago(0),
  crons: [
    { name: 'technicals-compute', lastRunAtMs: Date.now() - 20_000, status: 'ok', durationMs: 240 },
  ],
}));
read('/retention-config', RetentionConfigResponse, () => ({
  actionLogDays: 30,
  actionLogMaxRows: 500_000,
  auditLogDays: 90,
  auditStreamMaxlen: 10_000,
  debugCapture: null,
  updatedAt: ago(0),
}));
read('/retention-status', RetentionStatusResponseSchema, () => ({
  actionLogPrune: null,
  auditPrune: null,
}));

read(acct, AccountResponse, (c) => accountById(c.req.param('accountId') ?? ''));
read(`${acct}/dashboard-aggregate`, DashboardAggregateResponse, (c) =>
  dashboardAggregate(accountOf(c)),
);
read(`${acct}/account/health`, AccountHealthResponse, (c) => accountHealth(accountOf(c)));
read(`${acct}/api-key`, ApiKeyResponse, (c) => {
  accountOf(c);
  return apiKey();
});
// Every demo order is placed by a demo profile, so a scan at the last market update finds no orphans.
read(`${acct}/orphan-orders`, OrphanOrdersResponseSchema, () => ({
  computedAtMs: getSnapshot().publishedAtMs,
  orphans: [],
}));
read(`${acct}/profiles`, z.array(ProfileResponse), (c) => profiles(accountOf(c)));
read(prof, ProfileResponse, (c) => profileRow(requireProfile(profileOf(c))));
read(`${prof}/dashboard`, ProfileDashboardResponse, (c) => profileDashboard(profileOf(c)));
read(`${prof}/symbols`, ProfileSymbolList, (c) => profileSymbols(profileOf(c)));
read(`${prof}/equity-snapshots`, EquitySnapshotsResponse, (c) => equitySnapshots(profileOf(c)));
read(`${prof}/diagnosis/runs`, z.array(diagnosisRunSchema), () => []);
read(`${prof}/discovery/funnel`, discoveryFunnelResponseSchema, () => ({ funnel: null }));
read(`${prof}/gate-status`, GateStatusResponse, () => gateStatus);
read(`${prof}/discovery`, DiscoveryDashboardResponse, (c) => discovery(profileOf(c)));
read(`${prof}/risk`, RiskDashboardResponse, (c) => ({
  config: RiskConfigSchema.parse({}),
  configInvalid: false,
  quoteAsset: profileRow(requireProfile(profileOf(c))).quoteAsset,
  status: {
    halted: false,
    haltKinds: [],
    todayRealizedPnl: closedTrades(profileOf(c), 'd', 'UTC').totalProfit,
    limitQuote: null,
    resetsAtMs: null,
  },
}));
read(`${prof}/technicals/recommendations`, TechnicalsResponse, (c) => ({
  items: requireProfile(profileOf(c)).symbols.map((symbol) => ({ symbol, signals: [] })),
  fetchedAt: ago(0),
  technicals: TechnicalsBundleConfigSchema.parse({}),
  gateActive: true,
}));
read(`${prof}/notify-providers`, NotifyProviderList, (c) => {
  profileOf(c);
  return notifyProviders();
});
read(`${prof}/notify-providers/:name`, NotifyProviderSavedConfig, (c) => {
  profileOf(c);
  const saved = notifyProviderSaved(c.req.param('name') ?? '');
  if (!saved) throw new Refusal('NOT_FOUND', 'notify provider');
  return saved;
});
read(`${prof}/dust-transfer`, DustTransferList, () => []);
read(`${prof}/dust-transfer/history`, DustConversionHistory, () => []);
// One run per profile, pre-computed from the engine's extended replay.
read(`${prof}/backtests`, BacktestListResponse, (c) => backtestList(profileOf(c)));
read(`${prof}/backtests/:runId`, BacktestRunDetailSchema, (c) => {
  const detail = backtestDetail(profileOf(c), c.req.param('runId') ?? '');
  if (!detail) throw new Refusal('NOT_FOUND', 'backtest');
  return detail;
});
read(`${prof}/backtests/:runId/advisor`, AdvisorListResponse, () => ({ results: [] }));
read(`${prof}/audit-logs`, AuditLogListResponse, () => ({ items: [], nextCursor: null }));
// The audit read is empty, so its export is an empty file under the API's attachment name.
demoApp.get(`${prof}/audit-logs/export`, (c) => ndjsonExport(c, 'audit', ''));
read(`${prof}/action-logs`, ActionLogErrorsResponse, () => ({ items: [] }));
read(`${prof}/tick-trace`, TickTraceResponse, () => ({
  items: [],
  oldestStreamId: null,
  truncated: false,
}));
read(`${prof}/logs`, ActionLogPageResponse, (c) => ({
  items: profileLogs(profileOf(c)),
  nextCursor: null,
}));
read(`${prof}/logs/symbols`, ActionLogSymbolsResponse, (c) => ({
  symbols: requireProfile(profileOf(c)).symbols,
}));
demoApp.get(`${prof}/logs/export`, (c) =>
  ndjsonExport(
    c,
    'logs',
    profileLogs(profileOf(c))
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  ),
);
read(`${prof}/trade-archive`, ProfileArchiveListResponse, (c) => tradeArchive(profileOf(c)));
demoApp.get(`${prof}/trade-archive/export`, (c) =>
  ndjsonExport(c, 'trades', tradeArchiveNdjson(profileOf(c))),
);
// Registered after the export so `:archiveId` never captures `export`.
read(`${prof}/trade-archive/:archiveId`, TradeArchiveDetailResponse, (c) => {
  const detail = tradeArchiveDetail(profileOf(c), c.req.param('archiveId') ?? '');
  if (!detail) throw new Refusal('NOT_FOUND', 'No such archived trade.');
  return detail;
});
read(`${prof}/discovery-scoreboard`, DiscoveryScoreboardResponse, (c) =>
  discoveryScoreboard(profileOf(c), periodOf(c), c.req.query('tz') ?? 'UTC'),
);
read(`${prof}/closed-trades`, ClosedTradesResponse, (c) =>
  closedTrades(profileOf(c), periodOf(c), c.req.query('tz') ?? 'UTC'),
);
read(sym, ProfileSymbolResponse, (c) => profileSymbol(profileOf(c), boundSymbolOf(c)));
read(`${sym}/override`, OverrideActionResponse, () => null);
read(`${sym}/ticker`, Ticker24hr, (c) => ticker(symbolOf(c)));
read(`${sym}/state`, SymbolStateResponse, (c) => symbolState(profileOf(c), symbolOf(c)));
read(`${sym}/trades`, RecentTradeList, (c) => recentTrades(symbolOf(c)));
read(`${sym}/depth`, OrderBook, (c) => depth(symbolOf(c)));
read(`${sym}/orders`, OrderList, (c) => {
  const limit = Number(c.req.query('limit'));
  return symbolOrders(
    profileOf(c),
    symbolOf(c),
    Number.isInteger(limit) && limit > 0 ? limit : undefined,
  );
});
read(`${sym}/logs`, SymbolLogList, (c) => symbolLogs(profileOf(c), symbolOf(c)));
read(`${sym}/candles`, CandleList, (c) => {
  const { interval = '1h', from = '', to = '' } = c.req.query();
  return candles(symbolOf(c), interval, from, to);
});

// The API's own live-demo deny-list, so this demo blocks exactly what a hosted demo blocks. The wording differs because this demo is read-only throughout. Registered after every read: a read answered above (the secret-free projections) wins for its GET, and the deny-list only catches what no handler answered.
for (const entry of LIVE_DEMO_DENIED_ROUTES) {
  const [method, path] = entry.replace('/api/', '/').split(' ') as [string, string];
  const handler = (c: Context) =>
    c.json(fail('FORBIDDEN', 'This is not available in the read-only demo.'), 403);
  if (method === 'ALL') demoApp.all(path, handler);
  else demoApp.on(method, path, handler);
}

// A notFound handler, not a catch-all route, so an unregistered call can never satisfy the parity gate.
demoApp.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  console.error(`[demo] no handler for ${c.req.method} ${path}`);
  return c.json(fail('INTERNAL', `Demo has no handler for ${c.req.method} ${path}`), 501);
});

demoApp.onError((err, c) => {
  // A refusal is the demo answering with the API's own error code, not a failure.
  if (err instanceof Refusal) {
    return c.json(
      fail(err.code, err.message, err.details),
      errorCodeToStatus(err.code) as ContentfulStatusCode,
    );
  }
  console.error(`[demo] handler failed for ${c.req.method} ${new URL(c.req.url).pathname}`, err);
  return c.json(fail('INTERNAL', 'Demo handler failed.'), 500);
});

/**
 * Answers an export with the API's ndjson content type and attachment name, so the download click behaves identically.
 *
 * @param c - Request context whose route profile names the file.
 * @param kind - File name prefix the API uses for this export, e.g. `logs`.
 * @param body - The complete file content, already newline-delimited.
 * @returns The attachment response.
 */
function ndjsonExport(c: Context, kind: string, body: string): Response {
  return c.body(body, 200, {
    'content-type': 'application/x-ndjson',
    'content-disposition': `attachment; filename="${kind}-${exportName(profileOf(c))}.ndjson"`,
  });
}

/**
 * Export file stem, the profile's name sanitised the way the API does it so a download is named identically.
 *
 * @param profileId - The profile being exported.
 * @returns The profile's name with every character outside `A-Za-z0-9._-` replaced by an underscore.
 */
function exportName(profileId: string): string {
  return requireProfile(profileId).name.replace(/[^A-Za-z0-9._-]/g, '_');
}
