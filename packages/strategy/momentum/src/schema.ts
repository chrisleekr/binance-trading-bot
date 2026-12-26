import { z } from 'zod';
import {
  decimalString,
  ManualOverridePayload,
  PROTECTIVE_STOP_UNPLACED_CODE,
} from '@app/contracts';
import { Decimal } from '@app/money';
import { MAX_CANDLE_WINDOW } from '@app/strategy-core';
import {
  DEEP_DIP_ATR_PERIOD_DEFAULT,
  DEEP_DIP_ATR_PERIOD_MAX,
  DEEP_DIP_ATR_PERIOD_MIN,
  DEEP_DIP_ATR_SPAN,
} from './deep-dip.js';
import { ENTRY_SIZING_SKIPS } from './sizing.js';

/**
 * Candle intervals this strategy supports. The worker subscribes to the
 * profile's `config.candleInterval` (read by literal key, strategy-agnostic);
 * the enum here is the operator-pickable subset and the single source for both
 * {@link MomentumConfigSchema.candleInterval} and
 * {@link Strategy.capabilities.candleIntervals}.
 */
export const MOMENTUM_CANDLE_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'] as const;

/**
 * Exit-protection states this strategy persists for held positions. The tuple is the single source for the state schema and its inferred reason union, so every emitted diagnosis remains schema-valid.
 */
export const MOMENTUM_EXIT_BLOCKER_REASONS = [
  'native-trail-resting',
  'profit-leg-armed',
  'native-trail-unavailable',
  // The one member the diagnosis rung in `@app/contracts` also gates on, by string, to decide how long it must persist before it becomes a finding. Named through the shared constant rather than repeated as a literal so a rename is one edit: with two independent literals the rung would go on matching nothing, which is the absence of a headline and shows up as silence rather than as a failure.
  PROTECTIVE_STOP_UNPLACED_CODE,
  'priced-stop-resting',
] as const;

const MOMENTUM_DEFAULT_INTERVAL = '1h' as const;

/**
 * Fast/slow EMA periods. Nested so a cross-field refinement (`fast < slow`)
 * can live here while the top-level {@link MomentumConfigSchema} stays a plain
 * `ZodObject` — the contract requires `configSchema` to be object-rooted for
 * the API's JSON-Schema form generation, and a top-level `.superRefine` would
 * turn it into a `ZodEffects`.
 */
const MomentumEmaSchema = z
  .object({
    fast: z
      .number()
      .int()
      .min(1)
      .describe('Fast EMA period, in candles. Must be shorter than the slow period.'),
    slow: z
      .number()
      .int()
      .min(2)
      // The EMA gate fails closed: it holds until it holds `slow + 1` candles, so a period the candle window can never reach suppresses every entry while the profile keeps reporting warm-up. Bounded here so the config is refused instead.
      .max(MAX_CANDLE_WINDOW - 1)
      .describe('Slow EMA period, in candles. Must be longer than the fast period.'),
  })
  .superRefine((val, ctx) => {
    if (val.fast >= val.slow) {
      ctx.addIssue({
        code: 'custom',
        path: ['fast'],
        message: 'fast EMA period must be below the slow EMA period',
      });
    }
  });

/**
 * Exchange-side protective stop: a resting STOP_LOSS_LIMIT SELL mirroring the
 * in-process trailing stop so an open long survives a worker outage or a gap
 * between candle evaluations (acute on the 1d interval, a 24h blind window).
 * Optional so the live worker, which reads stored config WITHOUT schema-parsing,
 * treats an absent block as disabled via optional chaining.
 */
const MomentumProtectiveStopSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Rest a protective stop on Binance that tracks the trailing-stop level: a STOP_LOSS_LIMIT in `priced` mode, an exchange-trailed STOP_LOSS in `native-trail` mode.',
    ),
  mode: z
    .enum(['priced', 'native-trail'])
    .default('priced')
    .describe(
      'Who moves the stop. "priced" rests a fixed trigger the bot re-prices; "native-trail" rests one exchange-side trailing stop that Binance tightens on every trade; the bot re-arms it only to tighten the distance or fix its size, and a size correction or a switch from priced mode restarts the exchange high-water mark.',
    ),
  // Limit price as a fraction of the stop trigger, so a triggered stop crosses
  // the book and fills. 0.98 places the limit 2% below the trigger.
  limitOffsetPercentage: decimalString('limitOffsetPercentage must be in (0, 1)', {
    gt: 0,
    lt: 1,
  })
    .default('0.98')
    .describe('@ui:percent-of Limit price as a fraction of the stop trigger (0.98 = 2% below).'),
  // How far the computed trigger must move before the resting order is cancelled
  // and re-placed. This is the ONLY knob that bounds order spend in a market that
  // keeps grinding upward, so it matters more once the profit trail advances the
  // level intraday. Defaults to the core constant, so this leaf alone changes
  // nothing.
  minRearmDriftPct: decimalString('minRearmDriftPct must be in (0, 1)', { gt: 0, lt: 1 })
    .default('0.001')
    .describe(
      '@ui:percent-of How far the stop level must move before the order held at Binance is rewritten. Higher means fewer orders sent, at the cost of the resting order lagging the in-app stop by up to this much. 0.1 rewrites on every tenth of a percent.',
    ),
  // What to do when Binance's per-side price band refuses the stop. Defaulted to
  // `notify` so an existing profile behaves exactly as it did.
  onBandBlock: z
    .enum(['notify', 'clamp', 'native-trail'])
    .default('notify')
    .describe(
      'What to do when Binance refuses your backup stop for sitting too far below the market. "Notify" leaves it unplaced and alerts you. "Clamp" moves the stop up to the closest level Binance will accept, which on a typical symbol at the default limit offset is about 7.2% below the current price. That level is anchored to the market rather than to your high-water mark, so it follows the price both up and down, and it never sits below the trail you set. A gradual pullback therefore moves it back down instead of triggering it: what it buys is a resting order that catches a fast drop where "notify" would leave none. The exact figure depends on the symbol\'s own price band. "Native trail" hands the stop to Binance to trail for you at your full distance, so nothing gets tightened; the trade-offs are that it sells at market price rather than at a limit, and it measures its distance from the highest price seen since the order was placed rather than from your entry.',
    ),
});

/**
 * Macro trend filter gating ENTRY. When enabled, a fresh long opens only while
 * price trades above a long-term moving average, so the strategy sits out a
 * confirmed downtrend instead of getting whipsawed by false EMA cross-ups on
 * bear rallies (the momentum engine's main failure mode). Exit logic is
 * untouched: the trailing stop and EMA cross-down still manage an open long.
 * The line is computed on the strategy's own `candleInterval`, so it is sized
 * for a daily-ish interval (period 200 on `1d` is the classic macro trend).
 * Optional so the live worker, which reads stored config WITHOUT schema-parsing,
 * treats an absent block as disabled via optional chaining.
 */
const MomentumTrendFilterSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Only enter while price is above the long-term trend line, so the bot sits out confirmed downtrends instead of buying into them. Exits are unaffected.',
    ),
  // `below` inverts the gate for a sleeve that trades rallies inside a downtrend; the breakout trigger then only fires on a range high that is still under the line.
  side: z
    .enum(['above', 'below'])
    .default('above')
    .describe(
      'Which side of the trend line allows an entry. "Above" (the default) buys only while price is above the line and sits out downtrends. "Below" buys only while price is under the line, for a profile that trades short rallies inside a downtrend; pair it with a short breakout range and a tight ATR stop.',
    ),
  maType: z
    .enum(['sma', 'ema'])
    .default('sma')
    .describe('Moving-average type for the long-term trend line.'),
  period: z
    .number()
    .int()
    .min(2)
    .max(400)
    .default(200)
    .describe(
      'Trend-line lookback in candles, on the strategy candle interval. 200 on a daily interval is the classic macro trend; a shorter period reacts faster.',
    ),
  // Slope veto. Price-above-line alone cannot tell an early bull (price below a
  // lagging slow line while a new uptrend starts) from a bear rally (price pops
  // above a fast line that is still falling). Requiring the line itself to rise
  // lets a faster `period` catch the early bull while the slope rejects rallies
  // on a still-declining line. Off keeps the simpler price-only gate.
  requireRising: z
    .boolean()
    .default(false)
    .describe(
      'Also require the trend line itself to be rising, not just price above it. This rejects entries on bear rallies that pop above a line that is still falling. Off keeps the simpler price-above-line gate. Ignored when the side is "below", where the line is normally falling.',
    ),
  slopeLookbackBars: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(10)
    .describe(
      'When "require rising" is on, how many candles back to measure the slope. The trend line must sit higher now than this many candles ago. Only used when "require rising" is on.',
    ),
});

/**
 * Entry overextension guard. The trend filter is a FLOOR (enter only above the
 * line); this is the CEILING (skip an entry while price sits too far above its
 * baseline). A lagging EMA cross confirms late on a fast mover, so by the time
 * it fires the coin can be far above trend and near exhaustion — the failure
 * mode behind momentum's stopped-out blow-off entries. On by default (via the
 * create-profile seed) with a wide ceiling so only egregious stretch is
 * rejected. The baseline is computed on the strategy's own `candleInterval`.
 * Optional so the live worker, which reads stored config WITHOUT schema-parsing,
 * treats an absent block as disabled via optional chaining; a present block with
 * `enabled` omitted is off (fail-safe).
 */
const MomentumEntryExtensionSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Skip an entry while price is stretched too far above its baseline trend line, so the bot does not buy into an overextended blow-off. Exits are unaffected.',
    ),
  maType: z
    .enum(['sma', 'ema'])
    .default('sma')
    .describe('Moving-average type for the baseline the stretch is measured from.'),
  period: z
    .number()
    .int()
    .min(2)
    .max(400)
    .default(50)
    .describe(
      'Baseline lookback in candles, on the strategy candle interval. 50 on a daily interval is a common medium-term baseline.',
    ),
  maxPercent: decimalString('maxPercent must be a positive decimal', { gt: 0 })
    .default('0.4')
    .describe(
      '@ui:percent-of How far above the baseline price may sit and still enter. 40 means skip an entry while price is more than 40% above the baseline line.',
    ),
});

/**
 * Volatility-scaled trailing stop. When enabled, the trail sits `multiple × ATR`
 * below the high since entry (a chandelier exit) instead of the fixed
 * `trailingStopPct` fraction, so the stop auto-widens for a volatile coin and
 * tightens for a calm one — one setting adapts to every symbol's volatility,
 * where a fixed fraction is mistuned for most of a varied discovery universe.
 * The in-process trail and the resting protective stop both read this same
 * level, so they never diverge. Off by default (the fixed fraction is unchanged
 * and golden replays stay byte-identical); when the window is too short to
 * compute ATR the trail falls back to the fixed fraction. Optional so the live
 * worker, reading config unparsed, treats an absent block as disabled.
 */
const MomentumAtrTrailingStopSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Scale the trailing stop to the coin’s own volatility (ATR) instead of a fixed percent, so a volatile coin gets a wider stop and a calm one a tighter stop. Unlike the fixed percent, this stop can also move DOWN when volatility spikes, giving a volatile move room rather than shaking you out, but only while no priced protective stop is resting or when that stop’s onBandBlock is set to clamp. Otherwise the resting stop’s trigger is a floor it never drops below.',
    ),
  period: z
    .number()
    .int()
    .min(2)
    .max(100)
    .default(14)
    .describe('ATR lookback in candles, on the strategy candle interval.'),
  multiple: decimalString('multiple must be a positive decimal', { gt: 0 })
    .default('3')
    .describe(
      'How many ATRs below the peak the stop sits. 3 means sell when price falls 3 ATRs from the high reached since entry.',
    ),
});

/**
 * Second breakout entry for the regime the trend filter sits out. With the trend filter on its `above` side, a downtrend refuses every breakout, so the profile cannot trade at all while the market is under its line. This layer admits a shorter-range breakout while price is UNDER the line, and that position trails at its own, usually tighter, ATR multiple because rallies inside a downtrend are short. The primary rule is untouched: above the line only the primary breakout enters. Read only under `entryTrigger: 'breakout'` with `trendFilter` enabled on `side: 'above'` and `atrTrailingStop` enabled. Optional so the unparsed worker config reads an absent block as off.
 */
const MomentumBelowTrendBreakoutSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Also buy a shorter breakout while price is below the trend line, the market the trend filter otherwise sits out. Under the breakout trigger it needs the trend filter on its "above" side; under the MA cluster trigger it reads the trend filter\'s line even with the filter off. Both need the ATR trailing stop.',
    ),
  lookback: z
    .number()
    .int()
    .min(2)
    .max(MAX_CANDLE_WINDOW - 1)
    .default(120)
    .describe(
      'How many candles back the below-trend range runs that a close must clear. 120 on a 1h interval is 5 days, shorter than the main breakout range because rallies in a downtrend are short.',
    ),
  atrMultiple: decimalString('atrMultiple must be a positive decimal', { gt: 0 })
    .default('2')
    .describe(
      'ATR multiple for the trailing stop of a position this layer opened. 2 means sell when price falls 2 ATRs from the high since entry. Positions opened by the main breakout keep the main ATR multiple.',
    ),
  maxChoppiness: decimalString('maxChoppiness must be empty or in (0, 100]', {
    gt: 0,
    lte: 100,
    allowEmpty: true,
  })
    .default('')
    .describe(
      'Skip a below-trend breakout while the market is choppy: it is bought only while the Choppiness Index (0 to 100) over the last 14 candles is below this number. Empty turns the check off. 50 is the researched setting.',
    ),
});

