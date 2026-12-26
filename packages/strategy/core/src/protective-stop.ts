import { isRestingSell } from '@app/contracts';
import { ceilToStep, Decimal, roundToStep, toFixedStep } from '@app/money';
import type {
  Candle,
  ConfigDiagnostic,
  MetricEntry,
  OpenOrder,
  PercentPriceBySideFilter,
  ProtectiveStopBandSettings,
  TickInput,
  TrailingDeltaFilter,
} from './contract.js';
import type { Decision } from './decision.js';
import { metric } from './emit.js';
import { sizableBase } from './balances.js';
import { finalise, minSellableHeldQuantity, type SizeFilters } from './sizing.js';

// `new Decimal` throws on malformed input; an unreadable order field must never
// crash a tick, so parse defensively and treat a failure as "unknown".
const safeDecimal = (value: string | undefined): Decimal | null => {
  if (value === undefined) return null;
  try {
    return new Decimal(value);
  } catch {
    return null;
  }
};

// Unfilled remainder used only by the reclaimable-base sum for our own resting stops. An unreadable fill count reads as zero fills here so a malformed fill count cannot discard base the bot may reclaim.
const unfilledQuantity = (order: OpenOrder): Decimal | null => {
  const orig = safeDecimal(order.origQty);
  return orig === null ? null : orig.minus(safeDecimal(order.executedQty) ?? new Decimal(0));
};

/**
 * Base-asset quantity the strategy's OWN resting protective stop still locks on
 * Binance — the unfilled remainder (`origQty - executedQty`) of every live SELL
 * carrying our deterministic `clientOrderId`. A PARTIALLY_FILLED stop has already
 * moved its executed base out of the wallet, so only the remainder is reclaimable.
 *
 * This is the quantity a stop-arm may credit back on top of the wallet's `free`:
 * our own resting stop is cancelled in the same batch that replaces it, so the
 * base it holds is ours to re-commit. Without the credit, `free` reads zero the
 * moment our stop rests and the arm cancels / re-places itself every tick.
 */
export const ownRestingSellBase = (
  openOrders: readonly OpenOrder[],
  ourClientOrderId: string,
  symbol: string,
): Decimal => {
  let sum = new Decimal(0);
  for (const order of openOrders) {
    if (
      order.symbol !== symbol ||
      order.clientOrderId !== ourClientOrderId ||
      !isRestingSell(order)
    ) {
      continue;
    }
    const remaining = unfilledQuantity(order);
    if (remaining !== null && remaining.gt(0)) sum = sum.add(remaining);
  }
  return sum;
};

/**
 * A resting SELL on this symbol that is NOT ours — an order left behind by a
 * deleted profile, adopted from Binance, or placed by hand. It locks base coins
 * whose release we do not control, which is why it matters: a stop sized past the
 * free balance is then unfundable no matter how often we re-send it.
 *
 * `isRestingSell` is the ONE predicate the api's adoption guard and the web's
 * adopt list also use — three copies is how one of them drifts and re-admits the
 * order the other two refuse.
 */
export const findForeignRestingSell = (
  openOrders: readonly OpenOrder[],
  ourClientOrderId: string,
  symbol: string,
): OpenOrder | undefined =>
  // Symbol-scoped by construction: a SELL on another pair locks a different base
  // asset and can neither fund nor starve this pair's stop.
  openOrders.find(
    (o) => o.symbol === symbol && isRestingSell(o) && o.clientOrderId !== ourClientOrderId,
  );

/**
 * Base actually available to arm a protective stop: `min(held, free + ownLocked)`.
 *
 * A foreign resting SELL shrinks `free` below the tracked position, so this is
 * what the exchange will really accept — sizing above it is a guaranteed -2010.
 * Sizing on the remainder still protects most of the position, which beats
 * protecting none of it.
 *
 * `free === undefined` means the wallet is UNREADABLE, not "zero free". Only
 * `freeBalance` produces that sentinel, and only when `!account.readable` (a cold
 * or malformed account-info); an asset merely absent from a readable snapshot is a
 * KNOWN zero and arrives here as `Decimal(0)`. Fail OPEN on the tracked quantity:
 * declining to protect an open position needs proof, and the executor's funding
 * pre-flight is the backstop for the one rejection this can cost.
 *
 * `ownLocked` must likewise be wallet-corroborated (see `sizableBase`) — crediting
 * a resting stop the wallet no longer backs arms an unfundable order.
 */
export const armableBaseQuantity = (
  held: Decimal,
  free: Decimal | undefined,
  ownLocked: Decimal,
): Decimal => (free === undefined ? held : Decimal.min(held, free.add(ownLocked)));

/**
 * Why an open position has no exchange-side protective stop, or none at the
 * level it should have. One vocabulary, so every strategy's refusal glosses the
 * same way. Declared as a value first so a strategy's attribution map can be
 * checked against the real vocabulary instead of a hand-copied list that silently
 * stops covering it.
 */
export const PROTECTIVE_STOP_BLOCKER_REASONS = [
  'base-locked-by-foreign-order',
  'base-below-exchange-minimum',
  'base-short-of-tracked-position',
  'price-outside-exchange-band',
  'resting-stop-short-of-position',
] as const;

export type ProtectiveStopBlockerReason = (typeof PROTECTIVE_STOP_BLOCKER_REASONS)[number];

/** A refusal record persisted on strategy state: `{ reason, detail }`, read by the api projection and the web gloss. */
export interface ProtectiveStopBlocker {
  readonly reason: ProtectiveStopBlockerReason;
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Classify a stop-arm refusal — i.e. why NOTHING could be armed after the
 * available base was sized through the exchange filters. Every branch produces a
 * blocker: an open position with no stop and no explanation is the silent failure
 * this exists to prevent, whether the base is held by a foreign order or the
 * wallet simply no longer backs the tracked position.
 *
 * `free` is the wallet's readable free base (an unreadable wallet never reaches
 * here — it fails open on the tracked quantity), `required` the fully-sized stop
 * quantity, `available` the base the arm could actually commit.
 */
export const classifyProtectiveStopRefusal = (params: {
  readonly symbol: string;
  readonly openOrders: readonly OpenOrder[];
  readonly ourClientOrderId: string;
  readonly free: Decimal;
  readonly required: string;
  readonly available: Decimal;
}): ProtectiveStopBlocker => {
  const { symbol, openOrders, ourClientOrderId, free, required, available } = params;
  const base = { symbol, required, free: free.toString(), available: available.toString() };
  const foreign = findForeignRestingSell(openOrders, ourClientOrderId, symbol);
  if (foreign !== undefined) {
    return {
      reason: 'base-locked-by-foreign-order',
      detail: {
        ...base,
        foreignClientOrderId: foreign.clientOrderId,
        foreignOrderId: foreign.orderId,
      },
    };
  }
  // Nobody to blame: the wallet holds less base than the bot thinks it does (reconciliation drift, an operator withdrawal, or coins locked by an order this profile did not place and cannot see). Split the two so the gloss can tell "there is nothing there" from "there is too little to trade".
  return available.lte(0)
    ? { reason: 'base-short-of-tracked-position', detail: base }
    : { reason: 'base-below-exchange-minimum', detail: base };
};

// A band multiplier or reference price is usable only when it parses to a
// positive finite number. Anything else means the band cannot be evaluated, and
// an unevaluable band must impose NO constraint: `0` would otherwise collapse
// the window to a point and refuse every stop on the symbol.
const positiveDecimal = (value: unknown): Decimal | null => {
  if (typeof value !== 'string') return null;
  const parsed = safeDecimal(value);
  return parsed !== null && parsed.isFinite() && parsed.gt(0) ? parsed : null;
};

/**
 * The deepest stop, as a fraction below the reference price, that Binance's
 * `PERCENT_PRICE_BY_SIDE` band still accepts for a stop whose limit leg sits at
 * `limitOffset × trigger`. Inverting `price ≥ ref × askMultiplierDown` on the
 * lower (limit) leg gives `1 − askMultiplierDown ÷ limitOffset`.
 *
 * `null` on every ambiguity — no band, a band that is not an object, an
 * unparseable multiplier, an unusable offset — and a null MUST read as "no
 * constraint", never as zero, or an unreadable band would refuse every stop.
 *
 * The single owner of that algebra. The tick-time refusal, the bind-time warning
 * and the operator gloss all quote this one number; a second derivation would
 * let two surfaces name two different maxima for the same symbol.
 */
