import { Decimal } from '@app/money';
import { ema, sma } from '@app/indicators';
import {
  decOrNull,
  nativeTrailDistanceSentence,
  nativeTrailingDelta,
  nativeTrailPreviewNote,
} from '@app/strategy-core';
import type {
  AccountSnapshot,
  AccountSnapshotWire,
  Balance,
  Candle,
  PreviewInput,
  PreviewModel,
  PreviewRow,
  PreviewSection,
  TrailingDeltaFilter,
} from '@app/strategy-core';

import { breakoutLevel, breakoutLookback } from './breakout.js';
import { exhaustionLevel } from './exhaustion.js';
import { deepDipReading } from './deep-dip.js';
import { impulseLevel } from './impulse.js';
import { maClusterReading } from './ma-cluster.js';
import { obvLeadNeed } from './obv-lead.js';
import { trendQualityLevel } from './trend-quality.js';
import { coerceInt } from './config-coerce.js';
import type { MomentumConfig, MomentumState } from './schema.js';
import { extensionMaxPercent, extensionPeriod } from './extension.js';
import { lockArmCutoff, resolveStopLevel } from './stop-level.js';
import { configForEntryLayer } from './trailing-stop.js';
import { DEFAULT_LIMIT_OFFSET } from './protective-stop.js';
import { resolveEntryBudget } from './sizing.js';
import { computeEntryQuantity, entryStopFloor } from './quantity.js';

/**
 * Revive a wire account (decimal-string balances) to the Decimal
 * {@link AccountSnapshot} `resolveEntryBudget` reads. Skips a balance whose free
 * or locked will not parse — a malformed balance drops out rather than throwing.
 */
const reviveAccount = (wire: AccountSnapshotWire | undefined): AccountSnapshot => {
  const balances: Record<string, Balance> = {};
  for (const [asset, b] of Object.entries(wire?.balances ?? {})) {
    const free = decOrNull(b.free);
    const locked = decOrNull(b.locked);
    if (free === null || locked === null) continue;
    balances[asset] = { asset, free, locked };
  }
  return {
    balances,
    // A preview account is built from the wire snapshot the SPA holds, not a
    // failed exchange read; treat it as readable so an empty wallet is a known
    // zero rather than UNKNOWN.
    readable: true,
    ...(wire?.deployedQuoteAcrossProfiles !== undefined
      ? { deployedQuoteAcrossProfiles: wire.deployedQuoteAcrossProfiles }
      : {}),
  };
};

/** Entry confirmation margin as a non-negative Decimal — mirrors the tick's `entryMargin`. */
const entryMargin = (config: MomentumConfig): Decimal => {
  const m = decOrNull((config as { entryMarginPct?: unknown }).entryMarginPct);
  return m === null || m.lt(0) ? new Decimal(0) : m;
};

const closedCandles = (candles: readonly Candle[] | undefined): readonly Candle[] =>
  (candles ?? []).filter((c) => c.isClosed);

const movingAverage = (
  maType: unknown,
  candles: readonly Candle[],
  period: number,
): Decimal | null => {
  if (candles.length < period || period < 1) return null;
  try {
    return maType === 'ema' ? ema(candles, period) : sma(candles, period);
  } catch {
    return null;
  }
};

/**
 * Project momentum's decision levels for the operator's pre-trade view and the
 * drift gate. Pure, Decimal-only; reads the config DEFENSIVELY (the live worker
 * may pass it unparsed) and never throws.
 *
 * State-aware trigger: the entry band is a trigger only while FLAT (an entry
 * cannot fire on an open position). The trailing stop and the exchange-side
 * protective stop are shown as PROJECTIONS (`trigger` unset): both are managed
 * order-arms that re-arm every held tick regardless of where price sits, not a
 * one-shot price cross, so marking them triggers would misdescribe when they
 * act. The macro trend line is an informational neutral row.
 */
