# Trailing Trade

![Trailing Trade strategy config](../../assets/screenshots/concepts/strategy-trailing-trade.png)

_The Trailing Trade configuration form. Each section below documents these fields. Seeded demo data, not a real account._

Trailing Trade buys dips in steps and trails the sell up. It is the packaged mean-reversion strategy: it profits from a coin that swings up and down within a range, and it does not profit from a sustained one-way trend.

This page is the canonical reference for the strategy — what it does, how each tick decides, every configuration knob, worked examples, the state it keeps, and its internals. It serves both an operator configuring a profile and a contributor reading the code (`packages/strategy/trailing-trade/`).

## In one sentence

As the price falls it buys in one or more steps to lower your average cost; once you are holding and the price has risen enough, it follows the price up and sells when the price pulls back from its recent high.

## The multiplier convention

Every percentage knob is stored as a **multiplier on a reference price**, not as a "percent" number. This one convention explains most of the config:

| You want | You set | Reads as |
| --- | --- | --- |
| Sell 3% below your average cost (stop-loss) | `stopLossPercentage: '0.97'` | `avgCost × 0.97` |
| Arm the trailing sell once you are up 5% | `triggerPercentage: '1.05'` | `avgCost × 1.05` |
| Sell after a 2% pullback from the high | `trailingStopPercentage: '0.98'` | `high × 0.98` |

Below 1 means "this far below"; above 1 means "this far above". The in-app form shows these as human percentages; the stored value is the raw multiplier.

## How a tick decides

The bot ticks a coin whenever a new price update for it arrives from Binance. Each tick runs the same ordered chain of checks; the first one that decides ends the tick.

```mermaid
flowchart TD
    Start["New price update for the coin"]:::io
    Override{"Operator override<br/>pending?"}:::gate
    DoOverride["Manual order, force-buy,<br/>or force-sell"]:::act
    Holding{"Currently holding<br/>this coin?"}:::gate

    SellChecks["Exit checks, in priority:<br/>stop-loss, break-even, trailing sell,<br/>time-stop, regime exit"]:::core
    Sell["Place a sell order"]:::act
    ArmStop["Keep or re-price the resting<br/>exchange-side stop"]:::io

    BuyChecks["Entry checks:<br/>regime, cooldowns, guards,<br/>technicals, indicators, risk caps"]:::core
    Buy["Place a buy order<br/>first entry, grid step, or pyramid add"]:::act
    Wait["Do nothing this tick<br/>record why"]:::wait
    Save["Save state<br/>so a restart resumes cleanly"]:::io

    Start --> Override
    Override -->|yes| DoOverride --> Save
    Override -->|no| Holding
    Holding -->|yes| SellChecks
    SellChecks -->|an exit fires| Sell --> Save
    SellChecks -->|no exit| ArmStop --> BuyChecks
    Holding -->|no| BuyChecks
    BuyChecks -->|conditions met| Buy --> Save
    BuyChecks -->|blocked or waiting| Wait --> Save

    classDef io fill:#2c3e50,color:#ffffff;
    classDef core fill:#1f6f43,color:#ffffff;
    classDef gate fill:#f0ad4e,color:#2c3e50;
    classDef act fill:#1f6f43,color:#ffffff;
    classDef wait fill:#ecf0f1,color:#2c3e50;
```

The exit checks always run before the entry checks, so a held position is protected first. Even when no exit fires, the strategy keeps a resting stop-loss order parked on Binance as a backstop if `sell.protectiveStop` is on.

When an exit does fire while that backstop is resting, the retraction and the exit go to Binance as **one** request, not two. That removes the window where both are live against the same coins: Binance sends the sale only after the retraction has succeeded, so it can never double-sell the position. If Binance refuses the retraction, the sale is not sent either — the position waits a tick with its stop still protecting it, and the next tick tries again. The one refusal that does not mean that is the stop having already left the book: the bot recognises it and sends the sale straight away rather than waiting on an order that no longer exists.

The one request is **not** a transaction, and Binance does not promise it is. The retraction can succeed while the sale is refused, which leaves the position held with no stop on the book. The bot detects that case and sends the sale once more on its own; if that also fails it alerts you and schedules a repair pass, so the position is not left silently unguarded. It also declines to re-send when the retired stop had already sold part of the position, because the sale it was about to place was sized for the whole of it — the repair pass corrects the size and the next tick sells the remainder.