/**
 * Risk-based entry sizing: cap each buy so that, if its first stop fires, the
 * loss is the same share of the account whatever coin it was.
 *
 * `entrySizing` picks a buy size and the stop distance is chosen separately, so
 * the two never talk. With the volatility-scaled stop on, that means a coin
 * whose stop sits 11% below entry loses nearly four times as much on the same
 * budget as one whose stop sits 3% below. This block re-derives the budget from
 * the loss instead: `riskPct × equity ÷ initial stop distance`. It is a CAP —
 * it can only shrink what `entrySizing` allowed, never raise it — so a calm coin
 * still buys at most the normal size. Off by default (budgets and golden replays
 * stay byte-identical); optional so the live worker, reading config unparsed,
 * treats an absent block as disabled.
 */
const MomentumRiskSizingSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      'Size each buy by what it would lose rather than by a flat share of the account. With the volatility-scaled stop on, a jumpy coin, whose stop has to sit further below the price, gets a smaller buy and a calm one gets up to your normal size; with a plain percent stop every coin has the same stop distance, so every coin is scaled by the same amount. It never buys MORE than your entry sizing allows.',
    ),
  riskPct: decimalString('riskPct must be in (0, 1)', { gt: 0, lt: 1 })
    .default('0.01')
    .describe(
      '@ui:percent-of How much of the account you accept losing if a buy goes straight to its stop. 1 means a stopped-out trade costs about 1% of the account, whichever coin it was.',
    ),
});

/**
 * Profit-side ratchet: a SECOND trailing stop that exists only above entry.
 *
 * The hard stop's high-water mark advances on the TRADING interval's closed
 * candle, so on a 1d profile an intraday run is unprotected until the next daily
 * close. This leg advances instead on closed 1m candles (fed for every symbol
 * regardless of `candleInterval`) folded into N-minute buckets. The effective
 * stop is `max(hard, profit)`, so it can only ever tighten protection, and a
 * trade that never clears the activation threshold behaves exactly as before.
 *
 * `ratchetMinutes` is the order-spend lever: the level cannot move more than
 * once per bucket, so the resting order cannot be rewritten more often than
 * that either.
 *
 * Optional so the live worker, which reads stored config WITHOUT schema-parsing,
 * reads an absent block as disabled via optional chaining.
 */
const MomentumProfitTrailSchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .describe(
        'Once a trade is far enough in profit, follow the price up and sell on a small pullback, locking the gain in. Below your entry price nothing changes: your normal trailing stop still does the work.',
      ),
    activationPct: decimalString('activationPct must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.05')
      .describe(
        '@ui:percent-of How far in profit the trade must get before the fast trail switches on. 5 means it starts following once you are 5% up.',
      ),
    trailPct: decimalString('trailPct must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.03')
      .describe(
        '@ui:percent-of How far price may fall back from its peak before the fast trail sells. 3 means sell on a 3% pullback. It must be enough below the activation that the sale still lands above your entry: the pullback comes off the higher arming price, so it costs more than the activation gained. With a 5% activation the largest value accepted is a little under 4.8%.',
      ),
    ratchetMinutes: z
      .number()
      .int()
      .min(1)
      .max(60)
      .default(5)
      .describe(
        'How often the profit trail moves up, in minutes. Only a 1-minute close that lands on this grid can raise it. This paces the profit trail and nothing else: your normal trailing stop still moves on your candle interval, so the stop order held at Binance can be rewritten more often than this whenever the normal stop is the higher of the two. The sell check itself runs every tick, so a fall through the current level is caught immediately. Lower reacts faster and sends more orders; 5 is a good balance.',
      ),
  })
  .superRefine((v, ctx) => {
    // Below entry the trail must never arm, or it could sell at a loss. Once
    // armed the stop sits at `entry x (1 + act) x (1 - trail)`, which clears
    // entry only while `trail < act / (1 + act)` — the pullback is taken off
    // the HIGHER arming price, so it costs more than `act` gained. The naive
    // `trail < act` admits a sliver above that bound where the stop computes
    // below entry and the `Decimal.max(entryPrice, ...)` floor pins it exactly
    // AT entry: a break-even gross sale, a loss once fees are paid, and not
    // what the field text promises.
    const act = new Decimal(v.activationPct);
    if (new Decimal(v.trailPct).gte(act.div(act.plus(1)))) {
      ctx.addIssue({
        code: 'custom',
        path: ['trailPct'],
        message:
          'trailPct must be below activationPct / (1 + activationPct), or the armed trail sits at or below entry',
      });
    }
  });

// Shared with the unparsed-config read in `breakEvenFloor`, so an absent percentage resolves to the same default the schema applies.
export const BREAK_EVEN_ACTIVATION_DEFAULT = '0.015';
export const BREAK_EVEN_FLOOR_DEFAULT = '0.005';

/**
 * Break-even lock: once the trade's close high-water mark has reached `entry x (1 + activationPct)`, the stop may not sit below `entry x (1 + floorPct)`. Folded into the shared stop resolution as one more leg, so the in-process exit, the resting stop and the preview move together.
 *
 * Optional so the live worker, which reads stored config WITHOUT schema-parsing, reads an absent block as off.
 */
const MomentumBreakEvenLockSchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .describe(
        'Once a trade has been well in profit, never let the stop drop back below a small gain over your entry price. A winner that gives all its gain back and turns into a loss is the case this removes. Trades that never get that far in profit behave as before.',
      ),
    activationPct: decimalString('activationPct must be in (0, 1)', { gt: 0, lt: 1 })
      .default(BREAK_EVEN_ACTIVATION_DEFAULT)
      .describe(
        '@ui:percent-of How far a trade must get in profit, measured on candle closes, before the lock switches on. 1.5 means once a close has been 1.5% above your entry price.',
      ),
    floorPct: decimalString('floorPct must be in [0, 1)', { gte: 0, lt: 1 })
      .default(BREAK_EVEN_FLOOR_DEFAULT)
      .describe(
        '@ui:percent-of Where the stop is held once the lock is on, as a gain over your entry price. 0 is break-even, meaning the stop sits exactly at the price you paid, so selling there neither gains nor loses before fees. 0.5 holds it 0.5% above your entry. It must be below the activation.',
      ),
  })
  .superRefine((v, ctx) => {
    if (v.enabled && new Decimal(v.floorPct).gte(new Decimal(v.activationPct))) {
      ctx.addIssue({
        code: 'custom',
        path: ['floorPct'],
        message:
          'floorPct must be below activationPct, or the lock would hold the stop above where the trade was when it armed',
      });
    }
  });

/**
 * Entry sizing: a fixed quote amount per buy, or a percent of account equity.
 * Modeled as an object so the operator picks exactly one mode in the UI and the
 * unused field stays blank; the worker reads the active field at tick time. The
 * cross-field rule (the chosen mode carries its value) is enforced here on save.
 * The live worker reads config unparsed, so an absent block falls back to a
 * fail-safe skip in `tick()`, not a guess. `percentOfAccount` is a fraction in
 * (0, 1] of equity, where equity = free+locked quote cash + the cost-basis of
 * every open position across the account's profiles in the SAME mode + quote
 * asset (`@app/strategy-core` AccountSnapshot.deployedQuoteAcrossProfiles; the
 * worker scopes the aggregate so a live tick never counts test-mode positions).
 */