export const maxStopDistancePct = (
  band: PercentPriceBySideFilter | null | undefined,
  limitOffset: Decimal,
): Decimal | null => {
  // Cast, not parsed: the cached symbol blob is revived with a bare `as`, so
  // this slot can hold any JSON value, `null` included.
  if (typeof band !== 'object' || band === null) return null;
  if (!limitOffset.isFinite() || limitOffset.lte(0)) return null;
  const down = positiveDecimal(band.askMultiplierDown);
  return down === null ? null : new Decimal(1).minus(down.div(limitOffset));
};

// Percent for an operator, not for a machine: two places is enough to compare
// against a stop-loss field and never renders in exponential notation.
const asPercent = (value: Decimal): string => `${value.mul(100).toDecimalPlaces(2).toString()}%`;

// What the profile will actually do when the exchange refuses the stop. Named
// with the same words the settings form uses, so the operator can find the knob.
const ON_BAND_BLOCK_CONSEQUENCE: Readonly<
  Record<ProtectiveStopBandSettings['onBandBlock'], string>
> = {
  notify:
    '"If Binance rejects the backup stop" is set to notify, so the bot will alert you and the position will sit with no resting stop behind it.',
  clamp:
    '"If Binance rejects the backup stop" is set to clamp, so the bot will raise the resting stop to the deepest level Binance accepts — closer to the market than you asked for.',
  'native-trail':
    '"If Binance rejects the backup stop" is set to native-trail, so the bot will rest a Binance trailing stop instead, which this price band does not apply to.',
};

// Once the maximum drops to the margin's own headroom the clamp escape has
// nothing to clamp to: `clampStopToExchangeFloor` returns the level untouched
// rather than rest a trigger that fires on contact, so the profile behaves
// exactly like `notify`.
// Promising the raise anyway is worse than the ordinary warning, because it tells
// the operator a fallback is covering them when none is.
const CLAMP_SPENT =
  '"If Binance rejects the backup stop" is set to clamp, but there is no level to clamp to while the limit price sits this far under the trigger, so the bot will alert you and the position will sit with no resting stop behind it.';

// The trail escape has its own way of being spent, and it is not the clamp's.
// `TRAILING_DELTA` bounds are published per symbol, so a distance outside them
// yields no delta, the arm falls through to the refusal, and nothing rests —
// while the ordinary sentence promises a trailing stop is covering the position.
// Same failure as the spent clamp: the escape the operator selected is the one
// that cannot run.
const NATIVE_TRAIL_UNAVAILABLE =
  '"If Binance rejects the backup stop" is set to native-trail, but this symbol will not accept a trailing stop at this distance, so the bot will alert you and the position will sit with no resting stop behind it.';

/**
 * The sentence for a selected escape that cannot run on this symbol, or `null`
 * when it can. Each escape is judged against the filter that governs it, never
 * against the other's, so neither can inherit the other's availability.
 */
const spentEscape = (
  settings: ProtectiveStopBandSettings,
  max: Decimal,
  trailing: TrailingDeltaFilter | null | undefined,
): string | null => {
  if (settings.onBandBlock === 'clamp' && max.lte(CLAMP_SPENT_AT_OR_BELOW)) return CLAMP_SPENT;
  if (
    settings.onBandBlock === 'native-trail' &&
    nativeTrailingDelta({ stopDistancePct: settings.stopDistancePct, filter: trailing }) === null
  ) {
    return NATIVE_TRAIL_UNAVAILABLE;
  }
  return null;
};

/**
 * The tick-time counterpart of {@link protectiveStopBandWarning}: one metric
 * entry when the price band moved this tick's stop off the configured one, empty
 * when it did not.
 *
 * Both `onBandBlock` escapes silently substitute something for the level the
 * operator set — a clamp rests the stop nearer the market, a native trail rests
 * a different ORDER TYPE with a market fill — and neither leaves a blocker
 * behind, because from the strategy's side nothing was refused. Without a series
 * of its own an operator has no way to learn their stop is not the one they
 * configured, on any symbol, for as long as the band binds.
 *
 * One name across strategies, distinguished by the drained `strategy` label, so
 * an alert rule covers every profile rather than one per plugin. Only `symbol`
 * and `reason` are carried: the metrics sink drops every other tag.
 *
 * The two causes are mutually exclusive by construction — a clamp is applied
 * only under `onBandBlock: 'clamp'` and a trail only under `'native-trail'` —
 * so this never has to rank them.
 *
 * EVENT semantics, and every caller owes them: emit only on a tick that actually
 * sends the adjusted order, never on every tick spent holding one. A caller that
 * emits per held tick makes this name mean two things at once, so summing it
 * across strategies means nothing and a `rate(...) > 0` rule reads a settled,
 * still-clamped stop as resolved. "Is this stop clamped right now" is a state
 * question and belongs on the operator surfaces, not on a counter.
 */
export const protectiveStopBandAdjustment = (params: {
  readonly symbol: string;
  readonly floorClamped: boolean;
  readonly nativeTrailed: boolean;
}): MetricEntry[] => {
  const { symbol, floorClamped, nativeTrailed } = params;
  const reason = nativeTrailed ? 'native-trail' : floorClamped ? 'floor-clamped' : null;
  return reason === null ? [] : [metric('protective_stop_band_adjusted', { symbol, reason })];
};

/**
 * Advisory warning for a stop the symbol's price band cannot hold, for a caller
 * that has the config and the filters but no position yet — a symbol bind, a
 * settings save. Names the achievable maximum and what the profile will do
 * instead, so the operator can widen the stop or switch the fallback knowingly.
 *
 * Never a `block`: a stop deeper than the band is a legitimate choice, and under
 * `native-trail` it works exactly as configured. Rejecting the bind would refuse
 * a working setup.
 *
 * `null` — fail OPEN — whenever the profile rests no stop or the band imposes no
 * readable constraint. A symbol that publishes no band must bind unimpeded.
 *
 * Takes the `TRAILING_DELTA` filter alongside the band because neither escape
 * can be promised without the filter that governs it: the band decides whether
 * the priced stop is refused at all, and the trailing bounds decide whether the
 * trail the operator picked can carry this distance on this symbol.
 */
export const protectiveStopBandWarning = (params: {
  readonly settings: ProtectiveStopBandSettings | null;
  readonly band: PercentPriceBySideFilter | null | undefined;
  readonly trailing: TrailingDeltaFilter | null | undefined;
}): ConfigDiagnostic | null => {
  const { settings, band, trailing } = params;
  if (settings === null) return null;
  const max = maxStopDistancePct(band, settings.limitOffsetPct);
  if (max === null || settings.stopDistancePct.lte(max)) return null;
  // A non-positive maximum is the config-shaped case: the limit offset is at or
  // under the band's floor multiplier, so no stop distance at all is placeable
  // and quoting "no deeper than -0.5%" would read as a target to aim at.
  const ceiling = max.gt(0)
    ? `accepts a resting stop no deeper than ${asPercent(max)} below the market`
    : 'accepts no resting stop at all while the limit price sits this far under the trigger';
  const consequence =
    spentEscape(settings, max, trailing) ?? ON_BAND_BLOCK_CONSEQUENCE[settings.onBandBlock];
  return {
    level: 'warn',
    code: 'stop-outside-exchange-band',
    message: `This backup stop sits ${asPercent(settings.stopDistancePct)} below the market, but Binance's price band for this symbol ${ceiling}. ${consequence}`,
    path: [...settings.path],
  };
};