export const momentumPreviewLevels = (
  input: PreviewInput<MomentumConfig, MomentumState>,
): PreviewModel => {
  const flat = input.state === null || input.state.entryPrice === null;
  // A held position the below-trend layer opened trails at that layer's multiple, so its stop rows must project the same level the tick rests.
  const config = flat ? input.config : configForEntryLayer(input.config, input.state?.entryLayer);
  const candles = closedCandles(input.candles);

  const slow = coerceInt((config as { ema?: { slow?: unknown } }).ema?.slow, {
    min: 1,
    fallback: 0,
  });
  const slowEma = movingAverage('ema', candles, slow);
  if (slowEma === null) return { sections: [] };

  // Under the breakout trigger the entry fires on a close above the lookback high, so that level, not the EMA band, is where the next entry sits.
  const breakout =
    config.entryTrigger === 'breakout'
      ? breakoutLevel(candles, breakoutLookback(config.breakoutLookback))
      : null;
  // Under the impulse trigger the entry follows a surge, so the projected entry is the close a full-size up candle would reach from here; its volume leg cannot be projected.
  const impulse = config.entryTrigger === 'impulse' ? impulseLevel(candles, config.impulse) : null;
  // Under the MA cluster trigger the entry is a close above the highest of the bunched averages, so that average is the projected entry; the spread leg cannot be projected.
  const cluster =
    config.entryTrigger === 'maCluster'
      ? (maClusterReading(candles, config.maCluster)?.top ?? null)
      : null;
  // Under the exhaustion trigger the entry needs the close more than `minBelowAverage` under the 400-candle average, so that price is the projected entry; the choppiness and RSI legs cannot be projected.
  const exhaustion =
    config.entryTrigger === 'exhaustion' ? exhaustionLevel(candles, config.exhaustion) : null;
  // Under the OBV lead trigger the buy fires on a volume leg while price is still under its range high, so the last close is the projected entry; the volume leg cannot be projected. Shown only once the window is long enough for the tick to judge a candle.
  const lastClose = candles.at(-1)?.close;
  const obvLead =
    config.entryTrigger === 'obvLead' &&
    lastClose !== undefined &&
    candles.length >= obvLeadNeed(config.obvLead)
      ? new Decimal(lastClose)
      : null;
  // Under the weekend gap trigger the buy fires on one fixed weekly candle, so no price level can be projected; the last close is shown like the OBV lead trigger. Only 1h candles carry the Sunday and Friday hours, so other intervals never buy and show no level.
  const weekendGap =
    config.entryTrigger === 'weekendGap' &&
    config.candleInterval === '1h' &&
    lastClose !== undefined
      ? new Decimal(lastClose)
      : null;
  // Under the deep dip trigger the buy fires when the live price falls to the last close less `dropAtrMultiple` ATRs, so that level is the projected entry.
  const deepDip =
    config.entryTrigger === 'deepDip'
      ? (deepDipReading(candles, config.deepDip)?.level ?? null)
      : null;
  // Under the trend quality trigger the line leg asks the close to clear the fitted trend line, so that line's value is the projected entry; the R-squared and freshness legs cannot be projected, and the next close changes the fit, so it is an approximation.
  const trendQuality =
    config.entryTrigger === 'trendQuality' ? trendQualityLevel(candles, config.trendQuality) : null;
  // A window too short for the trigger's rule has no entry level. Flat, every row projects from it, so show nothing; held, the stops and guards still read the position, so only the entry row goes.
  const noEntryLevel =
    [
      'breakout',
      'impulse',
      'maCluster',
      'exhaustion',
      'obvLead',
      'weekendGap',
      'trendQuality',
      'deepDip',
    ].includes(config.entryTrigger ?? '') &&
    (breakout ??
      impulse ??
      cluster ??
      exhaustion ??
      obvLead ??
      weekendGap ??
      trendQuality ??
      deepDip) === null;
  if (noEntryLevel && flat) return { sections: [] };
  const band =
    breakout ??
    impulse ??
    cluster ??
    exhaustion ??
    obvLead ??
    weekendGap ??
    trendQuality ??
    deepDip ??
    slowEma.mul(new Decimal(1).plus(entryMargin(config)));
  const bandStr = band.toString();

  // The exit trail measures from the position high when held, or from the
  // projected entry band when flat (where the trail would first sit).
  const heldHigh =
    input.state === null ? null : decOrNull(input.state.highSinceEntry ?? input.entryPrice);
  const refHigh = flat ? band : (heldHigh ?? band);

  // One resolver for all three consumers — the in-process trail, the resting
  // protective stop, and this projection — so they cannot report different
  // numbers. The profit leg is position-only: it reads the mark the tick
  // PERSISTED rather than re-ratcheting it, because a preview carries no 1m
  // window and inventing one would show a level the worker never acted on.
  const heldEntry = decOrNull(input.state?.entryPrice ?? input.entryPrice);
  const stopBase = resolveStopLevel(
    config,
    heldEntry ?? refHigh,
    refHigh,
    flat ? null : decOrNull(input.state?.profitHigh),
    candles,
    // The clamp must run here too: the replay drift gate throws for any tick
    // where the emitted level cleared a preview row the projection left
    // unclamped, so skipping it is a hard failure, not a cosmetic mismatch.
    // The preview has no 1m candles or clock, so the clamp projects from the last trade: after a fast fall, until the earlier high leaves the live window, the live stop can differ from this one, above it or, when the live clamp stands aside, below it.
    {
      reference: input.currentPrice,
      tick: input.filters?.tickSize,
      band: input.filters?.percentPriceBySide,
    },
    // A preview projects from config and candles alone; it never sees live open orders, so it cannot pin against a resting order's stop price.
    null,
    // A preview cannot establish a fresh position epoch, so only a persisted one projects the lock.
    lockArmCutoff(
      typeof input.state?.profitTrailSinceMs === 'number' ? input.state.profitTrailSinceMs : null,
      typeof input.state?.lastEntryCandleMs === 'number' ? input.state.lastEntryCandleMs : null,
    ),
    input.state?.breakEvenArmed === true,
  ).stop;

  const entryRows: PreviewRow[] = noEntryLevel
    ? []
    : [buildEntryRow(input, bandStr, candles, flat)];
  if (stopBase !== null) {
    entryRows.push({
      code: 'trail',
      label: 'Trailing stop',
      tone: 'trail',
      price: stopBase.toString(),
      triggerWhen: 'below',
      // Flat, this is where the stop WOULD start after a buy: a chart line there reads as a live stop on a position that does not exist and crowds out the entry line.
      ...(flat ? {} : { chartLine: true as const }),
    });
  }

  const sections: PreviewSection[] =
    entryRows.length > 0 ? [{ title: 'Entry', rows: entryRows }] : [];

  const protectiveRow = buildProtectiveStopRow(input, stopBase, flat);
  const trendRow = buildTrendRow(config, candles);
  const extensionRow = buildExtensionRow(config, candles);
  const exitRows: PreviewRow[] = [];
  if (protectiveRow !== null) exitRows.push(protectiveRow);
  if (trendRow !== null) exitRows.push(trendRow);
  if (extensionRow !== null) exitRows.push(extensionRow);
  if (exitRows.length > 0) sections.push({ title: 'Exit & guards', rows: exitRows });

  return { sections };
};