const MomentumEntrySizingSchema = z
  .object({
    mode: z
      .enum(['fixed', 'percentOfAccount'])
      .default('fixed')
      .describe('Size each entry by a fixed quote amount or a percent of account equity.'),
    amount: decimalString('amount must be a positive decimal', { gt: 0, allowEmpty: true })
      .default('')
      .describe('@ui:price Quote-asset amount spent on each entry when sizing by fixed amount.'),
    percent: decimalString('percent must be in (0, 1]', { gt: 0, lte: 1, allowEmpty: true })
      .default('')
      .describe(
        '@ui:percent-of Percent of account equity spent on each entry. 10 means 10% of your cash plus the value of coins you hold.',
      ),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'fixed' && val.amount === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['amount'],
        message: 'amount is required when sizing by fixed amount',
      });
    }
    if (val.mode === 'percentOfAccount' && val.percent === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['percent'],
        message: 'percent is required when sizing by percent of account',
      });
    }
  })
  .describe(
    '@ui:amount-or-percent How much to spend on each buy: a fixed amount, or a percent of account equity (cash + the value of coins you hold).',
  );

/**
 * Reserve cap: the most of the account, by equity, the bot will hold in coins at
 * once, so a crash cannot deploy everything. Off by default. `percentOfAccount`
 * caps total deployed cost-basis (across the account's profiles in the same
 * mode + quote asset) at this fraction of equity; an entry that would breach it
 * is downsized to fit, or held when the
 * account is already at the cap. A coarse backstop, not an exact allocator:
 * concurrent ticks on other symbols read the same deployed snapshot, so the cap
 * can be briefly overshot. Optional so an absent block reads as off in the
 * unparsed worker config.
 */
/** Thresholds for `entryTrigger: 'impulse'`. Defaults are the 1h setting the 2025-26 research chose (volume above 3x its 168-candle average, body up more than 2 ATRs). */
const MomentumImpulseSchema = z
  .object({
    volumeLookback: z
      .number()
      .int()
      .min(2)
      // The judged candle and the ATR's first true range ride on top, so the cap keeps the whole read inside the hard window ceiling.
      .max(MAX_CANDLE_WINDOW - 1)
      .default(168)
      .describe(
        'How many candles before the judged one form the average volume. 168 on a 1h interval is one week.',
      ),
    volumeMultiple: decimalString('volumeMultiple must be above 0', { gt: 0 })
      .default('3')
      .describe(
        'How many times the average volume the judged candle must trade. 3 means three times a normal candle.',
      ),
    riseAtrMultiple: decimalString('riseAtrMultiple must be above 0', { gt: 0 })
      .default('2')
      .describe(
        'How far the judged candle must rise from its open to its close, in ATRs (average true range: the typical size of one candle). 2 means a candle twice the usual size, all of it up.',
      ),
  })
  .describe('Impulse trigger only: what counts as a buying surge worth following.');

/** Thresholds for `entryTrigger: 'exhaustion'`. Defaults are the 1h setting the 2025-26 research chose (Choppiness Index under 30, close more than 5% under the 400-candle average, RSI under 25). */
const MomentumExhaustionSchema = z
  .object({
    maxChoppiness: decimalString('maxChoppiness must be in (0, 100]', { gt: 0, lte: 100 })
      .default('30')
      .describe(
        'How one-directional the slide must be. The Choppiness Index runs from 0 (candles all moving one way) to 100 (candles reversing inside a narrow band); the buy needs it under this value. Lower waits for steeper, cleaner slides.',
      ),
    minBelowAverage: decimalString('minBelowAverage must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.05')
      .describe(
        '@ui:percent-of How far the close must sit under the 400-candle average before a buy. 5 means more than 5% under it. Larger waits for deeper drops and buys less often.',
      ),
    maxRsi: decimalString('maxRsi must be in (0, 100)', { gt: 0, lt: 100 })
      .default('25')
      .describe(
        'How oversold the coin must be. RSI (relative strength index, 0 to 100) under 30 is commonly read as oversold; the buy needs it under this value. Lower buys only the most stretched drops.',
      ),
  })
  .describe('Exhaustion trigger only: what counts as a sell-off that has run out of sellers.');

/** Thresholds for `entryTrigger: 'obvLead'`. Defaults are the 1h setting the 2025-26 research chose (168-candle range, Choppiness Index under 50). */
const MomentumObvLeadSchema = z
  .object({
    lookback: z
      .number()
      .int()
      // The choppiness window must fit inside the range the trigger reads.
      .min(14)
      .max(MAX_CANDLE_WINDOW - 1)
      .default(168)
      .describe(
        'How many candles back OBV and price are compared. OBV must beat its highest value over this range while the close is still under its highest close. 168 on a 1h interval is one week.',
      ),
    maxChoppiness: decimalString('maxChoppiness must be in (0, 100]', { gt: 0, lte: 100 })
      .default('50')
      .describe(
        'How directional the market must be. The Choppiness Index runs from 0 (candles all moving one way) to 100 (candles reversing inside a narrow band); the buy needs it under this value.',
      ),
  })
  .describe('OBV lead trigger only: when buying volume counts as leading price.');

/** Thresholds for `entryTrigger: 'trendQuality'`. Defaults are the 1h setting the 2025-26 research chose (48 closes, R-squared above 0.9). */
const MomentumTrendQualitySchema = z
  .object({
    lookback: z
      .number()
      .int()
      // Three points is the fewest a line fit can leave a nonzero residual on. One more candle is read for the previous fit.
      .min(3)
      .max(MAX_CANDLE_WINDOW - 1)
      .default(48)
      .describe(
        'How many closes the straight-line fit covers. 48 on a 1h interval is two days. Longer asks for a longer, steadier climb and fires less often.',
      ),
    minRSquared: decimalString('minRSquared must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.9')
      .describe(
        'How straight the climb must be. R-squared is how closely the closes follow a straight line on a log price scale: 1 means perfectly straight, 0 means no line at all. The buy needs it above this value. Higher waits for cleaner climbs.',
      ),
  })
  .describe('Trend quality trigger only: how straight a rising trend must be.');

/** Thresholds for `entryTrigger: 'weekendGap'`. Defaults are the 1h setting the 2025-26 research chose (a gap of more than 1%, three days to recover). */
const MomentumWeekendGapSchema = z
  .object({
    minGap: decimalString('minGap must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.01')
      .describe(
        '@ui:percent-of How far the Sunday 22:00 UTC close must sit under the Friday 20:00 UTC close before a buy. 1 means more than 1% under it. Larger waits for deeper weekend dips and buys less often.',
      ),
    maxHoldBars: z
      .number()
      .int()
      .positive()
      // The held position re-reads its Friday close from the window, so the hold limit plus the look-back must fit the hard window ceiling.
      .max(MAX_CANDLE_WINDOW - 52)
      .default(72)
      .describe(
        'How many 1h candles to hold before selling regardless of price. 72 is three days, the time the research gave the price to climb back to the Friday close.',
      ),
  })
  .describe(
    'Weekend gap trigger only: how big a weekend dip to buy and how long to wait for the recovery.',
  );

