# Changelog

## [1.13.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.12.1...v1.13.0) (2026-12-26)


### Features

* **momentum:** add deep dip breadth check and keep stops on grid ([#854](https://github.com/chrisleekr/binance-trading-bot/issues/854)) ([7abda4b](https://github.com/chrisleekr/binance-trading-bot/commit/7abda4b11d8c6a95673433c24ce74d5d20b5ea3e))
* **web:** run the web app as a read-only browser demo ([#846](https://github.com/chrisleekr/binance-trading-bot/issues/846)) ([b939ec7](https://github.com/chrisleekr/binance-trading-bot/commit/b939ec733fd83d4b3d008540c1b70457d472dd49))

## [1.12.1](https://github.com/chrisleekr/binance-trading-bot/compare/v1.12.0...v1.12.1) (2026-12-02)


### Bug Fixes

* **contracts:** make the zero-mantissa check linear on long zero runs ([#842](https://github.com/chrisleekr/binance-trading-bot/issues/842)) ([10ae151](https://github.com/chrisleekr/binance-trading-bot/commit/10ae15125ab666a2724a87a2f33c3033b1a34d5c))
* **worker:** align executor weight limit with the governor ceiling of 4800 ([#844](https://github.com/chrisleekr/binance-trading-bot/issues/844)) ([adad287](https://github.com/chrisleekr/binance-trading-bot/commit/adad2878c4e4303f9fab816a49964fda145547f2))

## [1.12.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.11.0...v1.12.0) (2026-11-29)


### Features

* **momentum:** add deepDip entry trigger and band reference for protective stops ([#838](https://github.com/chrisleekr/binance-trading-bot/issues/838)) ([986e3df](https://github.com/chrisleekr/binance-trading-bot/commit/986e3df85e66b73fcb281f31a44f7aef3f031b47))

## [1.11.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.10.0...v1.11.0) (2026-11-21)


### Features

* **risk:** add max open positions cap, fill-superseded replace result, backtest in-flight cap ([#832](https://github.com/chrisleekr/binance-trading-bot/issues/832)) ([c3dcefc](https://github.com/chrisleekr/binance-trading-bot/commit/c3dcefc771c75a3d583336e5610c0351895b30cd))

## [1.10.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.9.0...v1.10.0) (2026-11-12)


### Features

* **momentum:** add trendQuality entry trigger and break-even lock ([#826](https://github.com/chrisleekr/binance-trading-bot/issues/826)) ([e9c2797](https://github.com/chrisleekr/binance-trading-bot/commit/e9c2797c9f07e93593784d75702342b256cd4848))


### Bug Fixes

* **backtest:** replay on a decision clock with snapshotted, comparable runs ([#827](https://github.com/chrisleekr/binance-trading-bot/issues/827)) ([2ad4671](https://github.com/chrisleekr/binance-trading-bot/commit/2ad4671b5d255566c5cbf00548c3ab43fe83588a))

## [1.9.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.8.0...v1.9.0) (2026-11-05)


### Features

* **momentum:** add MA cluster, exhaustion and OBV lead entry triggers ([#817](https://github.com/chrisleekr/binance-trading-bot/issues/817)) ([04c348d](https://github.com/chrisleekr/binance-trading-bot/commit/04c348d797c47a446607374d8a4051b699f58a99))
* **momentum:** add weekendGap entry trigger and bump dependencies ([#821](https://github.com/chrisleekr/binance-trading-bot/issues/821)) ([7c1cf41](https://github.com/chrisleekr/binance-trading-bot/commit/7c1cf41248fd15ecb1e4248ccdc8281bf818b610))
* **queue:** upgrade BullMQ to 6.5.3 and build job ids with a pipe delimiter ([#822](https://github.com/chrisleekr/binance-trading-bot/issues/822)) ([1aac94d](https://github.com/chrisleekr/binance-trading-bot/commit/1aac94d662fab885b388f6c5980f457c0c536ebe))

## [1.8.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.7.0...v1.8.0) (2026-10-24)


### Features

* **momentum:** add impulse entry, below-trend breakout layer and inverted trend filter ([#811](https://github.com/chrisleekr/binance-trading-bot/issues/811)) ([e1bed83](https://github.com/chrisleekr/binance-trading-bot/commit/e1bed83aaa4801a0cfced6d040d1e40b4e408fe4))
* **momentum:** add relative-strength entry gate and bump Bun to 1.4.4 ([#814](https://github.com/chrisleekr/binance-trading-bot/issues/814)) ([b39d382](https://github.com/chrisleekr/binance-trading-bot/commit/b39d38216f22294b6a930691bd406244f549a59a))

## [1.7.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.6.0...v1.7.0) (2026-10-17)


### Features

* **backtest:** replay within-candle exits minute by minute and fill stops at the trigger ([#800](https://github.com/chrisleekr/binance-trading-bot/issues/800)) ([646f5fb](https://github.com/chrisleekr/binance-trading-bot/commit/646f5fbc1709529310cc89527f7ebe96eae21f4f))
* **momentum:** adopt coins already held and add a breakout entry trigger ([#801](https://github.com/chrisleekr/binance-trading-bot/issues/801)) ([cd3e308](https://github.com/chrisleekr/binance-trading-bot/commit/cd3e3088845312a318ac3adfcafe1e38d43d3b1d))


### Bug Fixes

* **api:** profile-stop snapshot, cost-basis guidance, stateless MCP, local-midnight windows ([#802](https://github.com/chrisleekr/binance-trading-bot/issues/802)) ([2c7e10e](https://github.com/chrisleekr/binance-trading-bot/commit/2c7e10eaa07090199775162c3053ace9fcb9e859))
* **discovery:** hold the symbol cap, keep tradable coins and cushion entry cash ([#804](https://github.com/chrisleekr/binance-trading-bot/issues/804)) ([7c601db](https://github.com/chrisleekr/binance-trading-bot/commit/7c601dbea52c78f6e68aad66f8d044a4c11f3d4a))
* window the live verdict at the baseline pin and make the dashboard readable ([#803](https://github.com/chrisleekr/binance-trading-bot/issues/803)) ([7cdc27d](https://github.com/chrisleekr/binance-trading-bot/commit/7cdc27d0a418990ba5ac490204042f09d6c08114))

## [1.6.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.5.0...v1.6.0) (2026-10-03)


### Features

* **api:** harden sign-in with OIDC single sign-on, rate limits and lockout ([#791](https://github.com/chrisleekr/binance-trading-bot/issues/791)) ([e5cf99a](https://github.com/chrisleekr/binance-trading-bot/commit/e5cf99a1f763c61f9ba613143173a8e9eb213304))
* **auth:** add security settings, security events and their delivery ([#790](https://github.com/chrisleekr/binance-trading-bot/issues/790)) ([f00cc7d](https://github.com/chrisleekr/binance-trading-bot/commit/f00cc7d3fa25a59f4060a549a2f6c02555b1e7f4))
* **mcp:** answer why-no-trade in one read and keep agents connected ([#793](https://github.com/chrisleekr/binance-trading-bot/issues/793)) ([dff50dc](https://github.com/chrisleekr/binance-trading-bot/commit/dff50dcedb597a55594ccdbd1c4f38f3b05e805a))
* **mcp:** expose the bot to AI agents over MCP with OAuth 2.1 ([#789](https://github.com/chrisleekr/binance-trading-bot/issues/789)) ([1284026](https://github.com/chrisleekr/binance-trading-bot/commit/12840261d0729e22858b1abd53a70099d842b324))
* **web:** add the Security settings page, sign-in alerts and operator docs ([#792](https://github.com/chrisleekr/binance-trading-bot/issues/792)) ([c3fe265](https://github.com/chrisleekr/binance-trading-bot/commit/c3fe26543519c64e234fbd10bbc330fcf65ca442))


### Bug Fixes

* **deps:** patch docs toolchain alerts and refresh dependencies ([#797](https://github.com/chrisleekr/binance-trading-bot/issues/797)) ([1d003ef](https://github.com/chrisleekr/binance-trading-bot/commit/1d003ef71f34e2c9d3b1f7e80e8b8d95556dcac9))
* **discovery:** unstick momentum idle slots, dead entry settings, blind diagnosis ([#788](https://github.com/chrisleekr/binance-trading-bot/issues/788)) ([8fcf22e](https://github.com/chrisleekr/binance-trading-bot/commit/8fcf22e901f84918688024a1ab426f7e61dfa208))

## [1.5.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.4.0...v1.5.0) (2026-09-08)


### Features

* **risk:** add loss-streak and drawdown entry breakers beside daily loss ([#777](https://github.com/chrisleekr/binance-trading-bot/issues/777)) ([147f6db](https://github.com/chrisleekr/binance-trading-bot/commit/147f6dbb438d4f6785712da1abc04191e1069515))
* **web:** rebuild trade history around fee-valued statistics ([#779](https://github.com/chrisleekr/binance-trading-bot/issues/779)) ([8f0b10a](https://github.com/chrisleekr/binance-trading-bot/commit/8f0b10afcef9b3ea7e67de0a51440157df373ac0))
* **worker:** add a replace-order decision backed by Binance cancelReplace ([#775](https://github.com/chrisleekr/binance-trading-bot/issues/775)) ([6724972](https://github.com/chrisleekr/binance-trading-bot/commit/6724972c4a6572c55a6487087699a006b093276d))
* **worker:** alert when a held position has no protective stop resting ([#778](https://github.com/chrisleekr/binance-trading-bot/issues/778)) ([1df9d8d](https://github.com/chrisleekr/binance-trading-bot/commit/1df9d8d9c9620546cbcdb138ae4e144174420fe7))


### Bug Fixes

* **strategy:** judge the exchange minimum at the stop's own price ([#776](https://github.com/chrisleekr/binance-trading-bot/issues/776)) ([13ba264](https://github.com/chrisleekr/binance-trading-bot/commit/13ba2642a8af448c78b235b0441c6ec0afe60e99))
* **worker:** prove who placed an order before adopting its fill ([#774](https://github.com/chrisleekr/binance-trading-bot/issues/774)) ([d9d85d5](https://github.com/chrisleekr/binance-trading-bot/commit/d9d85d580a037933a1286a865ae07757fa16d925))

## [1.4.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.3.0...v1.4.0) (2026-08-30)


### Features

* **trading:** pin bindings, drop the always-hold reserve, and record fee basis ([#765](https://github.com/chrisleekr/binance-trading-bot/issues/765)) ([e827f1d](https://github.com/chrisleekr/binance-trading-bot/commit/e827f1d3b9d2c5e5d2f718512b1241dcdf02e0ab))

## [1.3.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.2.0...v1.3.0) (2026-08-23)


### Features

* **discovery:** surface asset-policy aborts to the operator ([#755](https://github.com/chrisleekr/binance-trading-bot/issues/755)) ([8e20233](https://github.com/chrisleekr/binance-trading-bot/commit/8e202332d051d066776518d8f5c86bd88e950782))
* **observability:** alert on the new counters and unit-test the rules ([#757](https://github.com/chrisleekr/binance-trading-bot/issues/757)) ([c7e96a0](https://github.com/chrisleekr/binance-trading-bot/commit/c7e96a06e212aaeb92c692c21f44ab454c423c68))


### Bug Fixes

* **archive:** recover the real exit reason on backfilled cycles ([#756](https://github.com/chrisleekr/binance-trading-bot/issues/756)) ([74790d2](https://github.com/chrisleekr/binance-trading-bot/commit/74790d2080c918fa3765cb2cf68e08249c28992e))
* clear position-scoped state fields on every position close ([#761](https://github.com/chrisleekr/binance-trading-bot/issues/761)) ([7c5ffbc](https://github.com/chrisleekr/binance-trading-bot/commit/7c5ffbc24a97f08f63360a424ff18f82a7a5bc94))
* **worker:** flatten sub-notional dust instead of stranding the position ([#754](https://github.com/chrisleekr/binance-trading-bot/issues/754)) ([6e51c2a](https://github.com/chrisleekr/binance-trading-bot/commit/6e51c2ae93965ccc6fbd8b215da16cd7d2f910b0))

## [1.2.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.1.0...v1.2.0) (2026-08-18)


### Features

* **discovery:** exclude stablecoins and fiat using Binance's own classification ([#750](https://github.com/chrisleekr/binance-trading-bot/issues/750)) ([ee336e3](https://github.com/chrisleekr/binance-trading-bot/commit/ee336e33f2ae77b421b0cfc11e5f5f4651144d93))


### Bug Fixes

* **api,db,web:** bound pool checkouts and statements, scope archive sums by quote ([#749](https://github.com/chrisleekr/binance-trading-bot/issues/749)) ([b0e951b](https://github.com/chrisleekr/binance-trading-bot/commit/b0e951b1dfc4a566574aa269379a09b33ea14415))

## [1.1.0](https://github.com/chrisleekr/binance-trading-bot/compare/v1.0.0...v1.1.0) (2026-08-15)


### Features

* archive cost-basis integrity, symbol permissions, dust cancel, discovery admission ([#735](https://github.com/chrisleekr/binance-trading-bot/issues/735)) ([0e6dbf2](https://github.com/chrisleekr/binance-trading-bot/commit/0e6dbf28de992c330978165d6886a48dfab8ee8f))
* **binance:** add a per-account ORDERS rate governor and deferrable order intents ([#734](https://github.com/chrisleekr/binance-trading-bot/issues/734)) ([4fb27ef](https://github.com/chrisleekr/binance-trading-bot/commit/4fb27efff160bf61c73535558652b2f2dbd12da3))
* **db:** store open conditions in condition_states and harden scoped repo binding ([#731](https://github.com/chrisleekr/binance-trading-bot/issues/731)) ([d84b09f](https://github.com/chrisleekr/binance-trading-bot/commit/d84b09fec20ed2dcb6af500f18d7868ebbf09a2e))
* **profile:** add on-demand profile diagnosis and discovery funnel ([#736](https://github.com/chrisleekr/binance-trading-bot/issues/736)) ([0b0295d](https://github.com/chrisleekr/binance-trading-bot/commit/0b0295d80e676166e7fbcd5aaccdce1023cc5fc7))
* **retention:** move log retention into a config table and add the log surfaces ([#733](https://github.com/chrisleekr/binance-trading-bot/issues/733)) ([7db1faf](https://github.com/chrisleekr/binance-trading-bot/commit/7db1faf050e49d1a69aaac1012570dd67353085e))
* **strategy:** add the price-outside-exchange-band protective-stop blocker ([#737](https://github.com/chrisleekr/binance-trading-bot/issues/737)) ([fb0bffc](https://github.com/chrisleekr/binance-trading-bot/commit/fb0bffc7d5d8f93514dce1730ae373898b8c2164))
* **strategy:** clamp or natively trail a protective stop Binance's price band refuses ([#741](https://github.com/chrisleekr/binance-trading-bot/issues/741)) ([5242ee7](https://github.com/chrisleekr/binance-trading-bot/commit/5242ee7f0908b7a0ba3280aa32cbb092e212a111))


### Bug Fixes

* **ci:** resolve audit and release formatting drift ([#745](https://github.com/chrisleekr/binance-trading-bot/issues/745)) ([8147787](https://github.com/chrisleekr/binance-trading-bot/commit/814778750efa2bdcd258d47a011c66c79e7ad1c3))
* **technicals:** align the rating window and vote rules with TradingView ([#739](https://github.com/chrisleekr/binance-trading-bot/issues/739)) ([a85b135](https://github.com/chrisleekr/binance-trading-bot/commit/a85b1354216c2b84d430c4c94f2d868418911292))
* **web:** hold scroll position while loading and polling, and gate phantom alert metrics ([#716](https://github.com/chrisleekr/binance-trading-bot/issues/716)) ([dbe1157](https://github.com/chrisleekr/binance-trading-bot/commit/dbe1157d6b5116a136903ed353b541e47fab1021))
* **web:** reserve height for every loading branch, gate regressions in CI ([#718](https://github.com/chrisleekr/binance-trading-bot/issues/718)) ([9d14544](https://github.com/chrisleekr/binance-trading-bot/commit/9d14544f7d1983b932167202f2558db010e0af83))
* **worker,contracts,web:** harden diagnosis ladder, discovery funnel, and signal panel ([#744](https://github.com/chrisleekr/binance-trading-bot/issues/744)) ([cdf4c1f](https://github.com/chrisleekr/binance-trading-bot/commit/cdf4c1f0bd3c62e380471284a58fa0540c22a1f7))
* **worker,contracts:** alert when a protective stop never reaches the exchange ([#740](https://github.com/chrisleekr/binance-trading-bot/issues/740)) ([f57791d](https://github.com/chrisleekr/binance-trading-bot/commit/f57791d0100cbcb360c93c30e0b3369111065dd3))
* **worker:** break the retry loop on an order Binance keeps refusing ([#742](https://github.com/chrisleekr/binance-trading-bot/issues/742)) ([ac603db](https://github.com/chrisleekr/binance-trading-bot/commit/ac603db078df0dd08ab090acdc4a0ee85f2d1427))

## 1.0.0 (2026-08-01)

Complete rewrite. Shares a name and a purpose with the v0.x line and nothing else.

### Features

- Strategies are plugins behind a shared contract — trailing-trade, momentum, and rebalance ship, one per profile
- Backtest a configured strategy against historical candles; every run is kept for comparison
- Multi-account, multi-profile: one operator owns N Binance accounts, each running N profiles against its shared wallet
- Crash-only worker with idempotent jobs, per-account Binance rate isolation, and version-aware per-symbol state commits
- `decimal.js` money end to end, lint-enforced at the strategy boundary
- Mobile-first PWA with a per-symbol workspace for market data, signals, orders, and manual overrides
- Slack, Telegram, and webhook notifications behind a common provider contract
- Technical indicator ratings computed in-process, no external scanner

### Notes

- No in-place upgrade from v0.x. The datastore moved to Postgres + TimescaleDB and no migration is provided — treat this as a fresh install. The v0 line is frozen at v0.0.101 (`v0-final`).
- Binance API keys and notifier secrets are stored unencrypted in Postgres, a deliberate single-operator tradeoff. IP-allowlist your Binance key. See the auth threat model in the docs.
