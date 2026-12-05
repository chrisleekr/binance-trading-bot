# Browser demo

The browser demo is the real web app running with no server. `cd apps/web && bun run build:demo` (`vite build --mode demo`) bundles the real UI together with an in-browser fake API, and `.github/workflows/docs.yml` publishes it beside these docs at <https://chrisleekr.github.io/binance-trading-bot/demo/>. Visitors land on the dashboard with no sign-in. The demo is read-only: visitors browse everything and change nothing, so there is nothing to save and nothing to reset, and no real or testnet order is ever placed.

This page is for contributors: how the demo is wired, what keeps it from breaking the real app, and what to do when one of its checks fails on your change.

## How it works

```mermaid
flowchart LR
  AppUi["Real React app"]:::web --> ApiFetch["apiFetch and fetch calls"]:::web
  AppUi --> ProfileSocket["Profile WebSocket"]:::web
  ApiFetch --> FetchPatch["Patched fetch<br/>same-origin /api/* only"]:::demo
  ProfileSocket --> FakeSocket["FakeWebSocket"]:::demo
  FetchPatch --> DemoApi["In-browser Hono app<br/>apps/web/src/demo/server.ts"]:::demo
  DemoApi --> DemoStore["Read projections<br/>apps/web/src/demo/store.ts"]:::demo
  DemoStore --> Engine["Engine snapshot<br/>apps/web/src/demo/engine"]:::demo
  Engine -->|"public candles"| Binance["data-api.binance.vision"]:::ext
  FetchPatch -->|"every other URL"| RealNet["Real network"]:::ext
  classDef web fill:#ecf0f1,color:#2c3e50
  classDef demo fill:#2c3e50,color:#ffffff
  classDef ext fill:#1e5631,color:#ffffff
```

- **Entry.** `apps/web/src/main.tsx` dynamically imports `@/demo` only when `import.meta.env.MODE === 'demo'`. Vite replaces that constant at build time, so a normal build drops the branch and never contains demo code. The demo also skips service-worker registration, so a cached copy never serves a stale build.
- **Routing.** The demo uses hash routing (`/demo/#/accounts/...`), because mkdocs owns the site's `404.html` and a static host cannot fall back to `index.html` for a deep link.
- **Fake API.** `apps/web/src/demo/server.ts` is a Hono app with base path `/api`. Every JSON read goes through `read(path, schema, build)`, which parses the payload with the same `@app/contracts` schema the web call uses. A bad payload logs `[demo] response failed schema validation` and returns 500, so it cannot render silently. The three ndjson exports (audit, logs, trades) are plain handlers that set the API's content type and attachment name.
- **Downloads.** Export buttons are plain links, which a fetch patch never sees. One click listener in `apps/web/src/demo/index.ts` serves same-origin `/api/` links through the fake API and saves the file under the `content-disposition` filename.

## The engine

The trading numbers are not hand-written. `apps/web/src/demo/engine/` loads real Binance public candles, then runs each profile's real strategy over them with `replayPrepared` from `@app/strategy-backtest`. Positions, orders, balances and closed trades are read from each profile's replay result and final state, so a visitor sees what the bot would have done on the latest candles.