/**
 * Whether Binance's `PERCENT_PRICE_BY_SIDE` band makes this stop unplaceable,
 * as a blocker, or `null` when it is placeable or the band is unknown.
 *
 * Judged on BOTH legs of the order. The exchange bands the trigger as well as
 * the limit: a SELL `STOP_LOSS` carrying only a `stopPrice` outside the window
 * is refused `-1013 Filter failure: PERCENT_PRICE_BY_SIDE`, and so is a
 * `STOP_LOSS_LIMIT` whose `stopPrice` sits outside while its `price` sits
 * inside. That is measured behaviour, not a reading of which fields the filter
 * definition names. Because `stopPrice > price` on every protective stop, only
 * the limit can breach the floor and only the trigger can breach the ceiling —
 * so judging the limit alone left the entire ceiling side unguarded, passing an
 * order whose cancel half lands and whose replacement half cannot.
 *
 * `reference` is the price the caller already holds for this tick, NOT Binance's
 * own reference: for `avgPriceMins > 0` the exchange bands against a volume
 * weighted average over that window. The two drift apart in a fast market, in
 * opposite directions with opposite costs. Spot above the average overstates the
 * floor, so a placeable stop is deferred one tick and nothing resting is touched.
 * Spot below it understates the floor, so an order goes out and comes back -1013,
 * which is what already happens today. Neither direction cancels protection that
 * the exchange would have let us replace.
 *
 * Fails OPEN on every ambiguity — no band published, a band that is not an
 * object, an unparseable multiplier, an unreadable reference price. Refusing to
 * protect an open position needs proof. Each bound is judged on its own, so an
 * unreadable ceiling cannot disable the floor, which is the bound a protective
 * stop actually breaches.
 *
 * `terminal` marks the config-shaped case: an armable stop needs
 * `stop × offset ≥ ref × askMultiplierDown` while the trigger sits at or below
 * the reference, so `offset > askMultiplierDown` is necessary. When the ratio is
 * at or under the floor multiplier NO price movement can ever arm the stop and
 * the operator must widen the offset, which is the opposite of the advice the
 * ordinary case deserves. Read off the price ratio alone, so it holds for any
 * plugin's level formula, and only ever from a FLOOR breach: a ceiling breach is
 * transient by nature and raising the offset would push the price further into it.
 */
export const percentPriceBySideRefusal = (params: {
  readonly symbol: string;
  readonly reference: string;
  readonly band: PercentPriceBySideFilter | null | undefined;
  readonly desired: DesiredProtectiveStop;
  /** Whether the position is still covered by a working stop, so a refusal is not a naked position. */
  readonly guarded: boolean;
}): ProtectiveStopBlocker | null => {
  const { symbol, reference, band, desired, guarded } = params;
  // Cast, not parsed: the cached symbol blob is revived with `JSON.parse(...) as
  // SymbolInfo`, so this slot can hold any JSON value. A `null` in particular
  // would throw on the first property read, and a throw inside the pure tick
  // dead-letters the symbol every pass, leaving the position wholly unmanaged.
  if (typeof band !== 'object' || band === null) return null;

  const ref = positiveDecimal(reference);
  const stopPrice = positiveDecimal(desired.stopPrice);
  const price = positiveDecimal(desired.price);
  if (ref === null || stopPrice === null || price === null) return null;

  const down = positiveDecimal(band.askMultiplierDown);
  const up = positiveDecimal(band.askMultiplierUp);
  const floor = down === null ? null : ref.mul(down);
  const ceiling = up === null ? null : ref.mul(up);
  const belowFloor = floor !== null && price.lt(floor);
  // Both legs are banded, but they can only ever breach opposite ends: the limit
  // is the lower leg, so the floor is its alone, and the ceiling is the trigger's
  // alone. Testing the trigger against the floor as well would add nothing and
  // testing the limit against the ceiling costs nothing.
  const aboveCeiling = ceiling !== null && (stopPrice.gt(ceiling) || price.gt(ceiling));
  if (!belowFloor && !aboveCeiling) return null;

  const ratio = price.div(stopPrice);
  // The floor breach restated as the stop DISTANCE the operator is choosing:
  // `price < ref × down` is exactly `requiredStopDistancePct > maxDistance`.
  // Derived once so the worker alert and the web gloss quote the same two
  // numbers instead of each re-deriving the algebra from the raw multipliers.
  const maxDistance = maxStopDistancePct(band, ratio);
  const requiredStopDistancePct = new Decimal(1).minus(stopPrice.div(ref));
  return {
    reason: 'price-outside-exchange-band',
    detail: {
      symbol,
      stopPrice: desired.stopPrice,
      price: desired.price,
      reference,
      // `toFixed` never switches to exponential notation, which `toString` does
      // below 1e-7: the operator is asked to compare this against a real price.
      floor: floor === null ? null : floor.toFixed(),
      ceiling: ceiling === null ? null : ceiling.toFixed(),
      askMultiplierDown: band.askMultiplierDown,
      askMultiplierUp: band.askMultiplierUp,
      avgPriceMins: band.avgPriceMins,
      limitOffsetRatio: ratio.toDecimalPlaces(6).toString(),
      maxStopDistancePct: maxDistance === null ? null : maxDistance.toDecimalPlaces(6).toString(),
      requiredStopDistancePct: requiredStopDistancePct.toDecimalPlaces(6).toString(),
      terminal: belowFloor && down !== null && ratio.lte(down),
      // Which bound was actually breached, so the gloss never quotes a floor at
      // an operator whose stop is priced too HIGH. One price cannot breach both
      // unless the band itself is inverted, where the floor is the safer read.
      bound: belowFloor ? 'floor' : 'ceiling',
      guarded,
    },
  };
};

// Residual slack on top of {@link exchangeBandReference}, which already covers the exchange's average price whenever the 1m candles span its window. What is left to absorb is what those candles cannot see: a tick-sampling gap, a missing candle, and a price grid that floors the trigger by a tick. 1% is far above each. Accepted cost: after a fast fall, until the earlier high leaves the window, the clamped stop sits nearer the market than the exchange strictly requires.
const EXCHANGE_FLOOR_MARGIN = new Decimal('1.01');

// The maximum stop distance at which the clamp still has somewhere to raise to.
// `clampStopToExchangeFloor` declines once the margin-lifted floor reaches the
// reference, and `floor / ref` is `(1 - maxStopDistancePct) x EXCHANGE_FLOOR_MARGIN`,
// so the clamp goes inert a hair BEFORE the maximum reaches zero. Derived from
// the margin the clamp actually applies, so one constant governs both the
// behaviour and the sentence describing it.
const CLAMP_SPENT_AT_OR_BELOW = new Decimal(1).minus(new Decimal(1).div(EXCHANGE_FLOOR_MARGIN));

/**
 * The exchange facts a stop-level resolver needs to apply the floor clamp: the
 * reference price the caller already holds and the symbol's published band.
 * Both nullable — a preview may carry neither and a symbol may publish no band —
 * which reads as "do not clamp", never as "clamp to zero".
 *
 * `lastPrice` is the last trade, set when `reference` was raised above it (see {@link exchangeBandReference}) so the clamp can refuse a floor that would sit at or above the market. Absent or null means `reference` is itself the last trade.
 *
 * `tick` is the symbol's price step, so the clamp can land both order legs on the grid from above. Absent or null leaves the clamped level off the grid, where the arm's rounding down gives part of the safety margin back.
 */
export interface StopBandContext {
  readonly reference: string | null;
  readonly lastPrice?: string | null;
  readonly tick?: string | null | undefined;
  readonly band: PercentPriceBySideFilter | null | undefined;
}

/**
 * The reference price to hand {@link clampStopToExchangeFloor}: the larger of the last trade and the highest price traded inside the window Binance's band average still covers.
 *
 * Without its own reference price for the symbol, Binance bands against the AVERAGE price of the last `avgPriceMins` minutes, and an average cannot exceed the highest price traded in its window. During a fast fall the average sits well above the last trade, so a floor measured from the last trade lands under the real one and the exchange refuses the stop. A dip-buying entry happens exactly there.
 *
 * Binance recomputes that average only when a trade prints, so through a quiet stretch it keeps the value of the window that ended at the last trade. The window is therefore anchored at the newest candle that traded, not at the clock: on a thin pair a clock window slides past the older, higher trades the standing average still holds, and the stop is refused until the next trade. The anchor is that candle's open because the trade time inside it is unknown, which widens the window by under a minute, toward the safe side.
 *
 * `currentPrice` unchanged on every ambiguity: no band, a band that is not an object, an unusable `avgPriceMins`, an unparseable `currentPrice`, or no candle inside the window. A candle whose `high` is not a positive finite number is skipped. When no supplied candle traded the anchor is unknown, so every candle counts.
 *
 * @param params.currentPrice - The last trade price, the floor the result never drops below.
 * @param params.minuteCandles - 1m candles, oldest first, forming one included; `high`, `openTimeMs`, `closeTimeMs` and `volume` are read, and a candle with no positive `volume` printed no trade.
 * @param params.band - The symbol's published band, read for `avgPriceMins` only.
 * @returns A decimal string, never below `currentPrice`.
 */