/** Thresholds for `entryTrigger: 'deepDip'`. Defaults are the 1h setting the 2025-26 research chose (4.5 ATR drop, 4 ATR target, 48 candles). */
const MomentumDeepDipSchema = z
  .object({
    dropAtrMultiple: decimalString('dropAtrMultiple must be greater than 0', { gt: 0 })
      .default('4.5')
      .describe(
        'How far the live price must fall under the last closed candle, measured in ATR (the average candle range over `atrPeriod` candles, 14 by default). 4.5 means a buy once price is 4.5 ATRs under that close. Larger waits for deeper dips and buys less often.',
      ),
    targetAtrMultiple: decimalString('targetAtrMultiple must be greater than 0', { gt: 0 })
      .default('4')
      .describe(
        'How far above the entry price to sell, measured in the ATR of the candle that triggered the buy. 4 means sell once price is 4 ATRs over the entry. Smaller takes smaller wins sooner.',
      ),
    atrPeriod: z
      .number()
      .int()
      .min(DEEP_DIP_ATR_PERIOD_MIN)
      .max(DEEP_DIP_ATR_PERIOD_MAX)
      .default(DEEP_DIP_ATR_PERIOD_DEFAULT)
      .describe(
        'How many candles the ATR (the average candle range) behind the dip level and the sell target is averaged over. 14 is the standard. A larger number reacts more slowly to a sudden burst of volatility, so right after a crash the dip level sits nearer the price. It does not change the trailing stop, which has its own period under `atrTrailingStop.period`.',
      ),
    maxHoldBars: z
      .number()
      .int()
      .positive()
      // The held position re-reads its signal candle's ATR from the window, so the hold limit plus the fixed ATR span must fit the hard window ceiling.
      .max(MAX_CANDLE_WINDOW - DEEP_DIP_ATR_SPAN - 1)
      .default(48)
      .describe(
        'How many candles to hold before selling regardless of price. 48 candles on a 1h interval is two days.',
      ),
    minFallingSiblings: z
      .number()
      .int()
      .min(0)
      .max(50)
      .default(0)
      .describe(
        'Buy a dip only while at least this many OTHER coins of this profile are also falling in the same candle, so the bot buys market-wide drops and skips a coin that is crashing on its own (often bad news about that coin, which keeps falling). 0 turns the check off. 2 is the researched setting. It can never pass on a profile with fewer other coins than this number, or in a backtest of a single coin.',
      ),
    siblingDropAtrMultiple: decimalString('siblingDropAtrMultiple must be greater than 0', {
      gt: 0,
    })
      .default('1')
      .describe(
        'How far another coin must have fallen under its own last closed candle, in its own ATRs, to count as falling for `minFallingSiblings`. 1 is the researched setting. Read only while `minFallingSiblings` is above 0.',
      ),
  })
  .describe(
    'Deep dip trigger only: how far a dip must fall under the last close to buy, and where to take profit. In the 2025-26 1h research (ATR trail 6, target 4, 48 candles) on nine pre-chosen large caps and a second pre-chosen list of twelve it made money over the last 90 days, both six-month halves and 365 days and beat 99-100% of random entries with the same exits; on the five majors it failed the last 90 days. Most trades win small and a stop-out loses about six ATRs, so it is meant for a small probation profile. The EMA cross-down does not sell a position this trigger opened.',
  );

/** Threshold for `entryTrigger: 'maCluster'`. Default is the 1h setting the 2025-26 research chose (averages within 1% of each other). */
const MomentumMaClusterSchema = z
  .object({
    maxSpread: decimalString('maxSpread must be in (0, 1)', { gt: 0, lt: 1 })
      .default('0.01')
      .describe(
        '@ui:percent-of How close together the 20, 50, 100 and 200 candle averages must be, as a share of price, before a close above all of them counts. 1 means within 1%. Wider buys more often in choppier markets.',
      ),
    maxChoppiness: decimalString('maxChoppiness must be empty or in (0, 100]', {
      gt: 0,
      lte: 100,
      allowEmpty: true,
    })
      .default('')
      .describe(
        'Skip a break while the market is choppy. The Choppiness Index (0 to 100) over the last 14 candles measures how much price kept reversing instead of travelling; a break is bought only while it is below this number. Empty turns the check off. 50 is the researched setting.',
      ),
    maxAtrPercentile: decimalString('maxAtrPercentile must be empty or in (0, 1]', {
      gt: 0,
      lte: 1,
      allowEmpty: true,
    })
      .default('')
      .describe(
        '@ui:percent-of Skip a break while the market is more volatile than usual. Volatility is the 14-candle ATR as a share of price, ranked against the previous 480 candles; a break is bought only while it ranks at or below this share. 40 means only breaks in the calmest 40%. Empty turns the check off. The bot needs 495 closed candles before it can judge a break with this on.',
      ),
    confirmBreak: z
      .boolean()
      .default(false)
      .describe(
        'Wait one candle before buying a break. The break candle must pass every other check, and the next candle must also close above the highest average; a break that falls straight back is skipped. The buy comes one candle later and usually a little higher.',
      ),
  })
  .describe(
    'MA cluster trigger only: how tightly the moving averages must bunch before a break above them is bought.',
  );

/** Cross-symbol entry gate. Defaults are the 1h setting the 2025-26 research chose (720 candles is 30 days; top 3 of nine large caps). */
const MomentumRelativeStrengthSchema = z
  .object({
    enabled: z
      .boolean()
      .default(false)
      .describe(
        "Only buy a coin while it is among the strongest of this profile's coins, ranked by recent return per unit of volatility. A profile trading many coins then spends its entries on the ones trending best. Exits are not affected.",
      ),
    lookbackBars: z
      .number()
      .int()
      .min(2)
      // The score needs one close more than it has returns, so the cap keeps the read inside the hard window ceiling.
      .max(MAX_CANDLE_WINDOW - 1)
      .default(720)
      .describe('How many candles of returns the ranking reads. 720 on a 1h interval is 30 days.'),
    topK: z
      .number()
      .int()
      .min(1)
      .default(3)
      .describe(
        "How many of the profile's coins may buy at once by rank. 3 means a coin buys only while at most two others rank above it.",
      ),
  })
  .describe(
    "Relative strength gate: rank this profile's coins against each other and let only the strongest buy.",
  );