const buildEntryRow = (
  input: PreviewInput<MomentumConfig, MomentumState>,
  bandStr: string,
  candles: readonly Candle[],
  flat: boolean,
): PreviewRow => {
  // The EMA-style entry band is where a closed-candle signal must cross, not a `currentPrice` threshold: the tick enters at market and need not see currentPrice past the band when it fires (a post-close dip still crosses), so those rows are projections. Marking them `trigger` would false-fail the replay gate. deepDip is the exception: while flat it buys when the live price reaches its level, so that row is a real threshold.
  const base: PreviewRow = {
    code: 'entry',
    label:
      input.config.entryTrigger === 'breakout'
        ? 'Breakout level'
        : input.config.entryTrigger === 'impulse'
          ? 'Impulse level'
          : input.config.entryTrigger === 'maCluster'
            ? 'MA cluster top'
            : input.config.entryTrigger === 'exhaustion'
              ? 'Exhaustion level'
              : input.config.entryTrigger === 'obvLead' ||
                  input.config.entryTrigger === 'weekendGap'
                ? 'Last close'
                : input.config.entryTrigger === 'trendQuality'
                  ? 'Trend line'
                  : input.config.entryTrigger === 'deepDip'
                    ? 'Dip level'
                    : 'Entry band',
    tone: 'entry',
    price: bandStr,
    chartLine: true,
    ...(input.config.entryTrigger === 'deepDip' && flat
      ? { trigger: true as const, triggerWhen: 'below' as const }
      : {}),
  };
  const account = reviveAccount(input.account);
  // The caller's already-closed window, passed down rather than recomputed, so the risk cap sizes this row off exactly the closed window the stop and guard rows are built from.
  const budget = resolveEntryBudget(input.config, account, input.quoteAsset ?? '', {
    price: bandStr,
    candles,
  });
  if ('skip' in budget) return { ...base, skip: budget.skip };
  if (input.filters === undefined) return base;
  const sized = computeEntryQuantity(
    budget.budget,
    bandStr,
    input.filters,
    entryStopFloor(input.config, candles, bandStr),
  );
  return 'skip' in sized ? { ...base, skip: sized.skip } : { ...base, quantity: sized.quantity };
};

