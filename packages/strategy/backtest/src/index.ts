export type {
  MarketDataSource,
  StreamRequest,
  MarketTick,
  FillModel,
  FillInput,
  FillMarket,
  FillPhase,
  Fill,
  FillOutcome,
  FillRejectReason,
  BacktestTrade,
  EquityPoint,
  DrawdownPoint,
  BacktestMetrics,
  BacktestPerSymbol,
  BacktestReport,
  BacktestSummary,
  DecisionBreakdown,
  DecisionBreakdownMetric,
  DecisionBreakdownLog,
  MarketRegime,
  RegimeSegment,
  OutOfSampleSegment,
} from './types.js';

export { arrayMarketDataSource } from './portfolio-source.js';
export type { SymbolCandles } from './portfolio-source.js';

export { OhlcvFillModel } from './ohlcv-fill.js';
export type { OhlcvFillModelOptions } from './ohlcv-fill.js';
export { canonicalSymbols, runBacktest } from './run.js';
export type { OrderFill, OrderRecord, OrderStatus, RestingOrder } from './executor.js';
export type { BacktestFinalState, RunBacktestOptions } from './run.js';

export {
  BacktestCancelledError,
  readConfigInterval,
  replayIntervalMs,
  replayIntervals,
  replaySeriesStarts,
  replayPrepared,
  sharedQuoteAsset,
} from './replay.js';
export type { Hasher, ReplayPreparedInput } from './replay.js';
export { feedIntervals } from './feed-intervals.js';
export { bucketize, ratingToSignal } from './rating-to-signal.js';
export { TECHNICALS_SOURCE_CANDLE_LIMIT, prepareTechnicalsRatingWindow } from './rating-window.js';
export {
  BUNDLE_PROVIDER_ENTRY_HINT,
  BUNDLE_PROVIDER_OVERRIDE,
  BUNDLE_PROVIDER_TECHNICALS,
} from './bundle-providers.js';