- **Accounts and profiles.** `seed.ts` builds the first-visit world from `buildStrategyRegistry()`. "Main account" is live mode and holds one profile per registered strategy, each with that strategy's own `defaultConfig` parsed by its `configSchema`, on three liquid USDT majors of its own handed out in registration order. "Testnet account" is test mode with one profile of the first strategy, so the account switcher and per-account isolation are visible. A strategy registered later gets a profile and symbols with no demo edit. The one exception is a strategy whose defaults trade nothing: `NEEDS_BASKET` in `seed.ts` fills in what rebalance needs (an equal-weight basket over its own symbols, funded with its wallet share, switched on). A registered strategy that cannot be replayed (no `candleInterval` in its config, see `replayBlocker` in `strategy.ts`) is left out of the seed. Profiles always run their strategy's default config from the registry.
- **One wallet per account.** Real profiles of one account draw on the same free balance. The demo cannot replay them jointly, because `replayPrepared` runs one profile at a time, so it partitions instead: each account starts with one fixed quote balance (30,000 USDT for Main, 10,000 for Testnet), and every profile's replay starts with an equal share of it as `initialQuoteBalance` (`profileShare` in `seed.ts`). An account's balances are the sum of its profiles' final balances, so the totals always reconcile and every profile of the account shows the same wallet. This is a deliberate deviation: a real profile can spend more than a share when its siblings are idle, a demo profile cannot.
- **Candles.** `candles.ts` pages through `fetchClosedKlines` from `@app/binance` by start time, and every Binance request goes through `limited` in `candles.ts`, a pool of five in flight. The shared client starts each request's 10 s timeout when the call begins, so a burst queued inside the browser (about 120 pages at once) used to time out on an ordinary connection and the demo silently froze on the bundled snapshot; the pool keeps each request's clock to its time on the wire, and the shared client is unchanged. Candles are loaded once per distinct symbol and series (`needs.ts`), from the earliest start any profile needs, and shared across profiles. The fetch captured before the demo patched the global is the only one that reaches Binance, and its headers are stripped so the browser sends no CORS preflight.
- **Two-stage window.** The first replay covers `WINDOW_DAYS` (1 day), so the page fills fast. Once every profile has a result, the engine loads `EXTENDED_WINDOW_DAYS` (7 days) in the background and replays again, swapping each profile's result in as it lands, so closed trades and the archive have content on live data. If Binance returns less history than asked for, the short window stays. The bundled fallback file holds only the short window. Measured in headless Chromium against the production demo build (`vite preview`) with real Binance, from the development machine, three runs after the request pool below: the first result, the profile in the address bar replayed on 1 day, landed at 3.0 to 3.2 s (the shortest `demo-first-result` mark), the 7-day candles finished loading at 9.8 to 9.9 s with every 7-day replay landed at 11.7 to 12.9 s, and the longest main-thread task was 139 to 144 ms. Before the pool, the same build on the same machine fell back to the frozen snapshot on 3 of 4 runs (both runs throttled to 1.5 Mbps with 150 ms latency, and one of two unthrottled runs, each at 55 requests with `TimeoutError: signal timed out`), while the banner still said live prices. With the pool, three of three unthrottled runs and both throttled runs stayed live; on the throttled link the first result took 15 s and the 7-day replays 46 to 48 s. Almost all the time is network round trips (about 200 requests for the 7-day window across nine symbols), not replay. Seven days is the chosen window because the first paint does not wait for it and it finishes inside a quarter of a minute; remeasure before raising it.
- **Order of work.** Work is serialised, so two loads or replays never race. The profile named in the address bar replays first, then the rest, and each result is published as it lands.
- **Consistent first paint.** Every `/api` read waits in `whenReady` (`engine.ts`) until every profile's first replay has landed, capped at 20 s, so each query caches the same complete world instead of whatever existed when it asked. After the cap the read is answered from the empty snapshot, which the app shows as its normal empty view. Reads wait only while the engine is running, so unit tests and the parity gate are not held.
- **Pacing.** `paceDataSource` yields to the browser about every 16 ms of replay work, so the page stays responsive without a Web Worker. `replayPrepared` in `@app/strategy-backtest` requires both the `paceDataSource` and `yieldToLoop` hooks, so the compiler forces every caller to pass them. `apps/web/__tests__/demo/demo-engine.test.ts` proves `paceDataSource` yields, and `apps/web/__tests__/demo/demo-replay-wiring.test.ts` proves the replay is handed it.
- **Live updates.** Every 60 s the engine fetches the newest minute candles and refreshes prices. When a new decision candle has closed it reloads every series and replays again. Every publish of a replay, the 1-day to 7-day swap included, pushes `symbol-state`, `orders`, `profile-state` and `logs` over the fake WebSocket to every profile with a result, so queries on different pages refetch together. The pre-computed backtests announce themselves with `backtest-complete`.
- **Fallback.** If Binance cannot be reached, the engine uses `fallback-candles.json` and warns once in the console. The file is generated by `bun scripts/demo/snapshot-candles.ts --end-ms=<ms>` for every seeded symbol (the committed one ends at 1796101140000, 2.57 MB raw on one line and about 0.70 MB gzipped), and the browser walk in CI serves Binance from the same file, so CI never touches the network. Regenerate it when the seed's symbols or a strategy's candle needs change, then check that the walk still finds closed trades. The file loads lazily, only on an outage. It also holds every USDT pair's 24-hour change (about 41 KB raw, 794 pairs) for the market breadth. A failed 7-day load keeps the live 1-day market and warns `demo engine: the 7-day history did not load`; only a failed first load, or an outage that persists from the start, uses the snapshot. A recovery from the snapshot to Binance loads the 7-day window and replaces the backtests with its replays; the snapshot's market breadth is cleared at the switch, so the trend card shows its loading state until the live tickers load. The banner reads "Read-only demo" until the engine reports its source, then "Read-only demo · live prices" on live candles and "Read-only demo · prices from <date>" on the snapshot: `index.ts` writes the source to a `data-demo-prices` attribute on the document element and fires a `demo-prices` event, and `demo-banner.tsx` reads it, so app code never imports demo code. The nightly deployed-demo spec fails on any `[demo]` or `demo engine:` warning and asserts the live wording.
- **Backtests.** Each profile has one pre-computed run, served through the same `BacktestListResponse` and `BacktestRunDetailSchema` the real API uses. The run is the engine's own extended replay: its `BacktestResult` and params are served as they are, with the run id derived from the profile (`backtestRunId` in `store.ts`). Until the extended replay lands the run reads as `running`: phase `backfill` while candles load, then the extended replay's own `onProgress` updates (percent, `processed`, `total`) in the run's `progress` and `progressDetail`, also pushed as `backtest-progress`. When `extendWindow` ends, the replays then held become the finished runs and stay frozen, so a 60 s refresh never changes a finished run, except a recovery from the snapshot, which replaces them with the 7-day replays (the old run shows as done until they land, with no progress shown); `backtest-complete` is pushed per profile. If Binance returns no longer history, the run is the short window that did land. Starting, aborting, retrying or deleting a run is refused by the read-only rule, and the AI advisor prompt is the one `NOT_SIMULATED` read.
- **Candle-derived reads.** Public candles carry no order book or trade tape, so depth and recent trades are synthesised from the latest 1-minute candles, and the 24-hour quote volume is estimated as the sum of volume times close. The market trend uses `classifyTrend` and `computeBreadth` from `@app/indicators/market-trend`, the same functions the worker's cron calls; breadth counts every USDT pair on the exchange that rose over the last day, from the all-symbols `GET /api/v3/ticker/24hr` (weight 80, about 1.9 MB raw and 270 KB compressed, CORS open on `data-api.binance.vision`), the same call the worker's cron makes. The engine loads it in the background after the first replay, so it never delays the first result, and refreshes it every 5 minutes (the cron takes it every minute; the browser asks less often because of the size). Until it lands, or when it fails, the trend reads as the API's own warming state; on the snapshot it comes from the frozen tickers. Period windows are UTC only, since the demo accounts' timezone is UTC.