interface RawProtectiveStop {
  readonly enabled?: unknown;
  readonly mode?: unknown;
  readonly limitOffsetPercentage?: unknown;
  readonly onBandBlock?: unknown;
}

/**
 * Operator-facing line for a stop that rests as a trail because the profile ASKED for one, or null when no such order can be built and a priced stop is what will rest.
 *
 * The shared band-escape note cannot answer this case: it reports on a trail SUBSTITUTED for a band-refused priced stop, so it returns null whenever the band would have accepted that stop — the ordinary case for an order that was never priced to begin with. Only the reachability test differs, so this reimplements that and defers to the shared sentence for the wording, which is what keeps the two preview surfaces describing one resting order the same way.
 *
 * The distance quoted is the CONFIGURED retrace read back OUT of the basis-point delta, which is the FALLBACK arm of `desiredTrailDistance` rather than always the distance the resting order carries: an armed profit leg takes priority over it and the ATR mode replaces it. Neither is reconstructable here, because the preview is handed no resolved stop level and may describe a config with no position at all, so the sentence says which distance it is naming instead of quoting a number the exchange may never have been given. Reading it out of the delta is also why the null answer is the right fallback: a symbol publishing no usable `TRAILING_DELTA` bounds is exactly the case where the arm abandons the trail and prices the stop instead.
 *
 * @param config - The possibly unparsed momentum config supplying the configured retrace fraction.
 * @param trailing - The symbol's published trailing-delta bounds, or undefined when the preview carries no filters.
 * @returns The sentence naming the distance, or null when the priced stop is what the arm will rest.
 */
const primaryNativeTrailNote = (
  config: MomentumConfig,
  trailing: TrailingDeltaFilter | undefined,
): string | null => {
  const stopDistancePct = decOrNull(config.trailingStopPct);
  if (stopDistancePct === null) return null;
  const delta = nativeTrailingDelta({ stopDistancePct, filter: trailing });
  if (delta === null) return null;
  // Only when one of the two can actually win. With both off the configured retrace IS what the arm sends, and a caveat there would be noise on the ordinary config.
  const overridable =
    config.profitTrail?.enabled === true || config.atrTrailingStop?.enabled === true;
  return overridable
    ? `${nativeTrailDistanceSentence(delta)} That is the configured retrace: an armed profit leg or the ATR trail can resolve a tighter distance, and the resting order then carries that one instead.`
    : nativeTrailDistanceSentence(delta);
};

/**
 * The exit-section row for the exchange-resting protective stop, shaped like the order the arm would actually send: a sentence for a trailing order that has no fixed trigger, a priced row otherwise.
 *
 * @param input - The preview input; its config's `protectiveStop` block and the symbol's trailing-delta filter decide which form the order takes.
 * @param stopBase - The resolved stop trigger level, measured from the held position or, when flat, from the projected entry band; `null` when no level resolves.
 * @param flat - True when no position is held; the row then omits `chartLine` because no stop rests yet, so a chart line would read as a live stop on a position that does not exist.
 * @returns The row, or `null` when the protective stop is off, no stop level resolves, or the limit offset is unparseable or outside (0, 1).
 */