export const exchangeBandReference = (params: {
  readonly currentPrice: string;
  readonly minuteCandles: readonly Candle[];
  readonly band: PercentPriceBySideFilter | null | undefined;
}): string => {
  const { currentPrice, minuteCandles, band } = params;
  if (typeof band !== 'object' || band === null) return currentPrice;
  const current = positiveDecimal(currentPrice);
  const mins = band.avgPriceMins;
  if (current === null || typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0) {
    return currentPrice;
  }
  let cutoff: number | null = null;
  let highest = current;
  // Every held tick runs this over up to 999 candles, so walk back from the newest and stop at the window's edge instead of parsing them all.
  for (let i = minuteCandles.length - 1; i >= 0; i -= 1) {
    const candle = minuteCandles[i]!;
    if (cutoff === null && positiveDecimal(candle.volume) !== null) {
      cutoff = candle.openTimeMs - mins * 60_000;
    }
    if (cutoff !== null && candle.closeTimeMs <= cutoff) break;
    const high = positiveDecimal(candle.high);
    if (high !== null && high.gt(highest)) highest = high;
  }
  return highest.eq(current) ? currentPrice : highest.toFixed();
};

/**
 * Raise a stop trigger to the lowest level Binance's `PERCENT_PRICE_BY_SIDE`
 * band would still accept, or return it unchanged.
 *
 * Both legs are banded and the LOWER one binds, so an acceptable stop needs
 * `stop × limitOffset >= reference × askMultiplierDown`. Inverting that gives
 * the trigger floor, which {@link EXCHANGE_FLOOR_MARGIN} then lifts a little higher.
 * The caller should pass {@link exchangeBandReference} as `reference` on a live
 * tick, because the exchange bands against its average price, not the last trade.
 *
 * Identity on every ambiguity — no band, a band that is not an object, an
 * unparseable multiplier or reference, an unusable offset, no stop to raise, a
 * stop already at or above the floor. Identity ALSO when the floor is not
 * strictly below the reference: that is the config-shaped case where no price
 * movement can arm the stop, and a trigger resting at or above the market fires
 * on contact, which is a market sell wearing a stop's name.
 *
 * Identity ALSO when a parseable `lastPrice` is at or below the floor, for the same reason measured against the real market: `reference` may have been raised above the last trade, and a trigger at or above the last trade fires on contact. When the fall inside the exchange's averaging window is deeper than the band allows, no placeable stop exists below the market, so the level is left alone and the exchange refuses the order until its average catches down, as it did before the reference was raised.
 *
 * Tightening protection is the accepted cost. A clamped stop sits nearer the
 * market than the operator asked for, which is the tradeoff of having a resting
 * order at all versus having none.
 *
 * With a `tick`, the clamped trigger is the lowest ON-GRID price whose rounded-down limit leg still clears the margin-lifted floor. Every arm rounds the trigger down to the grid and then the limit down again, and on a coarse grid (one step near 0.5% of price) those two steps hand back most of the 1% margin, so the exchange refuses the order the moment its average moves a fraction above the reference. When that on-grid price would reach the market, the level is left off the grid and the arm rounds it down, giving up some or all of the margin. The exchange may then refuse it, which leaves the position no worse off than standing aside.
 *
 * The returned stop tracks the caller's nullability: a resolver that already
 * holds a level gets a non-null one back, so it needs no unreachable fallback
 * branch to satisfy the type.
 *
 * @param params - `stop` is the trigger the config asks for and `limitOffset` the fraction of it the limit leg is priced at. `reference`, `band`, `lastPrice` and `tick` are the {@link StopBandContext} fields.
 * @returns The trigger to use, and whether it was raised. `clamped` false always comes with the `stop` that was passed in.
 */
export const clampStopToExchangeFloor = <TStop extends Decimal | null>(params: {
  readonly stop: TStop;
  readonly reference: string;
  readonly band: PercentPriceBySideFilter | null | undefined;
  readonly limitOffset: Decimal;
  readonly lastPrice?: string | null | undefined;
  readonly tick?: string | null | undefined;
}): { readonly stop: TStop | Decimal; readonly clamped: boolean } => {
  const { stop, reference, band, limitOffset, lastPrice, tick } = params;
  const identity = { stop, clamped: false };
  if (stop === null) return identity;
  // Cast, not parsed, exactly as in `percentPriceBySideRefusal`: the cached
  // symbol blob can hold any JSON value in this slot.
  if (typeof band !== 'object' || band === null) return identity;
  if (!limitOffset.isFinite() || limitOffset.lte(0)) return identity;

  const ref = positiveDecimal(reference);
  const down = positiveDecimal(band.askMultiplierDown);
  if (ref === null || down === null) return identity;

  const limitFloor = ref.mul(down).mul(EXCHANGE_FLOOR_MARGIN);
  const step = positiveDecimal(tick);
  const last = positiveDecimal(lastPrice);
  const market = last === null ? ref : Decimal.min(ref, last);
  const offGrid = limitFloor.div(limitOffset);
  // Rounding UP twice keeps the whole margin: the limit floor lands on the grid, then the trigger does, so the arm's round-down of `trigger x offset` cannot fall back under it.
  const onGrid =
    step === null ? offGrid : ceilToStep(ceilToStep(limitFloor, step).div(limitOffset), step);
  // On a coarse grid that rounding can reach the market. Fall back to the level the arm rounds down: that can use up the margin and be refused, but where it clears the band the position gets a stop instead of none.
  const floor = onGrid.lt(market) ? onGrid : offGrid;
  if (!floor.lt(market) || stop.gte(floor)) return identity;
  return { stop: floor, clamped: true };
};

// A trailing delta is a whole number of basis points: 10000 = 100%.
const BIPS_PER_UNIT = new Decimal(10_000);

/**
 * What an exchange-native trailing protective stop is placed with: a size and a
 * trailing distance. No trigger and no limit — Binance derives the trigger from
 * the high-water mark it tracks itself, which is precisely why this order type
 * escapes the `PERCENT_PRICE_BY_SIDE` band that refuses a priced stop.
 */
export interface DesiredNativeTrailingStop {
  readonly quantity: string;
  readonly trailingDelta: number;
}

/**
 * The `trailingDelta` (basis points) for the operator's CONFIGURED stop distance,
 * or null when the symbol will not accept that distance.
 *
 * Derived from the config fraction, never from `1 − stop / currentPrice`. The
 * exchange already measures the trail from its own high-water mark, so feeding it
 * a distance measured from the live price double-counts: the delta would then
 * differ every time price moved, and since the re-arm test compares deltas, the
 * stop would be cancelled and re-placed on a fraction of a percent of drift.
 * Every replacement restarts Binance's high-water mark, so that churn does not
 * merely cost order weight — it destroys the very tracking the trail exists for.
 *
 * Null on every ambiguity, exactly as {@link clampStopToExchangeFloor} is
 * identity on every ambiguity: no `TRAILING_DELTA` filter published, a filter
 * that is not an object, non-integer bounds, a distance outside `(0, 1)`, or a
 * distance outside the symbol's own bounds. The caller falls back to the ordinary
 * refusal, which is the honest outcome — a delta the exchange rejects would
 * otherwise be sent as an order the operator never asked for while reporting no
 * problem.
 *
 * Only the `Below` bounds are consulted: a SELL stop-loss trails DOWN from the
 * high-water mark, so the `Above` pair governs a different order entirely.
 */
export const nativeTrailingDelta = (params: {
  readonly stopDistancePct: Decimal;
  readonly filter: TrailingDeltaFilter | null | undefined;
}): number | null => {
  const { stopDistancePct, filter } = params;
  // Cast, not parsed, as everywhere else that reads the cached symbol blob.
  if (typeof filter !== 'object' || filter === null) return null;
  const { minTrailingBelowDelta: min, maxTrailingBelowDelta: max } = filter;
  if (!Number.isInteger(min) || !Number.isInteger(max)) return null;

  // A distance at or above 1 puts the trigger at or below zero, and one at or
  // below 0 is not a stop. Both read as "no usable delta" rather than clamping,
  // so a nonsense config falls back to the refusal instead of resting an order
  // nobody asked for.
  if (!stopDistancePct.isFinite() || stopDistancePct.lte(0) || stopDistancePct.gte(1)) return null;

  const bips = stopDistancePct.mul(BIPS_PER_UNIT).toDecimalPlaces(0).toNumber();
  return bips >= min && bips <= max ? bips : null;
};

