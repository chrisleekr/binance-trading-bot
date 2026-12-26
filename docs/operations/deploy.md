# Production deploy & operations

Day-two reference. The first-run deploy — clone, `.env`, start, create the operator, connect Binance — is [Install & deploy](../get-started/install.md); this page picks up where that one ends and covers the production overlay, TLS, migrations, and the commands you run afterwards.

The canonical, always-current runbook lives in the repo at [`deploy/README.md`](https://github.com/chrisleekr/binance-trading-bot/blob/main/deploy/README.md) (open it in your clone). It also carries the off-host backup recipe and deeper troubleshooting.

## Production overlay

Production adds three secret files and the production compose overlay on top of the base stack. The bundled Postgres and Redis read their passwords from `deploy/secrets/*` directly rather than from `.env`.

**1. Generate the secret files.**

```bash
mkdir -p deploy/secrets
openssl rand -hex 32 > deploy/secrets/session_secret
openssl rand -hex 32 > deploy/secrets/postgres_password
openssl rand -hex 32 > deploy/secrets/redis_password
chmod 600 deploy/secrets/*
```

**2. Patch `.env` for the api.** The api reads `AUTH_SECRET` and the auth-aware `REDIS_URL` from the environment, so those two have to be mirrored out of the secret files.

```bash
REDIS_PW=$(cat deploy/secrets/redis_password)
sed -i.bak \
  -e "s|^AUTH_SECRET=.*|AUTH_SECRET=$(cat deploy/secrets/session_secret)|" \
  -e "s|^REDIS_URL=.*|REDIS_URL=redis://:${REDIS_PW}@redis:6379|" \
  .env && rm .env.bak
chmod 600 .env
```

**3. Pull the images.** Public Docker Hub repo; `docker login` first only if you hit the anonymous rate limit.

```bash
docker compose -f deploy/compose/docker-compose.yml \
               -f deploy/compose/docker-compose.prod.yml \
               --env-file .env pull
```

**4. Start the production stack.**

```bash
docker compose -f deploy/compose/docker-compose.yml \
               -f deploy/compose/docker-compose.prod.yml \
               --env-file .env up -d
```

## TLS at the edge

The stack serves plain HTTP on `APP_HTTP_PORT` and does not bundle a reverse proxy. Front the `app` service with TLS — Cloudflare Tunnel, an nginx or Traefik host proxy, or a hosted edge. The three reference configurations are in [`deploy/README.md`](https://github.com/chrisleekr/binance-trading-bot/blob/main/deploy/README.md#tls-at-the-edge).

## Upgrading TimescaleDB

A new TimescaleDB image does not upgrade the extension inside an existing database: the image keeps the older extension libraries, and the database goes on running the version it has until you update it. Migrations do not do this (`create extension if not exists` never upgrades). CI and the Testcontainers suites start from fresh databases on the pinned version, so update after every TimescaleDB image bump to keep production on the version the tests run.

From the repo root, after pulling and restarting with the new image:

```bash
dc() { docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.prod.yml --env-file .env "$@"; }
dc stop app   # so no app session is using the old version while it updates
dc exec postgres sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER EXTENSION timescaledb UPDATE;"'
dc exec postgres sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select extversion from pg_extension where extname = '"'"'timescaledb'"'"';"'
dc start app
```

The last query should print the version in the image tag. `ALTER EXTENSION` must be the first command of a new session, which is why `psql` runs with `-X` (it skips `.psqlrc`); otherwise TimescaleDB refuses with "cannot be updated after the old version has already been loaded".

After this update, do not go back to the previous Postgres image: it does not contain the newer extension library, so queries on the database fail. Rolling back the app does not need it. Keep the new Postgres image and roll back only the app image.

Rolling back the app does not undo migrations. Migration `0101` moves a saved `claude-sonnet-5` advisor model to `claude-sonnet-5-6`, which earlier releases cannot use. If you go back past it and Settings shows `claude-sonnet-5-6`, change it to `claude-sonnet-5`, or every new advisor run fails. Leave any other model as it is.

## Database migrations: boot vs. manual

Migrations run **automatically on boot** — the container entrypoint (`apps/server/docker-entrypoint.sh`) runs the idempotent migration runner before the app starts, so a first-time operator does nothing here. Every `api`, `worker`, and `study` container in the split topology runs it before boot. This is safe because `packages/db/src/migrate.ts` holds a Postgres advisory lock for the session: simultaneous starts serialize, and later callers observe the migration ledger rather than racing on DDL. This also prevents a newly deployed worker from referencing an additive column before another role has applied it. The manual offline path, run by hand only when the app is not booting, is:

After this upgrade, refresh any already-open browser tab before relying on Net P/L. Older cached SPA code ignores the additive completeness marker, although the page remains functional.

```bash
docker compose -f deploy/compose/docker-compose.yml \
               -f deploy/compose/docker-compose.prod.yml \
               --env-file .env exec app bun /app/dist/migrate.js
```

```mermaid
flowchart TD
    Start["Container start"]:::io
    Entry["Entrypoint docker-entrypoint.sh"]:::core
    SkipGate{"SKIP_MIGRATIONS=1?"}:::gate
    RoleRun["api / worker / study:<br/>run migrate runner"]:::act
    Lock["Postgres advisory lock<br/>serializes callers"]:::core
    MaintenanceSkip["Explicit offline maintenance:<br/>skip"]:::wait
    AppStart["App starts"]:::act

    Start --> Entry --> SkipGate
    SkipGate -- "no" --> RoleRun --> Lock --> AppStart
    SkipGate -- "yes" --> MaintenanceSkip --> AppStart

    classDef io fill:#2c3e50,color:#ffffff;
    classDef core fill:#1f6f43,color:#ffffff;
    classDef gate fill:#f0ad4e,color:#2c3e50;
    classDef act fill:#1f6f43,color:#ffffff;
    classDef wait fill:#ecf0f1,color:#2c3e50;
```

## Alert rules

`deploy/observability/alerts.yml` ships twenty-five Prometheus alerting rules, in three groups: `binance-trading-bot.workers` for the trading and audit paths, `binance-trading-bot.infra` for the process pressures underneath them, and `binance-trading-bot.auth` for sign-in and security. The auth rules read series the **api** exports, so they need the api scrape job as well as the worker's. Load the file into your Prometheus stack; the Alertmanager, PagerDuty and Slack receiver wiring is yours to own.

`deploy/observability/tests/alerts.test.yml` replays synthetic series through these rules with `promtool test rules`, and `scripts/ci/promtool-lint.sh` runs it on every push. That is not decoration: `promtool check rules` validates syntax only, so a rule whose expression can never evaluate true parses clean and then stays silent forever, which looks exactly like a rule that has not tripped. Four of the cases there exist because a labelled prom-client counter's child does not exist until its first write and is born holding that value — the first sample Prometheus ever sees is a level, not a rise, so `increase()` reads it as zero. Rules over an event whose first increment may be its only one therefore compare the counter against its own value one window ago (`offset`) or read it raw, and the tests fail if anyone converts them back.

Every worker series these rules read is listed on the [Metrics reference](metrics.md), generated from the worker's own metric catalogue. The other `auth_*` series in the `binance-trading-bot.auth` group come from the api and are not in that table.

### Scrape config the rules assume

No rule works against an arbitrary scrape setup. `WorkerDown` matches `up{job="worker"}`, and `job` is not a label the app emits — Prometheus stamps it from the `job_name` **you** choose, so the rule is inert if you name it anything else.

`/metrics` is also not on the public port. Each service exposes it on a separate admin listener, and **at defaults those listeners are unreachable from any other container**: `ADMIN_HOST` and `WORKER_ADMIN_HOST` both default to `127.0.0.1`, which inside a container means that container's own loopback. A Prometheus container on the `internal` network gets connection-refused, and publishing the port does not help either — Docker forwards a published port to the container's IP, not to its loopback.

Widen the bind, and scrape over the compose network:

```bash
# .env — required for Prometheus to reach either admin listener at all
ADMIN_HOST=0.0.0.0
WORKER_ADMIN_HOST=0.0.0.0
```

```yaml
scrape_configs:
  - job_name: 'worker' # WorkerDown matches this exact name
    static_configs:
      - targets: ['app:9101'] # WORKER_ADMIN_PORT
  - job_name: 'api'
    static_configs:
      - targets: ['app:9100'] # ADMIN_PORT
```

Run Prometheus on the `internal` network so those hostnames resolve. In the default single-container `ROLE=all` deployment both listeners live in the same `app` container, which is why both targets share a hostname; in the split topology (`docker-compose.scale.yml`) point each job at its own service.

!!! warning "Do not add 9100 or 9101 to `ports:`"

    `/healthz`, `/readyz` and `/metrics` are **unauthenticated**, and `/metrics` carries per-profile operational detail. Widening the bind to `0.0.0.0` exposes them to the compose network, which is the point; publishing them puts them on your LAN. Keep them off `ports:` and let Prometheus reach them container-to-container. If you must expose them beyond the host — on Kubernetes, say — restrict the port with a NetworkPolicy: a Service is not a firewall.

| Alert | Severity | Fires when |
| --- | --- | --- |
| `WorkerDown` | critical | No `/metrics` scrape from `job=worker` for 2 minutes. v1.0 is single-replica, so trading is halted until the worker recovers. |
| `BinanceWeightExhausted` | critical | `binance_api_weight`, taken as its maximum over the last 90 seconds while the profile is still exported, stays above 4000 for 3 minutes. The gauge is the weight Binance reported on the last order in the current minute, so one high minute does not page; consecutive ones do. Binance limits spot request weight to 6000 a minute and the bot refuses new orders at 4800, so this leaves headroom to reduce profile cadence or pause symbols first. |
| `AuditDrainerBacklog` | warning | For 10 minutes an audit stream's read-but-unpersisted pile kept growing (`audit_consumer_pending` rose over the last 8 minutes) or more than 10000 entries sat undelivered (`audit_consumer_lag`), **or** at least one pass in the last 5 minutes could not measure the backlog for a reason other than trimming (`audit_consumer_lag_unknown{cause!="trimmed-past-group"}` increased, so `probe-failed` or `group-missing`). Postgres unreachable moves `audit_consumer_pending`, not `audit_consumer_lag`: the drainer keeps reading fine and only the persist fails, so entries pile up delivered-but-unacknowledged. Those entries are not lost — a later pass claims them back and persists them — so the alert is about the backlog still growing, not about the level. Audit loss is observational, so this is a warning, not a page. |
| `AuditEntriesTrimmedBeforeDelivery` | warning | An audit stream was trimmed at its approximate entry cap (`XADD MAXLEN ~`, sized by the operator-settable **Trace buffer** in Settings, default 100000) and dropped entries the drainer had never read (`audit_consumer_lag_unknown{cause="trimmed-past-group"}` increased), for 1 minute. Split out of `AuditDrainerBacklog` because it reports loss that has already happened and Redis stops reporting it within minutes of the drainer catching up, so a 10-minute `for` would never see it. A single occurrence pages: the 5-minute range outlasts the 1-minute hold, which is deliberate for loss that waiting cannot recover. |
| `AuditPoisonEntryDropped` | warning | The drainer discarded an audit entry that Postgres rejected on its own (`audit_poison_entries_dropped` increased), for 1 minute. A reclaimed entry that has been redelivered past the delivery ceiling and then fails a solo re-persist, which the drainer reaches by bisecting the failed batch, with a row-deterministic SQLSTATE _while a sibling entry in the same pass is written to Postgres_ is a bad row, not a bad backend, so it is acknowledged away instead of failing every batch it joins forever. The same counter also carries `cause="corrupt-json"` for an entry whose body will not parse, or parses without the fields `action_logs` needs. Under either of those the `action_logs` row will never exist and no other series shows it: the entry leaves the pending list exactly as if it had been written. `cause="no-body"` is the odd one — the reclaim kept claiming an entry back with no body field at all until it crossed the delivery ceiling, so most likely there was never a row to lose, but it is also the one cause whose reply shape the drainer cannot explain, so check whether something else is writing to `audit:*` before treating that as settled either way. Every drop logs a message containing `dropping`, so search the worker logs for that (`corrupt-json` logs at warn, the other two at error) — a `rejected` line carries the entry id and the database error, a `no-body` line the entry id and its delivery count. |
| `AuditEntryReadWithoutBody` | warning | A live read off an audit stream returned an entry with no usable body (`audit_read_no_body` increased), for 1 minute. The shipper always writes a `body` field, so any rise means something else is writing to `audit:*` — or Redis answered in a shape the drainer does not model. **Nothing has been lost at this point**: the entry stays in the pending list, and only if it keeps coming back body-less past the delivery ceiling is it acknowledged away as `AuditPoisonEntryDropped` with `cause="no-body"`. This rule exists because `AuditPoisonEntryDropped` cannot fire until the entry has been reclaimed past its delivery ceiling (5 deliveries), and each reclaim needs the entry to have sat idle for 60 seconds first, so the earliest that second alert can speak is roughly six minutes after the first sighting. Expect both alerts for one persistent entry, minutes apart: the first says the condition started, the second says the drainer gave up. Each sighting logs a warn containing `read an entry with no body` with the stream and entry id — run `redis-cli --no-raw XRANGE` for that id to see what was actually written. Pass `--no-raw` deliberately: redis-cli uses raw output whenever stdout is not a tty (piping to `less`, `grep`, or a file), which would render an unknown writer's bytes to your terminal unescaped. |
| `AuditEntriesStuck` | warning | For 10 minutes the reclaim kept claiming the same audit entries back and neither persisted nor discarded them (`audit_entries_stuck` increased over the last 5 minutes). Nothing is lost yet, but no pass is making progress on those rows and they go for good once the stream is trimmed at its entry cap. This is the one reclaim outcome no other series shows: the reclaim counter only moves on a persist, the drop counter only on a discard, and `audit_consumer_pending` merely holds a floor, which reads exactly like a batch legitimately in flight. The 5-minute range is deliberately shorter than the 10-minute hold, so a single failed pass — a Postgres blip, already covered by `AuditDrainerBacklog` — leaves the range before the hold completes and does not page. |
| `HighTickFailureRate` | critical | More than 5% of ticks threw over 10 minutes (`tick_failures_total` / `tick_total`). A ratio rather than a count, because tick volume scales with the active profile and symbol count; aggregated across profiles, because it asks whether trading as a whole is degraded. `tick_total` counts completed, throttled and thrown ticks alike, so the denominator does not shrink when the failures arrive. |
| `QueueBacklog` | critical | A BullMQ queue held more than 1000 waiting jobs for 5 minutes (`bullmq_queue_wait_jobs`, labelled by `queue`). v1.0 is single-replica, so a backlog cannot be absorbed by scaling out: this is the consumer falling behind, not a burst. The worker samples queue depth once a minute, so the 5-minute hold is five samples. |
| `DBPoolStarved` | critical | Something waited for a Postgres connection for 5 minutes straight (`pg_pool_waiting > 0`). Any waiter at all is the condition — nothing queues on a pool with a connection to give. Compare `pg_pool_idle` against `pg_pool_total` to tell "pool too small for the profile count" from "connections held by slow queries". Scope: sampled by the worker over the **worker** pool only; the api pool has never had a gauge, so api starvation is invisible here. Since checkouts gained a 5s deadline a waiter is ejected rather than queueing, so this can stay silent through a real episode — for the api, watch `http_requests_total{status="503"}` instead, which is a separate pool in a separate process and therefore normally a different incident. |
| `ReconcilePositionRemoved` | critical | The reconciler deleted a position the strategy believed it held (`reconcile_position_removed_total{heldBefore="nonzero"} > 0`, read as a raw level rather than an `increase()`, because a prom-client child is born holding its first write so the rise Prometheus needs to see never happens), by either of its two destructive routes: `flatten-sub-notional-dust` when the wallet backs the position with residue too small to sell, or `prune-phantom-ledger` when no wallet balance backs a cost-basis row at all. Both empty the strategy body **and** delete the `avg_entry_prices` row, and nothing restores that cost basis automatically. The `heldBefore="nonzero"` gate is the whole rule: the same counter also records `heldBefore="zero"`, which is the reconciler converging a row that was already empty after an external sale — routine on ordinary boots, and paging on it is how this alert would get muted. `nonzero` is the case where the bot overruled its own books on evidence assembled from a once-per-profile wallet snapshot and a cached price, either of which can be wrong. No `for:`: the delete has already happened. Reading the raw level means the alert **latches** — the counter never decreases, so it fires until you silence it or the worker restarts, which is honest for an event nothing undoes. A restart clears it silently, so treat a restart during an open instance as an unacknowledged incident. Read the `reconcileHeldQuantity` warn for the symbol, which carries the wallet, the reference price, and the notional floor the decision used. |
| `ReconcileValueBoundDisarmed` | warning | Three or more reconcile passes in two hours reached a dust value bound and could not evaluate it (`reconcile_value_bound_disarmed_total`), so the passes reporting `no-op` for that symbol are not evidence its position is sound. Counted in passes rather than wall-clock because the backstop cron re-runs every 15 minutes: a cold boot legitimately disarms every symbol once, and firing on that would page on every deploy. `reason` routes the fix — `no-reference-price` is a symbol neither the miniTicker cache nor the batched REST fallback could price, `no-min-notional` is a stale exchange-info refresh, `no-wallet-total` is a balance leg Binance returned that would not parse as a finite decimal, which makes the reconciler skip the symbol before any bound is reached. A third emitter shares this series and is not periodic: the operator-triggered `apply-avg-entry-price` job. If the count rose with no boot and no backstop pass to explain it, grep the worker log for `pipeline_apply_avg_entry_price_value_bound_disarmed` on the same symbol — that is an operator saving an entry price against a cold ticker cache, not a sweep, and the pass-counting rationale above does not bound it. |
| `PipelineApplySeedGateStoodDown` | warning | An operator entry-price apply could not evaluate the position seed gate and fell back to the recorded quantity (`pipeline_apply_seed_gate_stood_down_total`). The rule retains `profileId`, `symbol`, and `reason`, holds for 15 minutes, and resolves two hours after the last stand-down. `reason` routes the response: `no-client` means the resolver threw or returned no client, so verify that the account and API-key rows exist, check database health, and inspect `pipeline_apply_avg_entry_price_gate_unavailable` in the worker warning log; `no-symbol-info` means check Redis and the `exchange-info-refresh` job; `bad-symbol-info` means refresh and inspect the cached symbol info; `getaccount-failed` means check API-key validity, the IP allowlist, Binance reachability, and the same worker log. A restart can produce `1` before and after, which no counter-value comparison can distinguish, so the restart arm joins each positive child to `process_start_time_seconds{job="worker"}` on `job` and `instance` before aggregation. This requires the documented worker scrape job name; the process-start branch expires after two hours, while the offset-subtraction arm carries later events. |
| `MomentumExitBlockedByFilters` | warning | A momentum profile tried more than once to close a position and the exchange refused the order because the remaining amount is below `LOT_SIZE.minQty` or `NOTIONAL.minNotional` (`strategy_metric_total{name="momentum.skip", side="exit"}`). **Not bot-recoverable**: the residual is unsellable at any price, so the position and its cost basis stay on the books until the operator dust-converts the coins on Binance or buys enough to clear the minimum. `side="exit"` is load-bearing — the same counter records entry-side sizing skips, which are routine. The rule subtracts the aggregate's own value an hour ago (`X - (X offset 1h or X * 0) > 1`) rather than using `increase()`, so it resolves an hour after the operator clears the residual instead of latching. A series that did not exist an hour ago contributes 0 through the `or` arm, which is what lets a newly born child count without the zero-seed the strategy-agnostic drain cannot give it. Aggregating before the subtraction is load-bearing: a residual can trip `minQty` at one price and `minNotional` at another, and per-series `increase()` would read that split as 0 + 0. A second arm covers worker restarts: prom-client children die with the process while the series identity survives, so the plain subtraction would otherwise go negative and silence the rule for the whole offset window. `ReconcileValueBoundDisarmed` and `DiscoveryAssetPolicyAborting` carry the same counter-value arm. `PipelineApplySeedGateStoodDown` instead joins the counter to the worker process-start series because an equal-value restart is otherwise invisible; `promtool` cases pin all four. |
| `DiscoveryAssetPolicyAborting` | warning | Discovery could not establish its stablecoin/fiat classification and abandoned a profile's cycle (`discovery_asset_policy_abort_total`), leaving that profile's symbol set untouched. Nothing unsafe is admitted — the cycle aborts before any add or remove — but the profile stops rotating silently. The 25-hour range covers the slowest legal `refreshPeriodMs` (86400000): an abort consumes the profile's whole refresh window, so at long periods a shorter range would hold at most one increment and never fire. `cause` routes the fix — the three `*-route-empty` / `no-product-rows` causes mean the Binance product feed changed shape and the projection needs updating, `cross-check-gap` is a stale feed that often clears itself, `empty-admission-map` is a cold exchange-info cache the refresh cron repairs, `product-feed-unreadable` is a reply that is not this catalogue at all. `product-feed-unreachable` is the one cause that can be a transient the bot already recovered from: it stays on this rule because `shouldRun` caps a profile at one abort per refresh period, so a count threshold could never fire on a slow refresh — confirm against the profile page's asset-policy finding before chasing it. |
| `WSDisconnectsHigh` | warning | More than five Binance websocket closes in 15 minutes (`binance_ws_disconnects_total`, counted per account at close, and only for closes the worker did not ask for — disabling a profile or shutting the worker down is not counted, or a deploy would page by itself). One reconnect is routine — Binance cycles a connection every 24 hours, and so does any network blip — while five in a quarter of an hour is a stream that cannot stay up. Warning, not critical: the pool reconnects on its own, so account and order updates are stale for the gap rather than trading being halted. |
| `AuthSignInFailureSpike` | warning | More than 20 failed sign-ins in 15 minutes, held for 5 minutes (`auth_events_total{event="sign-in-failed"}`), password and single sign-on failures together. The per-address limits refuse most password guesses before the check, so volume here means failures are reaching the password check or the identity provider from many addresses. Settings > Security lists each failure's method, address and reason. |
| `AuthAccountLocked` | warning | Password sign-in for an email was locked after repeated wrong passwords (`auth_lockouts_total`). A browser that signed in successfully before is exempt. If the operator is locked out, the reset command with `--clear-lockout` lifts it; see [Locked out?](sign-in-and-security.md#locked-out). |
| `AuthRateLimitBackendDown` | warning | At least one rate limit decision could not reach Redis in the last 5 minutes, held for 2 minutes (`auth_rate_limit_backend_errors_total`). The api falls back to a stricter per-process limiter rather than refusing everyone, so limits still apply, but no longer shared across api replicas. |
| `SingleSignOnUnavailable` | warning | Single sign-on is configured but the identity provider failed the check the api runs at start (`auth_single_sign_on_available == 0`) for 10 minutes. The button is disabled, password sign-in is switched on for that run if nothing else could reach the operator, and the api process exits when the provider answers again so it restarts with the provider registered; in the default `ROLE=all` container that restarts the worker too. That restart depends on the container's restart policy, which `docker-compose.prod.yml` and `docker-compose.scale.yml` set to `unless-stopped`; without one the process stays down. A provider that fails after a healthy start is not re-checked; its failures appear as failed sign-ins. |
| `AuthEventSinkFailing` | warning | Security events could not be written to the audit trail or queued for notification (`auth_event_sink_failures_total`, by `sink`). They are still in the api log, but may be missing from Settings > Security or from notifications. |
| `AuthAlertUndelivered` | critical | The worker could not deliver a security notification (`auth_alert_undelivered_total`, by `category` and `outcome`): `no-notifier` means none is configured or enabled, `failed` means every notifier errored. An intruder deleting notifiers looks exactly like this, which is why it pages. |
| `AgentTokenRejectedSpike` | warning | More than 30 refused AI agent tokens in 15 minutes, held for 5 minutes (`auth_events_total{event="agent-authentication-failed"}`). Refused tokens are not notified one by one, because routine token expiry looks the same; a sustained volume means an agent is stuck on a revoked token or someone is presenting forged ones. |
| `ApiRequestFlood` | warning | The pre-session flood limit refused more than one request a second for 5 minutes (`auth_rate_limited_total{limit=~"anonymous_api\|signed_in_api"}`). The api refuses these before any database work, but a volumetric attack has to be stopped at the proxy. |
| `PasswordCheckSaturated` | warning | Password checks were refused because every hashing slot and the short wait queue were full (`auth_rate_limited_total{limit="password_check_capacity"}`). A distributed sign-in flood causes this, and legitimate sign-ins may be refused with a retry time until it passes. |

`BinanceWeightExhausted` is deliberately unaggregated. The weight header covers the whole API key, so every profile on an account samples the same account-wide number: summing would multiply it by the count of actively trading profiles. Each profile over the ceiling raises its own instance labelled with its `profileId` — group them in Alertmanager if the duplicates are noisy.

!!! note "`BinanceWeightExhausted` can be acted on as read"

    The underlying gauge is written per profile, and the worker now retires that profile's child when the profile is disabled or disposed. Those two cases no longer hold the alert open: the series stops being exported and goes stale on its own, instead of freezing at the last reading until the worker restarts.

    One stale-child route survives. The gauge is only written on a tick that actually reaches Binance, so a profile that stays enabled but stops ticking — every symbol paused, or the kill switch engaged — never reaches teardown and keeps exporting its last reading. That is exactly what this alert's own description tells you to do, so if you pause symbols in response to the page, expect it to stay open until the worker restarts. Cutting the profile's cadence instead lowers the reading on the next tick and lets the rule clear on its own.

    The rule still evaluates the bare gauge, with no tick-activity guard ANDed in. `tick_total` counts every tick — completed, throttled and thrown — so it would be an honest attempt counter, but gating on it would break the rule in the other direction: disabling a profile stops its ticks being enqueued at all, so the guard goes flat exactly when you respond to the page, and Prometheus would send a **resolved** notification for a Binance ban that is still running.

!!! note "What the audit drainer rules cannot see"

    `audit_consumer_pending` recovers late, not immediately. A batch the drainer read but failed to persist is left unacknowledged; the next pass reclaims it with `XPENDING ... IDLE` + `XCLAIM` and persists it, but only once the entry has sat idle for 60 seconds and only up to one claim of 500 entries per stream per pass. The whole claimed batch goes to Postgres in a single statement, and if that statement fails the drainer *bisects* the batch to find the rows it cannot write, so a batch holding one unwritable row still lands the other 499 in that same pass. So during an outage the reading climbs, and after recovery it drains over several passes rather than snapping to zero. The rule alerts on the value *growing* for that reason: a `> N` level threshold would keep firing through a recovery that is already working.

    A drop is possible, but only for a genuinely unwritable row. Exceeding the retry ceiling never discards anything — it admits the batch to the bisect, which splits it until each unwritable row is alone in a statement of its own, because during a long Postgres outage *every* entry exceeds the ceiling and discarding on that basis would destroy the whole backlog.

    The bisect does not always get that far. It is capped at 48 persist statements per stream per pass, and it stops after three if nothing anywhere in the pass was written — the shape of a backend that is simply down, sampled from both ends of the list so one row nobody can classify cannot stall a stream on its own. Whatever the search did not reach keeps its place in the pending list untouched, and is logged once per stream at warn as `audit reclaim search stopped early`, carrying the stream, the count of entries left unsearched (`unresolved`) and why (`reason="probe-budget"` when the cap bound, `reason="no-proven-write"` when the backend looked dead). A flat `audit_consumer_pending` floor with that line in the log is a pass that *declined* to search, not one that searched and found nothing to discard. An entry is discarded only when three things all hold: it has been redelivered past the ceiling itself, a sibling entry in the same pass was *written to Postgres*, and the rejection carries a SQLSTATE that names a fault of the row (class 22 data exception or class 23 integrity constraint violation). The ceiling test is on the entry the bisect isolated, not on the batch: the search reaches entries on their first redelivery, and one rejection is not evidence enough to destroy one of those. The write count is the proof, not the fact that the persist returned: most audit entries are noops that map to zero `action_logs` rows and never open a connection, so they return happily while Postgres is down. The SQLSTATE is the second proof, because a connection reset, a failover or a full connection pool (classes 08, 40, 53, 57) rejects one statement and accepts the next — producing exactly the "failed alone beside a success" shape without the row being at fault. A discard raises `AuditPoisonEntryDropped`. One pass will discard at most 8 rows per stream, however many the search condemned: that many unwritable rows at once is the signature of a systematic rejection — a column that turned `NOT NULL` under a running worker, or a byte sequence the column type refuses — rather than a scattering of individually bad rows, and the rest is worth your look before it is gone. When the cap binds, the remainder stays in the pending list and the pass logs `audit reclaim hit its per-pass drop cap` at error. One consequence to know before you go looking: an unwritable entry with no successfully written sibling — because the list holds only that entry, or only that entry and noops — is never discarded, so the gauge keeps a flat floor. That is the safe direction: flat, so the growth rule stays quiet.

    That alert also covers a second discard route. An entry whose body will not parse as JSON, or that parses but lacks the fields the `action_logs` mapping reads, can never be written by any backend, so it is acknowledged away on sight and counted with `cause="corrupt-json"`; a Postgres rejection counts as `cause="rejected"`. The shape check matters as much as the parse: an unmappable body makes the mapper throw a `TypeError`, which carries no SQLSTATE and so could never be classified by the poison gate, blocking its stream's batch on every pass forever.

    A drop is counted only once its `XACK` has come back clean, so the counter can trail the decision by a pass. If the acknowledgement fails, the entry is still in the pending list and therefore still not destroyed — reporting the drop anyway would claim a loss that has not happened, and would then claim it again on every pass that re-derived it. Nearly always the withheld count is not lost: the entry is still pending, so the next pass reclaims it, reaches the same verdict, and counts it exactly once. The exception is an `XACK` that reached Redis and ran, and then lost its reply to a dropped connection. That entry really did leave the pending list, so nothing re-derives the drop and this counter undercounts by one permanently, with only the `XACK failed` warn to show for it. The trade-off is deliberate and one-directional — this counter measures deliberate destruction of audit rows, so it may only ever undercount while an acknowledgement is in doubt, never inflate.

    Persistence is idempotent for audit entries. The tick producer stamps a stable UUID `tickId`; the drainer requires it, the mapper uses it as the `action_logs.id`, and the insert ignores conflicts only on the existing `(profile_id, time, id)` unique index. If persistence commits but `XACK` fails, reclaiming the same entry finds that conflict, writes no second row, and still acknowledges the Redis entry. The insert's `RETURNING` count includes only new rows, so replay-only success cannot act as proof that Postgres accepted a sibling row.

    `audit_consumer_lag` still carries a stale-child hazard, which `binance_api_weight` no longer does: it is written per stream and nothing retires it, so a stream that stops being probed keeps exporting its last sample until the worker restarts. The growth disjunct on `audit_consumer_pending` is immune by construction — a frozen series has a delta of zero — so a stale child can hold the level disjunct true, never the growth one.

    None of these rules can see a drain loop that stopped running. The unknown-cause counter only counts passes that *ran* and measured nothing; a loop that dies or hangs inside a live worker writes nothing at all, and no series here goes empty to reveal it. `WorkerDown` covers the whole process exiting, not one wedged loop inside it.

### What is not covered

Two failure modes still have no rule, both for want of a series rather than for want of a threshold. They reach you only through the UI or `docker compose logs -f app`:

- **Technicals staleness.** The scanner that exported `technicals_breaker_state` and its siblings was replaced by in-process compute, which writes a fetch-status receipt to a Redis key instead. A rule can read it once a metric exports it.
- **A wedged audit drain loop inside a live worker.** A loop that dies or hangs writes no series at all, and none of the audit rules goes stale-empty to reveal the absence. `WorkerDown` covers the whole process dying, not one stuck loop inside it.

Both are named with their missing series in the comments at the bottom of `alerts.yml`. A CI gate (`no-phantom-alert-metric.sh`) fails the build if a rule names a metric nothing emits, so a rule cannot start reading a series that was never written.

**Metric names and label keys are checked; label values are not.** The gate rejects a selector key the metric does not emit, but it cannot prove an external scrape value such as `job="worker"` is correct. Thresholds and `for:` windows are not checked either: a rule set to `> 100000` is as silent as one naming a phantom. Every top-level observability YAML file is classified, and every discovered rules file is passed to `promtool check rules`. After editing a rule, still confirm it against live data in the Prometheus expression browser and require a non-empty result.

## Common operator commands

Run from the repo root. Each command names the same compose files and `.env` as step 4, because there is no compose file at the root. Backups are taken from Settings > Backup & restore, not from a compose service:

```bash
dc() { docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.prod.yml --env-file .env "$@"; }
dc logs -f app                                       # tail the app
dc run --rm app bun /app/dist/reset-password.js --email <email>  # reset the master password
dc down                                              # stop (volumes preserved)
```

## Changing configuration

Every process-level setting lives in `.env` and takes effect on restart. See [Environment variables](env-vars.md) for the full list. Per-profile trading settings are not environment variables — they live in the database and are edited in the app.