const MomentumAccountCapSchema = z
  .object({
    mode: z
      .enum(['off', 'percentOfAccount'])
      .default('off')
      .describe('Whether to cap how much of the account is deployed into coins at once.'),
    percent: decimalString('percent must be in (0, 1]', { gt: 0, lte: 1, allowEmpty: true })
      .default('')
      .describe(
        '@ui:percent-of Most of the account, by equity, to hold in coins at once. 50 keeps about half as a cash reserve.',
      ),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'percentOfAccount' && val.percent === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['percent'],
        message: 'percent is required when the cap is on',
      });
    }
  })
  .describe(
    '@ui:amount-or-percent The most of the account, by equity, to hold in coins at once. The rest stays as a cash reserve. 50 keeps about half in reserve.',
  );

/**
 * Operator-owned momentum configuration. Account-scoped via the surrounding
 * profile. The strategy never reads another profile's state. `symbol` is
 * deliberately absent: the worker resolves traded symbols from the
 * `profile_symbols` table, not from strategy config.
 */
export const MomentumConfigSchema = z.object({
  candleInterval: z
    .enum(MOMENTUM_CANDLE_INTERVALS)
    .default(MOMENTUM_DEFAULT_INTERVAL)
    .describe('Candle interval the strategy reads for its EMA cross.'),
  entrySizing: MomentumEntrySizingSchema,
  // Reserve cap is account-wide, so it is profile-level only (excluded from the
  // per-symbol override below): a per-symbol cap on an account-wide total is
  // meaningless.
  accountCap: MomentumAccountCapSchema.optional(),
  ema: MomentumEmaSchema,
  // Trailing-stop retrace fraction off the high since entry. (0, 1): a sell
  // fires when price falls to `highSinceEntry * (1 - trailingStopPct)`.
  trailingStopPct: decimalString('trailingStopPct must be in (0, 1)', { gt: 0, lt: 1 })
    .default('0.05')
    .describe(
      '@ui:percent-of How far price may fall from its peak before the trailing-stop sells. 5 means sell on a 5% pullback from the high reached since entry. Must be above 0 and below 100.',
    ),
  // Volatility-scaled trailing stop. When enabled, overrides the fixed
  // `trailingStopPct` distance with `multiple × ATR` below the high. Off by
  // default so existing configs and golden replays stay byte-identical.
  atrTrailingStop: MomentumAtrTrailingStopSchema.optional(),
  // Caps the entry budget at the size whose first stop would cost `riskPct` of
  // equity. Off by default so existing configs and golden replays stay
  // byte-identical.
  riskSizing: MomentumRiskSizingSchema.optional(),
  // Profit-side ratchet layered ON TOP of the hard stop above; the effective
  // level is the max of the two. Off by default so existing configs and golden
  // replays stay byte-identical.
  profitTrail: MomentumProfitTrailSchema.optional(),
  // Floors the stop at a small gain over entry once the trade has been in profit. Off by default so existing configs and golden replays stay byte-identical.
  breakEvenLock: MomentumBreakEvenLockSchema.optional(),
  // Entry confirmation band: the fast EMA must clear the slow EMA by this
  // fraction for a cross-up to count, filtering marginal crosses that whipsaw
  // in a chop near the MAs. [0, 1); 0 (or absent) reproduces a bare cross.
  // Optional so a stored config without the field is read as 0.
  entryMarginPct: decimalString('entryMarginPct must be in [0, 1)', { gte: 0, lt: 1 })
    .optional()
    .describe(
      '@ui:percent-of How far the fast EMA must exceed the slow EMA to confirm an entry. 1 means require a 1% margin; 0 enters on a bare cross.',
    ),
  // What opens a position. Absent reads as `cross` so the unparsed worker config and existing golden replays are unchanged.
  entryTrigger: z
    .enum([
      'cross',
      'trend',
      'breakout',
      'impulse',
      'maCluster',
      'exhaustion',
      'obvLead',
      'weekendGap',
      'trendQuality',
      'deepDip',
    ])
    .optional()
    .describe(
      'When to buy. "Cross" buys only on the candle where the fast average crosses above the slow one, so a coin that is already trending when it is added waits for it to dip and cross again. "Trend" buys on any candle close while the fast average is above the slow one, still subject to the trend filter and extension guard, at most once per candle. "Breakout" buys when a candle closes above the highest price of the previous `breakoutLookback` candles; the EMAs then only matter for the cross-down exit, and the entry margin is not applied. "Impulse" buys after a heavy-volume up candle (see `impulse`), betting the surge continues; the EMAs then only matter for the cross-down exit. "MA cluster" buys when a candle closes above the 20, 50, 100 and 200 candle averages after they have bunched together (see `maCluster`); the EMAs then only matter for the cross-down exit. "Exhaustion" buys a fast slide that has run far under the 400-candle average with RSI oversold (see `exhaustion`), betting on a bounce; it buys against the trend, so it needs the trend filter off or on its "below" side, and is meant for a small profile with a tight ATR trail. "OBV lead" buys when on-balance volume makes a new high over `obvLead.lookback` candles while the close is still under its own high and the market is not choppy (see `obvLead`), betting price follows the volume; it is meant for a small profile. "Weekend gap" buys the Sunday 22:00 UTC candle (the hour CME bitcoin futures reopen) when it closes more than `weekendGap.minGap` under the Friday 20:00 UTC candle (the hour CME closes), betting price climbs back to the Friday close within about three days (see `weekendGap`); it sells at the Friday close or after `weekendGap.maxHoldBars` candles. It only works with `candleInterval` set to `1h`: on any other interval it never buys. It lost in 2024, so it is meant for a small profile. "Trend quality" buys when the last `trendQuality.lookback` closes sit on a straight rising line (R-squared above `trendQuality.minRSquared`), the close is above that line, and the trend was not already straight a candle ago (see `trendQuality`); the EMAs then only matter for the cross-down exit. It is meant for a small profile with a wide ATR trail. "Deep dip" buys the moment the live price falls `deepDip.dropAtrMultiple` ATRs (ATR, the average candle range) under the last closed candle\'s close, betting on a bounce (see `deepDip`); it sells at `deepDip.targetAtrMultiple` ATRs over the entry or after `deepDip.maxHoldBars` candles, on any interval. It buys against the trend, so it needs the trend filter off or on its "below" side, and is meant for a small probation profile.',
    ),
  // Read only under `entryTrigger: 'breakout'`. Capped so `lookback + 1` candles fit the hard window ceiling; a longer range could never fill and would suppress every entry.
  breakoutLookback: z
    .number()
    .int()
    .min(2)
    .max(MAX_CANDLE_WINDOW - 1)
    .optional()
    .describe(
      'Breakout trigger only: how many candles back the range runs that a close must clear. 400 on a 1h interval is about 17 days. Longer means fewer, stronger breakouts.',
    ),
  // Second, below-the-line breakout entry with its own trail. Off by default so existing configs and golden replays stay byte-identical.
  belowTrendBreakout: MomentumBelowTrendBreakoutSchema.optional(),
  // Read only under `entryTrigger: 'impulse'`. Optional so existing configs and golden replays are unchanged.
  impulse: MomentumImpulseSchema.optional(),
  // Read only under `entryTrigger: 'exhaustion'`. Optional so existing configs and golden replays are unchanged.
  exhaustion: MomentumExhaustionSchema.optional(),
  // Read only under `entryTrigger: 'obvLead'`. Optional so existing configs and golden replays are unchanged.
  obvLead: MomentumObvLeadSchema.optional(),
  // Read only under `entryTrigger: 'weekendGap'`. Optional so existing configs and golden replays are unchanged.
  weekendGap: MomentumWeekendGapSchema.optional(),
  // Read only under `entryTrigger: 'deepDip'`, and by a held deep-dip position's legs. Optional so existing configs and golden replays are unchanged.
  deepDip: MomentumDeepDipSchema.optional(),
  // Read only under `entryTrigger: 'trendQuality'`. Optional so existing configs and golden replays are unchanged.
  trendQuality: MomentumTrendQualitySchema.optional(),
  // Read only under `entryTrigger: 'maCluster'`. Optional so existing configs and golden replays are unchanged.
  maCluster: MomentumMaClusterSchema.optional(),
  // Cross-symbol entry gate over the profile KV store. Optional so existing configs and golden replays are unchanged.
  relativeStrength: MomentumRelativeStrengthSchema.optional(),
  protectiveStop: MomentumProtectiveStopSchema.optional(),
  // Macro trend filter gating entries (exit logic untouched). Off by default so
  // existing configs and golden replays stay byte-identical.
  trendFilter: MomentumTrendFilterSchema.optional(),
  // Entry overextension guard: a CEILING on how far above its baseline price may
  // sit at entry (the trend filter is the floor). Seeded on by the create-profile
  // default; an absent block reads as off in the unparsed worker config, so
  // existing golden replays stay byte-identical.
  entryExtension: MomentumEntryExtensionSchema.optional(),
});
/** Operator-owned configuration that survives restarts and replays; runtime state lives in {@link MomentumState}. */
export type MomentumConfig = z.infer<typeof MomentumConfigSchema>;