/**
 * Operator-facing line for a protective stop that will rest as an exchange-native
 * trail, or null when the ordinary PRICED stop is what will actually rest.
 *
 * A preview row exists to name the level the tick acts on, and a native trailing
 * stop HAS no such level: Binance derives the trigger from a high-water mark that
 * begins at placement and moves on its own. Quoting the configured price would
 * print a number nothing ever acts on, and quoting it as a `trigger` row would
 * make the drift gate compare a static level against a moving one, which fails
 * the moment price advances. So the caller drops the price and shows this
 * instead.
 *
 * Null on the same terms the arm falls back on: the band accepts the priced stop,
 * the breach is the ceiling rather than the floor, or no usable delta could be
 * derived. The percentage quoted is read back OUT of the delta, so the sentence
 * cannot claim a distance the order does not carry.
 *
 * Takes the symbol's tick size because the arm judges the band against
 * tick-rounded legs, and rounding moves the limit leg across the floor on the
 * tick where the market sits on the boundary. Unrounded here, the two would
 * disagree exactly there — the arm resting a trail while this row printed a
 * fixed trigger price, which is the disagreement the drift gate exists to catch.
 * Null tick means the symbol published no step to round to, so both sides judge
 * the raw prices and still agree.
 */
/**
 * The single sentence any preview surface uses to describe a resting exchange trail, so the two places that draw one cannot describe the same order differently.
 *
 * A profile reaches a trail by two routes that no shared predicate can cover: the band refusing a priced stop, and the operator selecting the mode outright. Each route owns its own reachability test, but the order they end up resting is identical, so the description belongs here rather than being restated at each call site where an edit would touch only one screen.
 *
 * @param delta - The basis-point trailing delta the order will actually carry, read back out of the exchange bounds so the sentence cannot quote a distance Binance was never given.
 * @returns The operator-facing sentence naming the distance and the market sale.
 */
export const nativeTrailDistanceSentence = (delta: number): string =>
  `No fixed trigger price — Binance trails this stop ${new Decimal(delta).div(100).toString()}% below the highest price seen since it was placed, then sells at market.`;

export const nativeTrailPreviewNote = (params: {
  readonly stop: Decimal;
  readonly limit: Decimal;
  readonly tick: Decimal | null;
  readonly reference: string | null;
  readonly stopDistancePct: Decimal;
  readonly band: PercentPriceBySideFilter | null | undefined;
  readonly trailing: TrailingDeltaFilter | null | undefined;
}): string | null => {
  const { stop, limit, tick, reference, stopDistancePct, band, trailing } = params;
  if (reference === null) return null;
  const onGrid = (value: Decimal): string =>
    tick === null ? value.toString() : toFixedStep(value, tick);
  const refused = percentPriceBySideRefusal({
    symbol: '',
    reference,
    band,
    desired: { stopPrice: onGrid(stop), price: onGrid(limit), quantity: '0' },
    guarded: false,
  });
  if (refused === null) return null;
  // Same bound the arm restricts the escape to. A ceiling breach falls through to
  // the refusal there and rests nothing, so printing the trail sentence on one
  // would promise the operator an order Binance is never asked for.
  if (refused.detail['bound'] !== 'floor') return null;
  const delta = nativeTrailingDelta({ stopDistancePct, filter: trailing });
  if (delta === null) return null;
  return nativeTrailDistanceSentence(delta);
};

// Re-place the resting stop only when the recomputed trigger has moved by at
// least this fraction of itself (0.1%). Without the band a sub-tick wobble in
// the entry price / high-water mark would cancel + re-place every tick, churning
// exchange weight for no protection change. The DEFAULT: a plugin whose trail
// advances intraday may widen it to bound how many orders that costs.
const MIN_STOP_DRIFT = new Decimal('0.001');

// Same idea for the sized quantity (1%). A resting stop armed while a foreign
// order held part of the base protects only that partial quantity; once the lock
// clears, nothing else would ever resize it and the position stays permanently
// under-protected. The band is a whole percent — wide enough that a one-step
// rounding wobble in the free balance cannot churn the order, narrow enough that
// a materially undersized stop is always corrected.
const MIN_QTY_DRIFT = new Decimal('0.01');

// A floor-clamped level is pinned to the exchange floor, which is a fraction of
// the CURRENT price — so it moves whenever the market does, and the 0.1% default
// re-places the resting stop on almost every tick for as long as the band binds.
// A whole percent is the smallest band that makes that quiet, and it costs
// nothing: the clamped level never sinks below the configured stop, so the only
// thing a wider band delays is the floating portion following the market down.
const CLAMPED_STOP_DRIFT = new Decimal('0.01');

/**
 * The re-arm drift band for a stop the exchange floor is holding up, given
 * whatever band the plugin would otherwise use (`null` = the shared default).
 *
 * Always the wider of the two. A plugin that deliberately set a wider band did
 * so to bound its own order rate, and the clamp is a reason to send fewer
 * orders, never more.
 */
export const clampedStopDrift = (operatorBand: Decimal | null): Decimal =>
  operatorBand === null ? CLAMPED_STOP_DRIFT : Decimal.max(operatorBand, CLAMPED_STOP_DRIFT);

/**
 * Whether a resting protective stop (matched by OUR clientOrderId, so it is our live order placed with the trigger we chose) must be replaced to match `desired`. True on a material move in EITHER the trigger price or the sized quantity because comparing only the price leaves a partially-sized stop un-resized forever.
 *
 * A resting order whose `stopPrice` or `origQty` reads back unparseable is LEFT
 * in place: some Binance open-orders snapshots return an empty stopPrice for a
 * resting STOP_LOSS_LIMIT, and treating that as "drifted" re-places an identical
 * stop every tick — a cancel/replace storm that never converges. A genuinely
 * stale stop is retracted by the position-close path, not re-armed per tick.
 *
 * The one exception is a resting order that carries a `trailingDelta` when the
 * caller wants a priced stop: that is a wrong order type rather than a stale
 * price, and it is re-armed unconditionally.
 *
 * `desiredTrailingDelta` switches the test to the exchange-native trailing stop,
 * which has no trigger to compare: the exchange owns the high-water mark and
 * moves the trigger with it. The ONLY thing that can drift is the configured
 * distance, and re-arming on anything else is actively harmful — a cancel and
 * replace restarts the trail from the current price, throwing away every bit of
 * high-water mark the resting order had accumulated.
 */
export const protectiveStopNeedsRearm = (
  resting: OpenOrder,
  desiredStopPrice: string,
  desiredQuantity: string,
  minStopDrift: Decimal = MIN_STOP_DRIFT,
  desiredTrailingDelta?: number,
): boolean => {
  if (desiredTrailingDelta !== undefined) {
    // A trail carries no trigger to drift, so distance replaces the price test —
    // but only that test. The SIZE of a trailing stop drifts exactly as a priced
    // one does, and the quantity band below is the only thing that ever corrects
    // an undersized stop.
    if (resting.trailingDelta !== desiredTrailingDelta) return true;
  } else if (resting.trailingDelta !== undefined) {
    // A trail is resting and the caller no longer wants one. That is a wrong
    // ORDER TYPE, not a drifted trigger, and no price comparison can detect it:
    // a trailing order reports no `stopPrice`, so the priced branch below reads
    // it as unparseable and leaves it alone — forever, silently, because the arm
    // reports no blocker either.
    return true;
  } else {
    const restingStop = safeDecimal(resting.stopPrice);
    if (restingStop === null) return false;
    const desiredStop = new Decimal(desiredStopPrice);
    if (restingStop.minus(desiredStop).abs().gte(desiredStop.mul(minStopDrift))) return true;
  }

  const orig = safeDecimal(resting.origQty);
  if (orig === null) return false;
  const restingQty = orig.minus(safeDecimal(resting.executedQty) ?? new Decimal(0));
  const desiredQty = new Decimal(desiredQuantity);
  return restingQty.minus(desiredQty).abs().gte(desiredQty.mul(MIN_QTY_DRIFT));
};

/**
 * The resting exchange-side protective stop for this (profile, symbol), or
 * undefined. Matched by the plugin's deterministic clientOrderId — passed in
 * because each strategy's scheme differs — and the canonical {@link isRestingSell}
 * denylist: any status the contract does not treat as off-book still locks base
 * (notably PENDING_CANCEL, a cancel in flight, and any status Binance adds later),
 * so it must not be missed and suppress a re-arm.
 */
export const findRestingProtectiveStop = (
  openOrders: readonly OpenOrder[],
  ourClientOrderId: string,
): OpenOrder | undefined =>
  openOrders.find((o) => o.clientOrderId === ourClientOrderId && isRestingSell(o));