A **partial** manual sell is deliberately not fused. One request carries one replacement order, so retiring the stop for a sale that leaves coins behind would leave the remainder with nothing protecting it. The stop stays resting and the next tick resizes it.

### When Binance will not accept the protective stop

**The position has to be worth enough.** Binance sets a minimum order value on every pair, and it measures an order against the price written on that order — for a `STOP_LOSS_LIMIT` that is the **limit** price the stop sells down to, `trigger × sell.protectiveStop.limitOffsetPercentage`, not the trigger. The bot refuses to arm when the position is worth less than the minimum at that limit price, which is stricter than judging it at the trigger by exactly the offset (0.5% at the default `0.995`). The symbol screen names the price the check used, so the required-coins figure can be checked against the right number.

A position that was armed before this check tightened keeps its resting stop — nothing is cancelled, and it still fires. What it loses is re-pricing: once the position is worth less than that minimum the arm sends nothing and leaves the resting order alone, so the stop stays at its old trigger until the position is topped up above the minimum, sold by hand, or `sell.protectiveStop.limitOffsetPercentage` is raised so the limit price the minimum is measured at sits closer to the trigger.

Binance publishes a [`PERCENT_PRICE_BY_SIDE`](https://github.com/binance/binance-spot-api-docs/blob/master/filters.md#percent_price_by_side) filter on nearly every listed spot pair: a sell is refused (`-1013`) unless its prices sit inside `[reference × askMultiplierDown, reference × askMultiplierUp]`. The reference is Binance's own reference price for the symbol where one exists, otherwise the volume-weighted average price over the filter's `avgPriceMins` minutes, or the last trade price when `avgPriceMins` is `0`. A stop resting far below a fast-rising market falls under that floor. On a pair with no published band the bot reads the band as _unknown_ rather than absent and places the stop exactly as it did before, so nothing below applies there.

**Both legs are banded.** A `STOP_LOSS_LIMIT` carries a trigger (`stopPrice`) and the limit `price` it sells down to, and either one outside the window is refused. Since the limit always sits below the trigger, only the limit can break the floor and only the trigger can break the ceiling, so each leg is tested against the bound it can actually breach. The ceiling case is rare — the stop has to sit **above** the band, which needs a reference that has fallen away from the stop level — and it is the one case where tightening the stop makes things worse, so the app never offers that advice on it.

The bot checks the band before it acts, and when the order would be refused it **defers the whole re-arm** — it places nothing and cancels nothing, so a stop already resting keeps protecting the position. The reason is recorded on `protectiveStopBlocker` and shown on the symbol, and the arm retries every tick.

One approximation makes that check inexact. A tick is pure and cannot read Binance's averaging window, so the bot bands against the current price instead. When the current price sits above the average the bot overstates the floor and defers an order Binance would have taken, which costs a tick and self-corrects; when it sits below, the order goes out and is refused exactly as it is today. Neither direction cancels a stop that is already protecting the position.

Two floor cases behave differently:

- **Temporary.** The market moved faster than the resting stop. Nothing to change; the stop arms itself as soon as the reference moves back into range.
- **Permanent.** Arming needs `sell.protectiveStop.limitOffsetPercentage` to be **greater than the symbol's `askMultiplierDown`** — the limit sits at `trigger × limitOffsetPercentage` and the floor at `reference × askMultiplierDown`, and the trigger normally sits at or below the reference because a price at or under the trigger exits the position first, so an offset at or under that multiplier cannot clear the floor. The blocker is marked terminal, and the alert says plainly that no price move will fix it. Raise the offset by a clear margin, not a hair: the limit is floored onto the symbol's tick grid before the band is judged, so the ratio Binance sees can fall short of the offset you set by up to one tick size divided by the trigger price.

The refusal carries two derived numbers: the stop distance the profile is asking for (`1 − stopPrice ÷ reference`), and the deepest stop the symbol accepts at this offset (`1 − askMultiplierDown ÷ limitOffsetPercentage`). The push alert and the symbol screen both quote those, from one shared sentence, so the two surfaces cannot recommend different fixes for one block.

Raising `limitOffsetPercentage` widens that maximum, but only up to `1 − askMultiplierDown` — the limit price cannot go above the trigger, so that is the hard ceiling on stop depth for the symbol no matter what the offset is. Once the stop is deeper than that, no offset value reaches it, and the alert says so instead of pointing at the knob.

Deferring means no order is sent, so there is no `-1013` rejection to report. The bot raises the alert itself instead, under **Order could not be placed**: straight away when no price could ever arm the stop, and once the refusal has held 15 minutes when it only needs the price to come back. Nothing is sent while an earlier stop of ours is still resting, since the position is covered. A stop the bot does send can still come back `-1013` when the current price sits under Binance's average, and that rejection alerts as it always has. The blocker is also a dashboard signal: the symbol shows red when nothing covers the position, amber when an earlier stop of ours still covers it at a stale level.

### Choosing what happens instead: `onBandBlock`

Deferring is the default, not the only option. `sell.protectiveStop.onBandBlock` picks between three, and each one costs something — there is no setting that gets a deep stop past the band for free.

- **`notify`** (default) — the behaviour above. Nothing rests behind the position until the band lets the stop in, and you are told.
- **`clamp`** — the stop is raised to the deepest trigger the band accepts, `reference × askMultiplierDown ÷ limitOffsetPercentage`, plus a 1% margin. Both order prices are then rounded **up** onto the symbol's price grid, so on a coin with a coarse price step the trigger sits nearer the market than the formula says: by up to about two steps at the default offset, and by more the lower you set `limitOffsetPercentage`. If rounding up would put it at the market, the prices are rounded down instead. That can use up the whole margin, so Binance may still refuse the order, but where the price clears the band you get a stop instead of none. The `reference` is the higher of the last trade and the highest price of the `avgPriceMins` minutes that end at the last minute in which the pair traded (read from the 1-minute candles), not the last trade alone. The window ends at the last traded minute rather than at the clock because Binance recomputes its average only when a trade prints (its [current average price](https://github.com/binance/binance-spot-api-docs/blob/master/rest-api.md#current-average-price) carries the last trade time as `closeTime`), so on a thinly traded pair the average can still hold a higher price from before a quiet stretch. The high matters because when Binance bands from the average price of those minutes, that average sits well above the last trade after a fast fall, and a floor measured from the last trade would land under Binance's and the order would be refused. The cost is that after a fast fall the clamped stop sits nearer the market than Binance strictly requires, until the earlier high leaves that window. That takes `avgPriceMins` minutes while the pair keeps trading, and longer through a quiet stretch, because the window only moves when the pair trades. Against that average the window high is a conservative bound, since an average cannot exceed it; it does not bound Binance's own reference price on a symbol that has one. When the floor it gives is at or above the last trade, the clamp cannot produce a below-market trigger and stands aside rather than place one that would sell on contact; Binance may then refuse the unchanged stop until its average catches down. On a symbol whose `askMultiplierDown` is `0.9`, at the default `0.995` offset, that is about **8.6%** below the market when the window high equals the last trade, and closer to the market when the high is above it. Be precise about what that does and does not buy. The config preview projects the clamp from the last trade (it has no 1-minute candles), so after a fast fall, until the earlier high leaves that window, the live stop can differ from the previewed one, above it or, when the live clamp stands aside, below it. The clamped level is anchored to the recent window high, not to your entry: it rises as the trade runs ahead, and a pullback moves it back **down** rather than triggering it, but only once that high ages out of the `avgPriceMins` window, not on every tick, and never below your `sell.stopLossPercentage` level. Clamp is therefore not a trailing exit, and your configured stop-loss remains the level that ends a losing trade. What clamp buys is a resting order that exists at all, where `notify` leaves none: it catches a fall fast enough to cross it between ticks. While the exchange floor is what holds the stop up, the re-arm band widens to 1% so that following the market does not rewrite the order on every tick. The clamp is applied where the stop level is resolved, so the in-process stop-loss check moves with the resting order; within the 1% re-arm band the resting order can keep its previous trigger while the in-process stop moves, until the next re-arm.
- **`native-trail`** — only when the priced stop is actually refused, the bot rests a Binance-native trailing `STOP_LOSS` instead: quantity plus a `trailingDelta` in basis points reproducing your configured distance, with no trigger and no limit price of its own. Having no price is exactly why the band does not apply. Two consequences: it sells at **market** when it triggers, so you accept whatever the book pays rather than a limit you set, and Binance measures the distance from the highest price **it** has seen since the order was placed, not from your entry. There is therefore no fixed trigger price for the app to show, which is why the preview row for a native trail names the distance instead of a level. If the symbol publishes no usable `TRAILING_DELTA` bounds, the arm falls back to the ordinary refusal rather than sending a delta the exchange would reject. The escape does not rescue a position that is simply too small, either: the minimum-order-value check comes first, so a position worth less than the minimum at its limit price is refused before the band is consulted at all, and no `onBandBlock` setting changes that.

A resting native trail is re-armed only when the configured distance changes. Cancelling and replacing it would restart the trail from the current price and discard the high-water mark it has accumulated.

## The two core behaviours

### Trailing buy (averaging down)

As the price falls, Trailing Trade buys near the bottom of the fall rather than catching a falling knife. With a **grid** (`buy.gridLevels`) it buys in several steps: a little at the first dip, more if it falls further, so your average cost improves the deeper the fall goes. Each level names the price multiplier that triggers it and the quote budget to spend there.

Without a grid it makes a single first buy sized by `buy.entrySizing`.

### Trailing sell

Once you are holding and the price has risen to `sell.triggerPercentage × avgCost`, the strategy arms a trailing sell: it tracks the highest price seen and sells when the price retraces to `high × sell.trailingStopPercentage`. That captures more of a rise than a fixed target would. Below the trail sits a hard `sell.stopLossPercentage` floor that always wins if both would fire on the same tick.

## Configuration

The in-app form is generated from the strategy's own schema, so you only see fields that apply. The table below is generated from that same schema, so it always lists exactly the fields the tab shows. Defaults below are the schema defaults; the new-profile wizard seeds a minimal working config (`buy.enabled`, `entrySizing` fixed `15`, `sell.enabled`, `stopLossPercentage '0.97'`, `triggerPercentage '1.05'`).

--8<-- "docs/\_generated/config/trailing-trade.md"

> **Indicator terms** (used in the buy gates and exits in the table above):
>
> - **RSI(14)** — Relative Strength Index over 14 candles, a 0–100 momentum gauge; low means the coin has recently sold off.
> - **SMA(20) / EMA(20)** — the simple / exponential moving average of the last 20 candles' price; a smoothed trend line the current price sits above or below.
> - **z-score** — how many standard deviations the price sits from its recent average; negative means below average (cheaper than usual).
> - **ATR** — Average True Range, a measure of recent volatility, so a trailing distance in ATRs widens when the coin is choppy and tightens when it is calm.

A few cross-field rules the form enforces on save, worth calling out:

- **Pyramiding needs a cap.** `regime.onBull.pyramid` is rejected at save time unless a per-symbol or account exposure cap is set.
- **Technicals** (`technicals.*`) gate buys on the Technical Rating for one or more intervals and can force a sell on a bearish read; the base fields are owned by the shared contract, so they behave identically in every strategy that uses them. See [Technicals](../technicals.md).
- **Execution.** `execution.entryMode` chooses `market` or `maker` (resting-limit) buys — see [Execution modes](../execution-modes.md).

## Advanced tuning

These are risk-shaping capabilities, not alpha sources. Each changes the config fingerprint, so a non-default value needs its own passing backtest to clear the live gate.

### Trend-follow preset

Trailing Trade ships as a mean-reversion strategy (grid averaging-down + fixed-% trail), but a coherent config flips it into a trend-follower: **one** entry with no grid (`buy.gridLevels` empty or a single level), technicals force-sell off (`technicals.intervals[].whenSell`/`whenStrongSell`/`whenNeutral` all `false` so a bearish read cannot scalp a winner), the fixed trail off (`trailingStopPercentage '0'`) replaced by an ATR trail live from entry (`sell.atrTrailing` `{enabled: true, fromEntry: true, multiplier: '4'}`), a wide hard stop as a disaster floor (`stopLossPercentage '0.95'`), and no time-stop or regime force-exit. `fromEntry` is the linchpin — it arms the trail on the first held tick instead of waiting for `triggerPercentage`. Walk-forward backtest it before any live change.

### Break-even stop

`sell.breakEven` sits between the hard stop-loss and the profit trail. It arms once a **closed candle** confirms price at `armAtPercentage × entry` (default `'1.01'`, +1%), then market-sells on a live retrace to `floorPercentage × entry` (default `'1'`, break-even). It only acts before the profit trail arms — once `triggerPercentage` arms the trail, the trail supersedes it, and the hard stop-loss still wins if both would fire together. It is the fix for a move that popped a little, stalled, then would otherwise ride the hard stop all the way down. A break-even exit also starts the `lossCooldownMinutes` re-entry wait, like a stop-loss, whatever its result: at the default floor of `1` the fees make it a small loss, and with a higher floor it may be a small gain. Either way the move it exits has stalled, and without the wait the next first-entry signal can buy straight back in, often above the price it just sold at.

### General time-stop

`sell.timeStopBars` market-sells a non-discovery position that has gone nowhere, counting closed candles since entry — but only while the profit trail has not armed. A position that reached the trigger is left to the trailing stop. The entry timestamp it needs is recorded only when `timeStopBars > 0`, so the default-off path is byte-identical and a position opened before the setting was enabled is never time-stopped.

### Regime exposure scaling

`regime.exposure` scales the no-grid first entry by the daily regime: full size in a confirmed uptrend, `neutralScalar` (default `0.5`) when mixed, nothing when confirmed bearish. A spot-long-only profile cannot profit in a downtrend, so how much capital to deploy is the one real risk lever. It is pure and fail-open: an uncomputable regime deploys full size. Only the first entry is scaled; grid averaging-down is unaffected.

## A starting configuration

A conservative single-coin range trade. Copy the values, then backtest before enabling.

```yaml
symbol: BTCUSDT
candleInterval: 1h

buy:
  enabled: true
  entrySizing: { mode: fixed, amount: '15' } # $15 per entry
  lossCooldownMinutes: 60 # no re-buy for an hour after a loss
  maxSymbolExposureQuote: '60' # hard ceiling on this one coin
  gridLevels: # average down in two steps
    - { triggerPercentage: '1', maxPurchaseAmount: '15' }
    - { triggerPercentage: '0.97', maxPurchaseAmount: '30' }

sell:
  enabled: true
  stopLossPercentage: '0.97' # cut at -3% from average cost
  triggerPercentage: '1.05' # start trailing at +5%
  trailingStopPercentage: '0.98' # sell on a 2% pullback from the high
  protectiveStop: { enabled: true } # survives the bot being offline
  forceSellMinProfitPercent: '0.3' # never book a gain smaller than fees

fees: { takerBps: '10', makerBps: '10' } # your real Binance fees
```

**How it plays out.** The bot spends $15 on the first entry. If price falls 3% below that, it spends $30 more, pulling the average cost down — at most $45 in this coin, well under the $60 ceiling. Once the position is 5% up, the trailing stop arms and follows the high; a 2% pullback from the peak sells. If price instead falls 3% below the average cost first, the stop-loss sells there, and the loss cooldown blocks any re-entry for an hour. The protective stop means that stop-loss still fires even if the bot is not running. If an opening buy would leave less than the exchange's minimum order size, the smallest order value Binance accepts, after the 0.1% trading fee and lot-size rounding, the bot refuses it with `entry-below-stop-notional` because the resulting position could not be sold if the protective stop fired at its stop-limit price. Raise the entry budget or tighten the stop (move it closer to the entry price, so the coins are worth more when it fires); the floor is measured against the fixed stop-loss price only, so an ATR trail or break-even stop that also sits below entry is not part of this check because its sell price moves with the market and is not known when the buy is placed; add-on buys into an existing position are not held to this floor.

## Worked scenarios

**A simple range trade (no grid).** `entrySizing` fixed `15`, `triggerPercentage '1.05'`, `trailingStopPercentage '0.98'`, `stopLossPercentage '0.97'`. The bot buys $15 of the coin on the first tick that clears the entry gates. Price rises 6% — the trail arms at +5% and tracks the high. Price then pulls back 2% from that high — the bot sells, banking roughly the run minus the 2% giveback. Had the price instead fallen 3% below your cost first, the hard stop-loss would have sold at −3%.

**Averaging down with a grid.** Two levels: level 0 at `1` spending `10`, level 1 at `'0.97'` spending `20`. The bot buys $10 at entry. Price falls 3% — it buys $20 more, pulling your average cost down. The trailing sell now measures from that lower average, so a smaller bounce gets you to break-even and beyond.

**A losing exit and cooldown.** Price falls straight through the stop-loss. The bot sells at the stop, records a losing exit, and `lossCooldownMinutes` (default 60) suppresses any re-entry for an hour so it does not immediately rebuy into the same slide.

## State it keeps

Per (profile, symbol), between ticks (`TTStateSchema`, schema version `2.0.0`):

| Field | Tracks |
| --- | --- |
| `avgEntryPrice` | Weighted-average cost basis; `null` means flat. |
| `heldQuantity` | Authoritative held base for sell sizing (reconciled from fills). |
| `currentGridTradeIndex` | Which grid step is filled; `null` = no position. |
| `highSinceBuy` | High-water mark since the trail armed. |
| `breakEvenArmed` | Whether the break-even floor is armed for this position. |
| `forceSellCooldownUntilMs`, `lastLossExitAt` | Cooldown clocks; survive a position close. |
| `entryBlocker` | Structured "why no buy this tick" reason the dashboard renders. |
| `exitBlocker` | Structured "why no exit this tick" reason for a HELD position, with the rung's threshold; cleared to `null` when the position closes or an exit is emitted, including a close the worker applies without a tick. Its `detail.hasDownsideExit` is `false` when nothing configured would exit this position _below_ the entry — a configured stop that can never sell the held dust is reported through the `stop-infeasible-dust` reason, with `heldQuantity`, `stopPrice`, and `minNotional` in its detail, rather than through the flag. A sell trigger and a trail alone will hold a position that drops forever, which is a legitimate choice but must not be an unnoticed one. |
| `protectiveStopBlocker` | Why the bot cannot arm or re-arm an exchange-side stop for a held position; when `detail.resting` is set, an older stop is still resting at its previous level and is deliberately left alone rather than cancelled, and `detail.guarded` says whether it still covers the whole position. On a minimum-order-value refusal `detail.checkedAt` is the price the minimum was measured against and `detail.checkedAtLeg` says which price that is — always `limit` here, the price a `STOP_LOSS_LIMIT` sells down to, because this strategy places no native trailing stop — so it is not confused with `detail.stop`, the trigger the stop would have rested at. Cleared on the same rule as `exitBlocker`. A reset that clears the cost basis but leaves coins in your wallet keeps both warnings until the next tick, which re-checks and clears them. |

## Internals

- **Decision chain.** `computeTick` (`src/tick.ts`) runs a fixed-order branch chain (`src/branches/*.ts`): override → auto-trigger-buy → disabled gate → sell gate (`sell-gate.ts`, strict exit priority) → regime exit → protective-stop arm → buy path (grid or first entry) → snapshot. Each branch returns terminal, mutate, or pass.
- **Events.** The strategy emits one domain event, `tick-snapshot` (`{symbol, currentPrice, tsMs}`), which the worker bridges to a WebSocket topic. Two typed audit events — `technicals-gate-veto` and `technicals-force-sell` — ride the tick output for the audit log. Everything else is log lines and named metrics (`tt_*`) the dashboards scrape.
- **Purity.** The tick is pure: `Decimal` math, no I/O, no clock or RNG of its own (the worker injects `Clock` and `RNG`). The executor turns decisions into orders and guarantees an order is never placed twice, even across a crash.
- **Golden-fixture replay.** `packages/strategy/trailing-trade/__tests__/replay.test.ts` replays committed synthesised fixtures and asserts `diff = 0` against the current `tick`. Regenerate with `bun scripts/synthesise.ts`; a changed output means an intentional behaviour change (annotate the fixture) or a regression (revert).

## What it does not do

- It does not short or trade derivatives — spot long only.
- It does not profit from a sustained one-way trend; it needs the price to swing.
- The strategy only ever _decides_; it never talks to Binance directly.
- Averaging down increases your position as the price falls — set the caps (`maxSymbolExposureQuote`, `maxPositionLossQuote`, `accountCap`) deliberately.

## See also

- [Compare the three strategies](index.md)
- [Strategy plugin contract](../../architecture/extensibility.md) — how strategies plug in
- [Technicals](../technicals.md) — the rating the technicals gate reads
- Source: `packages/strategy/trailing-trade/`