/**
 * Per-symbol config override: only the keys that differ from the profile
 * config; the rest inherit. `candleInterval` is excluded (it drives the
 * profile's shared WS subscription, so it cannot vary per symbol) and the root
 * is `.strict()` so passing it is rejected. The `ema` cross-field refinement
 * still fires when the block is present. The API re-checks the merged effective
 * config against {@link MomentumConfigSchema}.
 */
export const MomentumOverrideConfigSchema = z
  .object({
    entrySizing: MomentumConfigSchema.shape.entrySizing,
    ema: MomentumConfigSchema.shape.ema,
    // `.unwrap()` drops the outer `.default()`/`.optional()` so the override is a
    // pure shape gate. The stored override is the RAW body (the API validates but
    // does not persist the parsed, default-filled copy — see routes/symbols.ts),
    // and `mergeConfig` deep-merges that raw object, so a block override carrying
    // only the fields it changes leaves the profile's other fields intact.
    trailingStopPct: MomentumConfigSchema.shape.trailingStopPct.unwrap(),
    entryMarginPct: MomentumConfigSchema.shape.entryMarginPct.unwrap(),
    atrTrailingStop: MomentumConfigSchema.shape.atrTrailingStop.unwrap(),
    riskSizing: MomentumConfigSchema.shape.riskSizing.unwrap(),
    profitTrail: MomentumConfigSchema.shape.profitTrail.unwrap(),
    breakEvenLock: MomentumConfigSchema.shape.breakEvenLock.unwrap(),
    // The signal shape and risk of a discovery-picked altcoin differ from the
    // BTC-tuned profile default, so these gate/exit levers are per-symbol
    // overridable. Each block's leaves default, so a partial override validates;
    // the API re-checks the deep-merged effective config against
    // MomentumConfigSchema. `accountCap` stays excluded: a per-symbol cap on an
    // account-wide total is meaningless.
    trendFilter: MomentumConfigSchema.shape.trendFilter.unwrap(),
    protectiveStop: MomentumConfigSchema.shape.protectiveStop.unwrap(),
    entryExtension: MomentumConfigSchema.shape.entryExtension.unwrap(),
  })
  .partial()
  .strict();
/** Parsed per-symbol override; a partial view of {@link MomentumConfig} the worker deep-merges over the profile config. */
export type MomentumOverrideConfig = z.infer<typeof MomentumOverrideConfigSchema>;

/**
 * Current momentum state-schema version. Shared by the state schema literal
 * and the position adapter's body gate so the two cannot drift (a stale
 * adapter copy would silently no-op every fill / reconcile merge).
 */
export const MOMENTUM_STATE_SCHEMA_VERSION = '1.0.0';

/**
 * Persisted per-(profile, symbol) state. `entryPrice === null` is the flat
 * position; a non-null `entryPrice` is an open long. `schemaVersion` is bumped
 * lock-step with any migration; loaders that see a different version refuse to
 * boot rather than silently mutate a stranger's fields.
 */