// Statuses under which a stop is actually working on the book. An ALLOWLIST,
// deliberately narrower than the denylist above: that one answers "do these
// coins still count as locked?" and must fail CLOSED, so it reports a
// PENDING_CANCEL — a cancel already in flight — and every status Binance adds
// later as resting. The question here is the opposite-facing "is this position
// still covered?", where that same answer fails OPEN.
const GUARDING_STATUSES = new Set(['NEW', 'PARTIALLY_FILLED']);

/**
 * Whether `resting` still covers the position the strategy wants protected: it is
 * working on the book AND its unfilled remainder is not materially short of the
 * desired size. Existence alone is not coverage — a stop sized while a foreign
 * order held most of the base guards a fraction of the position, and calling that
 * guarded downgrades a naked position to a warning the operator can dismiss.
 *
 * One-sided, on the same 1% tolerance the re-arm test uses: anything reported as
 * covering is at least the desired size, so it is never re-armed for being too
 * small. An OVERSIZED resting stop still counts as covering even though its size
 * difference does trigger a re-arm — more coverage than asked for is coverage.
 * Anything unreadable reads as NOT covering: the claim is that the operator may
 * ignore an alert, and that needs proof.
 */
export const stillGuarding = (resting: OpenOrder | undefined, desiredQuantity: string): boolean => {
  if (resting === undefined || !GUARDING_STATUSES.has(resting.status.toUpperCase())) return false;
  const orig = safeDecimal(resting.origQty);
  const desired = safeDecimal(desiredQuantity);
  // An unreadable fill count is NOT read as zero fills here, unlike the sizing
  // helpers above: overstating the remainder would claim coverage the position
  // may not have.
  const executed = safeDecimal(resting.executedQty);
  if (orig === null || desired === null || executed === null || !desired.gt(0)) return false;
  const remaining = orig.minus(executed);
  return remaining.gte(desired.mul(new Decimal(1).minus(MIN_QTY_DRIFT)));
};

/** Stop trigger + limit price, sized to `quantity`, for the resting STOP_LOSS_LIMIT SELL. */
export interface DesiredProtectiveStop {
  readonly stopPrice: string;
  readonly price: string;
  readonly quantity: string;
}

/**
 * The stop level plus the tracked position and filters the sizing needs. A
 * plugin computes it (the level formula is the one genuine per-strategy seam),
 * or null when there is nothing to protect (flat / no tracked quantity), no stop
 * is configured, or an input does not parse.
 */
export interface ProtectiveStopLevel {
  readonly stop: Decimal;
  /** The resting order's limit leg, and therefore the price its exchange minimums are judged at: Binance measures NOTIONAL against the order's own `price`, so a level whose limit is not the price that will rest sizes orders the exchange refuses. Not cosmetic, and not optional. */
  readonly limit: Decimal;
  readonly held: Decimal;
  readonly filters: SizeFilters;
  readonly tick: Decimal;
}

/**
 * The outcome of one arm evaluation: what to do, and — when nothing can be armed
 * — why, in the operator's language. The blocker is state the tick persists so
 * the dashboard can say "your stop is not armed, and here is what is holding it".
 * One shape across strategies, so a single api projection and web gloss read them
 * all; each plugin's `protectiveStopBlocker` state field is exactly this nullable
 * {@link ProtectiveStopBlocker}, so the blocker assigns straight into nextState.
 */
export interface ProtectiveStopArm {
  readonly decisions: Decision[];
  readonly blocker: ProtectiveStopBlocker | null;
}

/**
 * The per-strategy seams the shared arm consumes. The two plugins differ ONLY in how they compute the level, where they source reclaimable own-locked base, how they build the place/cancel/replace decisions, and their clientOrderId scheme; everything downstream — full/partial sizing, the foreign-lock refusal, and the re-arm drift band — is identical and lives in {@link evaluateProtectiveStopArm}.
 */
export interface ProtectiveStopArmParams<C, S, B extends Readonly<Record<string, unknown>>> {
  readonly input: TickInput<C, S, B>;
  readonly enabled: boolean;
  readonly level: ProtectiveStopLevel | null;
  readonly reclaimableBase: Decimal;
  readonly ourClientOrderId: string;
  /**
   * `rearm` is true when a stop of ours is already resting and this successor only re-prices it. It exists so a plugin can mark the replacement `deferrable`: shedding the atomic request leaves the old stop live, so skipping it costs a stale trigger, not protection. A FIRST arm is never deferrable because nothing is resting behind it.
   */
  readonly buildPlace: (desired: DesiredProtectiveStop, rearm: boolean) => Decision;
  readonly buildCancel: (resting: OpenOrder) => Decision;
  /** Builds one atomic cancel-replace request around the exact successor produced by `buildPlace` or `nativeTrail.build`, preserving the old stop while the exchange performs the replacement. */
  readonly buildReplace: (resting: OpenOrder, place: Decision) => Decision;
  /** Native-trail inputs derived by the strategy for its primary protective-stop mode. Absent unless the strategy selected native mode and could derive a distance. */
  readonly primaryTrail?: {
    /** The configured trailing distance used to derive the desired native stop. */
    readonly desiredDistancePct: Decimal;
    /** The current mark price used to evaluate the trailing stop. */
    readonly markPrice: Decimal;
    /** Our reconstruction of the highest mark price or 1m-candle high seen since the resting order was placed, not a value Binance reports; null when unknown. */
    readonly restingHigh: Decimal | null;
  };
  /**
   * The EXCHANGE-NATIVE trailing escape for a stop the price band refuses.
   * Present only when the operator chose `onBandBlock: 'native-trail'`; absent, a
   * banded stop is refused with a blocker as before.
   *
   * The tradeoff the operator accepted: the order keeps their full stop distance
   * and escapes the band, but it triggers a MARKET sell (no limit leg exists to
   * be banded) and it trails from the high-water mark SINCE PLACEMENT, not from
   * the entry price. That makes it a crash net rather than an entry-anchored stop.
   *
   * Builder and distance travel together so neither can be supplied alone. The
   * distance is the CONFIGURED fraction, not one measured against the live price:
   * see {@link nativeTrailingDelta} for why a price-derived delta re-arms the
   * order on every tick and resets the exchange's high-water mark each time.
   */
  readonly nativeTrail?: {
    readonly stopDistancePct: Decimal;
    readonly build: (desired: DesiredNativeTrailingStop, rearm: boolean) => Decision;
  };
  /**
   * Trigger-drift band for the re-arm, as a fraction of the desired trigger.
   * Defaults to 0.1%. A plugin whose level advances intraday exposes this to the
   * operator, because it is the only knob that bounds order spend in a market
   * that keeps grinding one way.
   */
  readonly minStopDrift?: Decimal;
}

/**
 * Arm or re-arm the exchange-side protective stop from the plugin's resolved seams. The outcome:
 *
 *   - feature off ⇒ [] and NO cancel: the operator disabled the feature, not the position, so a resting stop stays live to catch a gap while the bot is down.
 *   - no level (flat / unconfigured / unparseable) ⇒ cancel any resting stop (or []): a now-mismatched order can't reject when it triggers.
 *   - full size skips a filter ⇒ [] + a blocker: a resting stop the exchange already accepted still guards more than the wallet can currently arm, so cancelling it would leave the position naked with no replacement possible. The filters are applied at the price the order will actually carry — the LIMIT leg for a priced stop, because that is the `price` Binance measures NOTIONAL against, and the MARKET reference when a native primary delta resolved, because that order rests with no price at all and Binance measures a market-type order against recent trades. A NOTIONAL-only failure on the priced path does not return here when a native trailing successor is reachable and feasible: the refusal is carried to the band check, which either rests that successor or returns the refusal with nothing sent.
 *   - part of the base locked by a FOREIGN resting SELL ⇒ arm on what is left: protecting most of the position beats protecting none of it.
 *   - NOTHING armable (the free remainder is zero / below minQty / below minNotional) ⇒ [] + a blocker. A stop Binance can only answer with -2010 would otherwise be re-derived every tick, forever; the blocker names what the operator must cancel. The resting stop and any foreign order are LEFT untouched because cancelling a live stop we cannot resize strips real protection.
 *   - a native primary with an accepted delta ⇒ [native place] when none rests; a priced-to-native mode switch or a guarded native tightening/under-size correction ⇒ [replace]; a materially oversized native stop ⇒ [replace] without the high-water guard; otherwise [] so Binance keeps its accumulated high-water mark.
 *   - the priced order falls outside Binance's `PERCENT_PRICE_BY_SIDE` band ⇒ [] + a blocker, again leaving anything resting alone. When the native-trail escape applies to a floor breach, the arm emits [native place] for a first arm or [replace] around the exact native successor for a re-arm.
 *   - no resting stop on the priced path ⇒ [place]; trigger OR sized quantity drifted materially ⇒ [replace]; within both bands ⇒ [] (no churn).
 *
 * Fail-OPEN: an unreadable wallet (`free === undefined`) skips the partial branch and arms the full tracked `held`; refusing to protect an open position needs proof the coins are gone. Position-preserving: this places or re-prices a resting order, it never closes the position.
 */