### Logic the demo re-derives

The rule is to import, never copy. These are the places where the demo still mirrors server logic, because the original cannot run in a browser or has no pure form to import.

| Demo code | Mirrors | Why it is not imported |
| --- | --- | --- |
| Wallet partition (`profileShare`) | The account's single Binance wallet | Demo-only, see above |
| Profile dashboard, aggregate, closed trades, equity curve, archive and logs in `store.ts` | Projections in `packages/db` (SQL plus a Redis cache) | They aggregate stored rows; the demo derives the same shapes from each replay. Contract schemas check the shapes, not the figures |
| Closed-trade period windows | The API's SQL windows in the account's timezone | UTC only here |
| Depth, recent trades, 24-hour ticker | Binance's order book, trade tape and ticker | Public candles carry none of them, so they are estimated from candles |
| Breadth input | The worker cron's 24-hour exchange tickers | The function is shared; the demo fetches the same public endpoint through its own pooled browser fetch |
| Rebalance seed basket (`NEEDS_BASKET`) | The create-profile wizard's basket step | Demo-only seeding; a default rebalance config trades nothing |
| Order history, cycles and fills log in `ledger.ts` and `store.ts` | The `orders` table, `fill-adopter`'s cycle rule (a cycle ends on the SELL that empties the position, a remainder under the step size is dust), and the archive's per-asset fees | The ledger is the replay's own order record (`getOrderHistory` in `@app/strategy-backtest`), so a volume-capped exit is one order and one trade, and every filled or cancelled order stays listed. Fees are charged in the quote asset |
| AI provider and backup defaults in `account.ts` | The database column defaults of an untouched install | `packages/db` cannot load in a browser; contract defaults are reused wherever one exists |
| Order, fill, trade and backtest run ids | Database primary keys | Derived from the replay's own content so they stay stable between replays |

## Every call is accounted for

Every request the web app makes is answered one of four ways:

| Answer | Where | Response |
| --- | --- | --- |
| Read handled | a `GET` route in `apps/web/src/demo/server.ts` | the simulated result |
| Read denied | `LIVE_DEMO_DENIED_ROUTES` in `packages/contracts/src/live-demo.ts`, the same list the server's `requireNotDemo` guard is tested against. Reads the app needs to render its normal state (api key, AI provider, ops alerts, backup, sessions, security, notifier registry) are answered earlier from `apps/web/src/demo/account.ts` as the API's secret-free projection, so the deny list only catches what has no safe projection | 403 `FORBIDDEN`, "This is not available in the read-only demo." The hosted live demo says "This action is disabled in the live demo." for the same list |
| Read not simulated | the `NOT_SIMULATED` table in `server.ts`, one reason per row, `GET` only | 403 `FORBIDDEN`, "Not available in the demo yet." |
| Any write | the one rule registered first in `server.ts` for `POST`, `PUT`, `PATCH` and `DELETE` | 403 `FORBIDDEN`, "This demo is read-only. Changes cannot be saved." |

Because the write rule is registered first, no later route can answer a write. An unregistered `GET` returns 501 and logs `[demo] no handler for GET <path>`. Nothing returns 401, because a 401 sends the app to the sign-in page and would hide the missing handler.

## What keeps it honest

| If you... | This fails | Fix |
| --- | --- | --- |
| add a web API read | `no-unmocked-demo-route` in `bun run lint`, which checks every `GET` call site; a write call site needs nothing, the read-only rule covers it | add a demo route, a deny-list entry, or a `NOT_SIMULATED` row with a reason |
| change a response contract | `bun run typecheck`, because demo payloads are typed `satisfies z.input<typeof Schema>`, and the demo lane's schema check at run time | update the demo payload |
| add a WebSocket topic | `bun run typecheck` on `TOPIC_COVERAGE` in `apps/web/src/demo/socket.ts` | mark it `'emitted'` or `{ notSimulated: '<reason>' }` |
| import demo code from a normal path | `scripts/ci/test-demo.sh` step 1, which searches the production bundle for the demo marker | import `@/demo` only from the `MODE === 'demo'` branch in `main.tsx` |
| break a page in the demo | `scripts/ci/test-demo.sh` step 3, a Playwright walk of the demo build with Binance stubbed. It opens every profile of both accounts, checks that a write button shows the read-only message and changes nothing, that every profile has a finished backtest run, and that the header and the home page agree on open positions | fix the handler or payload it names |
| add a `NOT_SIMULATED` row | `apps/web/__tests__/demo/demo-read-only.test.ts` pins the row count and that every row is a `GET` | prefer building the handler; raising the count is a reviewed decision |
| register a strategy the demo cannot replay | nothing fails: it is left out of the seed (`replayBlocker`) | give its config a `candleInterval`, or leave it |

`test-demo.sh` builds the demo and walks it under the deployed base `/binance-trading-bot/demo/`, so a path that only breaks under the Pages prefix fails in CI. It runs as `demo-build` in both `.gitlab-ci.yml` and `.github/workflows/ci.yml`. The nightly workflow's `live-demo` job loads the deployed demo against real Binance, because only that run can see a bad Pages deploy or a Binance API, CORS or regional change. It also fails if a registered strategy has no profile card, or if no card shows a held position or a resting order, so a demo that renders but trades nothing cannot pass.

## Rules

- **Reuse, never copy.** The demo imports real packages. Do not copy logic out of `apps/api` or `apps/worker`. If the demo needs something that lives there, move it to a package first, as was done for `replayPrepared` in `@app/strategy-backtest` and `classifyTrend` and `computeBreadth` in `@app/indicators/market-trend` (the worker's market trend). What cannot move is listed in the table above, with the reason.
- **One state.** Every trading number derives from the engine snapshot and every market number from the loaded candles. Never repeat a number literal across payloads, or two screens will disagree.
- **Demo checks stay in a few files.** `import.meta.env.MODE` may be read only in the files the `MODE` allowlist in `scripts/ci/no-phantom-env-var.sh` names (`main.tsx`, `router.ts`, `demo-banner.tsx`). Adding a file there is a deliberate, reviewed change.

## Run it locally

```bash
cd apps/web && bun run dev:demo
```

Then open <http://localhost:5175/#/>. To run the CI lane:

```bash
bash scripts/ci/test-demo.sh
```