const buildProtectiveStopRow = (
  input: PreviewInput<MomentumConfig, MomentumState>,
  stopBase: Decimal | null,
  flat: boolean,
): PreviewRow | null => {
  const ps = (input.config as { protectiveStop?: RawProtectiveStop }).protectiveStop;
  if (ps?.enabled !== true) return null;
  if (stopBase === null) return null;

  // A profile in `native-trail` mode rests a trail on every tick, not only on a band refusal, and that order carries a quantity and a delta and nothing else. Drawn as a priced row it would put a fixed trigger and a limit price on the symbol screen and a line on the chart, none of which the resting order holds. Judged BEFORE the limit offset is read because a trail has no limit leg to offset: an unparseable offset must not suppress a row for an order that goes out regardless.
  if (ps.mode === 'native-trail') {
    const note = primaryNativeTrailNote(input.config, input.filters?.trailingDelta);
    // Null means no native order can be built, which is the same condition under which the arm falls back to pricing the stop — so the priced row below is then the honest one.
    if (note !== null) {
      return {
        code: 'protective-stop',
        label: 'Protective stop (exchange trail)',
        tone: 'stop',
        note,
      };
    }
  }

  // Default applied INSIDE the read, so only an absent key falls back. An
  // unparseable one reads as null here exactly as it does in the arm, which
  // returns no level at all: defaulting it would draw a row for a stop that
  // never goes out.
  const offset = decOrNull(ps.limitOffsetPercentage ?? DEFAULT_LIMIT_OFFSET);
  if (offset === null || offset.lte(0) || offset.gte(1)) return null;
  const limit = stopBase.mul(offset);

  // Under `native-trail` a stop the band refuses goes out as a trailing
  // STOP_LOSS, which has NO trigger price at all — the exchange derives one from
  // a high-water mark that starts at placement. Printing the configured level
  // would name a price nothing acts on, so the row carries a sentence instead.
  if (ps.onBandBlock === 'native-trail') {
    // The CONFIGURED distance, matching what the arm hands Binance — a distance
    // re-measured against the live price would print a percentage the resting
    // order does not carry. An unparseable one leaves the profit trail as the
    // only leg holding the stop, and no distance to hand Binance means no trail:
    // the row falls through to the priced level the arm will actually send,
    // exactly as it does when the symbol publishes no usable trailing bounds.
    const stopDistancePct = decOrNull(input.config.trailingStopPct);
    const note =
      stopDistancePct === null
        ? null
        : nativeTrailPreviewNote({
            stop: stopBase,
            limit,
            tick: decOrNull(input.filters?.tickSize),
            reference: input.currentPrice,
            stopDistancePct,
            band: input.filters?.percentPriceBySide,
            trailing: input.filters?.trailingDelta,
          });
    if (note !== null) {
      return {
        code: 'protective-stop',
        label: 'Protective stop (exchange trail)',
        tone: 'stop',
        note,
      };
    }
  }

  return {
    code: 'protective-stop',
    label: 'Protective stop',
    tone: 'stop',
    price: stopBase.toString(),
    limitPrice: limit.toString(),
    triggerWhen: 'below',
    // Same reason as the trail row: no resting stop exists while flat, so the level is panel-only.
    ...(flat ? {} : { chartLine: true as const }),
  };
};

const buildTrendRow = (config: MomentumConfig, candles: readonly Candle[]): PreviewRow | null => {
  const tf = (
    config as {
      trendFilter?: { enabled?: unknown; maType?: unknown; period?: unknown };
    }
  ).trendFilter;
  if (tf?.enabled !== true) return null;
  const period = coerceInt(tf.period, { min: 1, fallback: 200 });
  const line = movingAverage(tf.maType, candles, period);
  if (line === null) return null;
  return { code: 'trend', label: 'Trend line', tone: 'neutral', price: line.toString() };
};

/**
 * The overextension ceiling: baseline MA raised by `maxPercent`. An entry that
 * would cross while price sits above this line is skipped. Informational (no
 * chartLine, mirroring the trend row): a projected ceiling, not a managed order.
 * Null only when the guard is off or the window is too short for the baseline.
 * Uses the shared {@link extensionPeriod} / {@link extensionMaxPercent}
 * coercion, so the projected ceiling is exactly the one the tick enforces even
 * when the live worker passes an unparsed or malformed config.
 */
const buildExtensionRow = (
  config: MomentumConfig,
  candles: readonly Candle[],
): PreviewRow | null => {
  const ext = (
    config as {
      entryExtension?: {
        enabled?: unknown;
        maType?: unknown;
        period?: unknown;
        maxPercent?: unknown;
      };
    }
  ).entryExtension;
  if (ext?.enabled !== true) return null;
  const line = movingAverage(ext.maType, candles, extensionPeriod(ext.period));
  if (line === null) return null;
  const ceiling = line.mul(new Decimal(1).plus(extensionMaxPercent(ext.maxPercent)));
  return {
    code: 'overextended',
    label: 'Max entry extension',
    tone: 'neutral',
    price: ceiling.toString(),
  };
};

/** Momentum reads only the tick candle window; the preview needs no extra history. */
export const momentumPreviewDataNeeds = (
  _config: MomentumConfig,
): readonly { readonly interval: string; readonly frames: number }[] => [];