export const evaluateProtectiveStopArm = <C, S, B extends Readonly<Record<string, unknown>>>(
  params: ProtectiveStopArmParams<C, S, B>,
): ProtectiveStopArm => {
  const {
    input,
    enabled,
    level,
    reclaimableBase,
    ourClientOrderId,
    buildPlace,
    buildCancel,
    buildReplace,
  } = params;

  const cancelResting = (): Decision[] => {
    const resting = findRestingProtectiveStop(input.openOrders, ourClientOrderId);
    return resting === undefined ? [] : [buildCancel(resting)];
  };

  if (!enabled) return { decisions: [], blocker: null };
  if (level === null) return { decisions: cancelResting(), blocker: null };
  const { stop, limit, held, filters, tick } = level;

  // The delta the NATIVE primary mode would rest at, resolved once because the sizing below and the native branch further down must agree on the same value: recomputing it in two places lets a later edit move one and silently re-open the gap this price choice exists to close.
  const primaryNativeDelta =
    params.primaryTrail !== undefined && params.nativeTrail !== undefined
      ? nativeTrailingDelta({
          stopDistancePct: params.primaryTrail.desiredDistancePct,
          filter: input.market.symbolInfo.filters.trailingDelta,
        })
      : null;

  // The basis-point distance the operator's CONFIGURED stop maps to on this symbol, or null when they did not choose native trailing or the symbol will not accept that distance. Stable across ticks by construction: it is derived from config, never from the moving price. Resolved before sizing because it is also the reachability test the min-notional deferral below asks: a refusal only defers to the trailing escape when that escape has a distance to send.
  const trailingDelta =
    params.nativeTrail === undefined
      ? null
      : nativeTrailingDelta({
          stopDistancePct: params.nativeTrail.stopDistancePct,
          filter: input.market.symbolInfo.filters.trailingDelta,
        });

  // The price Binance judges an exchange-native trailing STOP_LOSS at. That order carries no `price` and no trigger of its own — Binance derives the trigger from the high-water mark it tracks and then sells at MARKET — so the NOTIONAL minimum is measured against a recent-trade reference, i.e. roughly the current market price, not a trigger the order never carries. The trigger sits BELOW the market, so judging the native arm there is strictly harsher than the exchange: it refuses a stop Binance would have accepted and leaves the position with none at all. An unreadable or non-positive reference falls back to the trigger, which is the conservative price — never size an order on a price that could not be read.
  const marketReference = positiveDecimal(input.market.currentPrice);
  const nativeNotionalPrice = new Decimal(toFixedStep(marketReference ?? stop, tick));

  // The price Binance will actually judge this order's minimums at. A STOP_LOSS_LIMIT is measured on its own `price`, i.e. the LIMIT leg, so checking the trigger is looser than the exchange by the whole limit offset and sizes orders Binance answers with a non-retryable -1013 — leaving the position unguarded with no blocker to say why. The predicate is that the native delta RESOLVED, not that both native seams were supplied: an underivable delta falls through to the priced path, so it must be judged as the priced order it is about to become.
  // Read off the WIRE bytes, not the raw level, so sizing and the order cannot diverge by construction: `toFixedStep` rounds half-up while every plugin's `roundToTick` floors, so an off-grid `limit` handed to this seam would be judged a fraction above the price the exchange reads, and the minimum must be judged on the price Binance will actually read. Both current plugins pre-align, which is exactly why the divergence would be silent.
  const notionalPrice =
    primaryNativeDelta === null ? new Decimal(toFixedStep(limit, tick)) : nativeNotionalPrice;

  // Which price `checkedAt` reports. Without it the operator gloss can only guess, and the guess is wrong on the native path: a trailing stop sells at MARKET, so calling its trigger "the price it would sell at" is a claim the order cannot keep. `trigger` survives only for the native fallback, where the market reference was unreadable.
  const checkedAtLeg =
    primaryNativeDelta === null ? 'limit' : marketReference === null ? 'trigger' : 'market';

  // What FULL protection costs, from the bot's tracked position. Sized first so a
  // refusal can still tell the operator what the stop needed.
  const symbol = input.market.symbol;
  const pricedFull = finalise(roundToStep(held, filters.step), notionalPrice, filters);
  // `sizableBase` decides unknown-vs-zero: an unreadable wallet (`!readable`)
  // fails OPEN on the tracked position, while a base absent from a readable
  // snapshot is Binance saying the coins are gone — arm nothing, and do not credit
  // a resting stop the wallet no longer backs.
  const { free, reclaimable } = sizableBase(
    input.account,
    input.market.symbolInfo.baseAsset,
    reclaimableBase,
  );
  const available = armableBaseQuantity(held, free, reclaimable);

  // A priced stop that misses the NOTIONAL bar is not the same thing as a position that cannot be protected: the band's native-trail escape lower down rests a market-type trailing order, judged at the market price, which clears a minimum the limit leg misses by the whole limit offset. Returning the refusal here would settle that question before the band has been asked, so it is carried as PENDING and the escape decides. Only the notional arm defers — a `min-qty` failure is a quantity no order type can meet — and only when the escape is reachable AND the position is feasible at the native price, so nothing rides on a successor that could never be sent. Scoped to the PRICED path because that is the only one whose refusal has an escape downstream: a resolved primary native delta returns its own order long before the band, so carrying a refusal past it would hand a branch that ignores blockers a reason to have stopped. Nothing priced may be placed once this is set: the quantity failed the very bar that produces the non-retryable -1013 this mechanism exists to prevent.
  let pendingMinNotional: ProtectiveStopBlocker | null = null;
  let fullSized: { quantity: string };
  if ('skip' in pricedFull) {
    const required = minSellableHeldQuantity(filters, notionalPrice);
    const resting = findRestingProtectiveStop(input.openOrders, ourClientOrderId);
    const readableRemainder =
      resting !== undefined &&
      GUARDING_STATUSES.has(resting.status.toUpperCase()) &&
      safeDecimal(resting.origQty) !== null &&
      safeDecimal(resting.executedQty) !== null;
    const unfilled = readableRemainder && resting !== undefined ? unfilledQuantity(resting) : null;
    const restingQuantity = unfilled === null || !unfilled.gt(0) ? null : unfilled.toFixed();
    const blocker: ProtectiveStopBlocker = {
      reason: 'base-below-exchange-minimum',
      detail: {
        symbol,
        required: required?.toFixed(filters.step.decimalPlaces()) ?? null,
        free: free?.toFixed() ?? null,
        available: available.toFixed(),
        held: held.toFixed(),
        stop: stop.toFixed(),
        // The trigger the operator recognises and the price the arithmetic actually used are two different numbers whenever a limit leg exists, so both are reported: quoting only the trigger would make `required` look wrong against it.
        checkedAt: notionalPrice.toFixed(),
        checkedAtLeg,
        skip: pricedFull.skip,
        resting: restingQuantity,
        // Rounding held to the step can floor a sub-step holding to zero, making every dust position with a resting stop look unguarded.
        guarded: stillGuarding(resting, held.toFixed()),
      },
    };
    const nativeFull =
      primaryNativeDelta === null &&
      pricedFull.skip === 'min-notional' &&
      params.nativeTrail !== undefined &&
      trailingDelta !== null
        ? finalise(roundToStep(held, filters.step), nativeNotionalPrice, filters)
        : null;
    if (nativeFull === null || 'skip' in nativeFull) return { decisions: [], blocker };
    pendingMinNotional = blocker;
    fullSized = nativeFull;
  } else {
    fullSized = pricedFull;
  }

  // A deferred refusal has already ruled the priced order out, so the partial must be judged at the only price still in play: the one the native successor will be measured against.
  const sizingPrice = pendingMinNotional === null ? notionalPrice : nativeNotionalPrice;

  let sized = fullSized;
  if (free !== undefined && available.lt(held)) {
    const partial = finalise(roundToStep(available, filters.step), sizingPrice, filters);
    if ('skip' in partial) {
      // NOTHING is armable. Refuse, and always say why: an open position with no
      // stop and no explanation is the silent failure this branch exists to end.
      // Emit no order (Binance could only answer -2010) and touch NOTHING resting.
      return {
        decisions: [],
        blocker: classifyProtectiveStopRefusal({
          symbol,
          openOrders: input.openOrders,
          ourClientOrderId,
          free,
          required: fullSized.quantity,
          available,
        }),
      };
    }
    sized = partial;
  }

  // Resolved once and reused by the native-primary and priced paths so both modes act on the same open-order snapshot.
  const resting = findRestingProtectiveStop(input.openOrders, ourClientOrderId);

  // The outer guard stays even though `primaryNativeDelta` already encodes it: it is what narrows `params.primaryTrail` and `params.nativeTrail` to defined for the builder and high-water reads below.
  if (params.primaryTrail !== undefined && params.nativeTrail !== undefined) {
    if (primaryNativeDelta !== null) {
      const desiredNative: DesiredNativeTrailingStop = {
        quantity: sized.quantity,
        trailingDelta: primaryNativeDelta,
      };
      if (resting === undefined) {
        return { decisions: [params.nativeTrail.build(desiredNative, false)], blocker: null };
      }
      if (resting.trailingDelta === undefined) {
        return {
          decisions: [buildReplace(resting, params.nativeTrail.build(desiredNative, true))],
          blocker: null,
        };
      }

      const tightening = primaryNativeDelta < resting.trailingDelta;
      const effective = tightening ? primaryNativeDelta : resting.trailingDelta;
      const restingQuantity = unfilledQuantity(resting);
      const desiredQuantity = new Decimal(sized.quantity);
      const quantityTolerance = desiredQuantity.mul(MIN_QTY_DRIFT);
      // Judgment call: native re-arms use the priced path's 1% quantity tolerance so sub-band balance and step-size movement cannot churn the exchange-managed high-water mark.
      const overQty =
        restingQuantity !== null && restingQuantity.minus(desiredQuantity).gte(quantityTolerance);
      // Holds the under-covering resting quantity rather than a flag, so the refusal below can quote it without a second null test that no input could reach.
      const underQty =
        restingQuantity !== null && desiredQuantity.minus(restingQuantity).gte(quantityTolerance)
          ? restingQuantity
          : null;

      let guard = false;
      if (!overQty && (tightening || underQty !== null)) {
        const high = Decimal.max(
          params.primaryTrail.restingHigh ?? params.primaryTrail.markPrice,
          params.primaryTrail.markPrice,
        );
        guard = params.primaryTrail.markPrice
          .mul(new Decimal(1).minus(new Decimal(effective).div(10_000)))
          .gte(high.mul(new Decimal(1).minus(new Decimal(resting.trailingDelta).div(10_000))));
      }

      if (overQty || ((tightening || underQty !== null) && guard)) {
        return {
          decisions: [
            buildReplace(
              resting,
              params.nativeTrail.build(
                { quantity: sized.quantity, trailingDelta: effective },
                true,
              ),
            ),
          ],
          blocker: null,
        };
      }
      // A re-arm refused over DISTANCE alone needs no explanation: the guard just proved the resting order's trigger is the higher of the two, so keeping it is strictly better protection. A re-arm refused over COVERAGE is the opposite. The resting order sells less base than the position now holds, and the guard reduces to `markPrice >= high` for it, which holds only at the running maximum. So the shortfall persists for the whole of any drawdown, which is exactly what the stop is for, and returning a null blocker here reports that as a healthy tick.
      return {
        decisions: [],
        blocker:
          underQty === null
            ? null
            : {
                reason: 'resting-stop-short-of-position',
                detail: {
                  symbol,
                  required: sized.quantity,
                  resting: underQty.toFixed(),
                  held: held.toFixed(),
                  trailingDelta: resting.trailingDelta,
                  desiredTrailingDelta: primaryNativeDelta,
                },
              },
      };
    }
  }

  const desired: DesiredProtectiveStop = {
    stopPrice: toFixedStep(stop, tick),
    price: toFixedStep(limit, tick),
    quantity: sized.quantity,
  };

  // A resting order carrying a delta is an exchange-native trail and is judged on
  // distance alone.
  //
  // Two different "no delta this tick" cases hide here and must NOT be conflated.
  // The symbol going quiet on its `TRAILING_DELTA` bounds is transient, and
  // treating the resting delta as unchanged keeps live protection rather than
  // tearing it down over a missing filter. The operator leaving `native-trail`
  // is not transient: holding the trail there would make the mode change a no-op
  // for the life of the position, silently, because the arm reports no blocker.
  // So an abandoned trail reports `undefined` and falls through to the priced
  // re-arm path, where the band check decides on its merits.
  const abandoningTrail = resting?.trailingDelta !== undefined && params.nativeTrail === undefined;
  const restingTrailDelta =
    abandoningTrail || resting?.trailingDelta === undefined
      ? undefined
      : (trailingDelta ?? resting.trailingDelta);

  // A stop that is already resting at the right level is settled: nothing is
  // sent, so no band applies. Tested BEFORE the band check because a blocker
  // here would be a lie the operator cannot ignore — every consumer reads the
  // field as "this position has no stop" and paints it red, and a static level
  // sits outside a tight band for most of a winning position's life. A deferred
  // min-notional refusal is dropped here for the same reason: the exchange is
  // already holding an order over this position, so nothing is owed and nothing
  // is at risk.
  if (
    resting !== undefined &&
    !protectiveStopNeedsRearm(
      resting,
      desired.stopPrice,
      desired.quantity,
      params.minStopDrift,
      restingTrailDelta,
    )
  ) {
    return { decisions: [], blocker: null };
  }

  // Checked on the exact successor bytes before the atomic request. A known-invalid successor can still produce cancelReplace's partial-failure outcome, so withholding the request preserves the resting protection while the band moves back.
  const outsideBand = percentPriceBySideRefusal({
    symbol,
    reference: input.market.currentPrice,
    band: input.market.symbolInfo.filters.percentPriceBySide,
    desired,
    // Measured against FULL protection, not the quantity this tick could size.
    // A stop armed while a foreign order held most of the base covers a fraction
    // of the position; calling that guarded is exactly the dismissible-amber-chip
    // downgrade `stillGuarding` exists to refuse.
    guarded: stillGuarding(resting, fullSized.quantity),
  });
  if (outsideBand !== null) {
    // The band refuses the PRICED stop, and the operator asked for the trailing
    // escape. Binance bands a trigger, not a distance, so a `STOP_LOSS` carrying
    // only a `trailingDelta` is accepted where the same protection expressed as a
    // price is not — and it keeps the distance the operator chose instead of
    // tightening it. A derivation that came back null (bounds unpublished, or the
    // distance outside them) falls through to the refusal rather than sending a
    // distance nobody asked for.
    //
    // Only a FLOOR breach. A ceiling breach means the desired trigger sits ABOVE
    // the market by more than the band allows, which a stop trailing DOWNWARD
    // from a high-water mark cannot express at any distance: it would rest a
    // far-below-market order in place of one meant to fire almost immediately.
    if (
      params.nativeTrail !== undefined &&
      trailingDelta !== null &&
      outsideBand.detail['bound'] === 'floor'
    ) {
      const place = params.nativeTrail.build(
        { quantity: desired.quantity, trailingDelta },
        resting !== undefined,
      );
      return {
        decisions: resting === undefined ? [place] : [buildReplace(resting, place)],
        blocker: null,
      };
    }
    // A deferred min-notional refusal outranks the band's: it says the priced order cannot be sent at any price the band would allow, so quoting the band would point the operator at a constraint that is not the binding one.
    return { decisions: [], blocker: pendingMinNotional ?? outsideBand };
  }

  // The escape did not fire, so the priced order is the only thing left to send and its quantity failed the notional bar. Refuse it, place nothing, and leave anything resting alone.
  if (pendingMinNotional !== null) return { decisions: [], blocker: pendingMinNotional };

  if (resting === undefined) return { decisions: [buildPlace(desired, false)], blocker: null };
  // The exchange releases our resting stop's base inside the atomic replacement, so no funding check is owed here.
  return { decisions: [buildReplace(resting, buildPlace(desired, true))], blocker: null };
};