export const MomentumStateSchema = z.object({
  schemaVersion: z.literal(MOMENTUM_STATE_SCHEMA_VERSION),
  // Entry price of the open long, or null when flat. Set on the entry emit and
  // reconciled by the fill-adopter; cleared on the exit emit.
  entryPrice: z.string().nullable(),
  // High-water mark of the closed-candle CLOSE since entry; the trailing stop measures the retrace from this. Ratcheted on closed candles only — never on a live intra-candle wick — so a transient spike cannot tighten the stop. Seeded to the entry price on entry; cleared on exit.
  // Bounded like the profit mark but on its own clock: only candles whose close time is strictly after `lastEntryCandleMs` may ratchet it, so a close from before the position existed cannot seed a peak it never held. A null stamp fails OPEN and admits the newest closed candle — a wallet-reconciled position never carries one, and gating on it would pin the mark at the entry price for the life of that position and stop the hard leg ratcheting at all.
  highSinceEntry: z.string().nullable(),
  // High-water mark of the profit trail: the best close among the bucket-end 1m
  // candles seen since entry, floored at the entry price. Separate from
  // `highSinceEntry` because the two ratchet on different clocks — this one
  // intraday, that one on the trading interval — and the effective stop is the
  // max of the levels they produce. Null while the profit trail is disabled or
  // the position is flat. Additive with `.default(null)` so the state schema
  // version can stay put, for the same reason as `lastEntryCandleMs`.
  profitHigh: z.string().nullable().default(null),
  // Authoritative held base-asset quantity for sell sizing. Maintained by the
  // fill-adopter and reconciled against the wallet at boot; null when flat.
  heldQuantity: z.string().nullable(),
  // Close time of the candle whose entry signal (cross-up, or fast above slow under `entryTrigger: 'trend'`) opened the last entry; enforces one entry per candle. Stamped at ENTRY, not exit, because an exchange-side protective stop reaches the strategy only as `{kind: 'empty'}`, carrying no timestamp. Survives the exit emit and the fill-adopter's flatten, both of which spread the body. Additive with `.default(null)` so the state schema version can stay put: momentum declares no `migrateState`, and a bump would strand live rows at the old version, silently no-opping the position adapter.
  lastEntryCandleMs: z.number().int().nullable().default(null),
  // Epoch bounding which 1m closes may ratchet the profit trail: the close
  // instant of the newest 1m candle already closed when the position opened.
  // Deliberately NOT `lastEntryCandleMs`, which names the CANDLE the cross fired
  // on: a cross stays live for the rest of that candle, so on a 1h/1d profile an
  // entry held back by a budget skip or a mid-candle restart can land hours after
  // that close. Folding from there would seed the mark with a pre-entry peak the
  // position never held, arm the trail immediately, and sell the position it just
  // opened. Null means the epoch is unknown (a wallet-reconciled position, or an
  // entry taken before any 1m candle closed): fold nothing.
  // Additive with `.default(null)` for the same no-version-bump reason.
  profitTrailSinceMs: z.number().int().nullable().default(null),
  // Latch for the break-even lock, position-scoped: set only once a close has armed it, so the floor outlives the activating candle leaving the candle window. Optional and only ever written true, so states with the lock off never gain the key. Cleared (key dropped) when the position ends or its average entry price changes.
  breakEvenArmed: z.boolean().optional(),
  // An exchange-side stop's signal candle may close while the position is held, and a state trigger would re-buy that stale candle after the stop. The entry guard refuses any candle that closed before this exit. Optional, key absent unless a fill stamped it.
  lastExitMs: z.number().int().optional(),
  // Why the last tick refused to open a long, or null when it did not (an entry
  // fired, an exit ran, or a plain hold). The generic worker path turns a change
  // in this field into a queryable action_log row, so an operator can see which
  // lever suppressed an entry without reading the tick metrics. `reason` is the
  // stable code the web glosses off `momentumReasonAttribution`; `detail` carries
  // optional structured context. Additive with `.default(null)` for the same
  // no-version-bump reason as `lastEntryCandleMs`.
  entryBlocker: z
    .object({
      reason: z.enum([
        'already-entered-this-candle',
        'held-without-basis',
        'insufficient-history',
        'below-trend',
        'above-trend',
        'falling-trend',
        'overextended',
        'extension-insufficient-history',
        'relative-strength',
        'relative-strength-insufficient-history',
        'deep-dip-alone',
        // Spread from sizing's own vocabulary rather than copied, so a skip added there is
        // persistable the moment it exists: a hand copy can only be checked for drift after
        // the fact, and the gap it leaves is a blocker the worker cannot write down. Widening
        // this enum is additive either way: every previously-persisted state still parses, so
        // it does NOT bump MOMENTUM_STATE_SCHEMA_VERSION.
        ...ENTRY_SIZING_SKIPS,
        'min-qty',
        'min-notional',
        'entry-below-stop-notional',
        'invalid-filters',
      ]),
      detail: z.record(z.string(), z.unknown()).optional(),
    })
    .nullable()
    .default(null),
  // Why the exchange-side protective stop is NOT armed on a held position, or
  // null when it is (or when there is nothing to protect). Distinct from
  // `entryBlocker`: a position can be open and running while its downside
  // protection is refused, which is the more urgent of the two to surface.
  // Additive with `.default(null)`, same no-version-bump reason as above.
  protectiveStopBlocker: z
    .object({
      reason: z.enum([
        'base-locked-by-foreign-order',
        'base-below-exchange-minimum',
        'base-short-of-tracked-position',
        'price-outside-exchange-band',
        'resting-stop-short-of-position',
      ]),
      detail: z.record(z.string(), z.unknown()).optional(),
    })
    .nullable()
    .default(null),
  // Exit protection is position-scoped diagnosis, while its `changeKey` makes repeated healthy resting states stable for the worker's on-change audit. Additive defaults keep old bodies parseable without a schema-version hop, matching the blocker fields above.
  exitBlocker: z
    .object({
      reason: z.enum(MOMENTUM_EXIT_BLOCKER_REASONS),
      changeKey: z.string(),
      detail: z.record(z.string(), z.unknown()).optional(),
    })
    .nullable()
    .default(null),
  // Binance owns this high-water mark between ticks, so the strategy persists its best local observation only while the same native order remains identifiable. The null default revives bodies written before native mode without a version bump.
  nativeTrail: z
    .object({
      orderId: z.number(),
      high: z.string(),
    })
    .nullable()
    .default(null),
  // Names the rule that opened the held position: `below-trend` selects that rule's ATR multiple, `weekend-gap` and `deep-dip` arm that rule's target and time stop. Null for the primary rule and while flat. Stamped by the entry tick, kept by the fill adopter's buy, cleared on a full exit. Additive with `.default(null)`, same no-version-bump reason as above.
  entryLayer: z.enum(['below-trend', 'weekend-gap', 'deep-dip']).nullable().default(null),
});
/** Mutable per-tick state the strategy writes back. Persisted by the executor; never read by other profiles or accounts. */
export type MomentumState = z.infer<typeof MomentumStateSchema>;

/**
 * Per-tick external inputs. Momentum reads only the operator-override slot (the
 * `override` bundle provider) so an operator can force-sell a held position; the
 * worker's bundle-builder fills it (null = none) and the tick consumes a
 * `trigger-sell`. Reuses the shared {@link ManualOverridePayload} shape.
 *
 * `override` is nullish: absent, null, or a payload all mean the same "no
 * pending override" when missing. The tick reads it through optional chaining,
 * so an assembler that omits the key entirely is as valid as an explicit null.
 */
export const MomentumBundleSchema = z.object({
  override: ManualOverridePayload.nullish(),
});
/** Per-tick bundle: the operator-override slot, absent or null when there is no pending override. */
export type MomentumBundle = z.infer<typeof MomentumBundleSchema>;

/** Initial persisted state for a newly-onboarded profile; flat. */
export const initialMomentumState = (): MomentumState => ({
  schemaVersion: MOMENTUM_STATE_SCHEMA_VERSION,
  entryPrice: null,
  highSinceEntry: null,
  profitHigh: null,
  heldQuantity: null,
  lastEntryCandleMs: null,
  profitTrailSinceMs: null,
  entryBlocker: null,
  protectiveStopBlocker: null,
  exitBlocker: null,
  nativeTrail: null,
  entryLayer: null,
});

/**
 * Schema-valid seed config the create-profile wizard pre-fills its editor
 * with. Parsed through {@link MomentumConfigSchema} so schema defaults fill the
 * omitted fields and the value is guaranteed to pass server validation.
 */
export const defaultMomentumConfig = (): MomentumConfig =>
  MomentumConfigSchema.parse({
    entrySizing: { mode: 'fixed', amount: '15' },
    ema: { fast: 9, slow: 21 },
    // Protect new profiles by default: the resting stop is the only downside
    // guard if the worker is down or price gaps between candle evaluations.
    protectiveStop: { enabled: true },
    // Guard new profiles against buying an overextended blow-off. The wide 40%
    // default only rejects egregious stretch, not a normal early-trend entry.
    entryExtension: { enabled: true },
  });
