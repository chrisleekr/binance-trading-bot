// TickHandler: the body of every `tick` job.
//
// 1. chainByKey serialises calls per (profileId, symbol)
// 2. Read snapshot via single Redis pipeline (snapshot-loader)
// 3. Cold-load on miss (PG via repository) + write-through
// 4. Migration check: if registry.version != profile.strategy_version
//      → pg_advisory_xact_lock(hashtext('migrate:'||userId||':'||profileId))
//      → CAS re-read
//      → migrateState({ fromVersion, state })
//      → persist nextState + new version atomically
// 5. strategy.tick(input): pure
// 6. LiveExecutor.applyAll(decisions); see 06.08
// 7. Persist nextState: Redis SET (in MULTI with KV decisions) +
//    Postgres UPDATE (fire-and-await with 100ms timeout)
// 8. PUBLISH events:<u>:<p>  +  XADD events:<u>:<p>:stream MAXLEN ~ 1000
// 9. Audit XADD (audit-shipping hook)
// 10. Metrics

import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import type { Decision, TickOutput, TriggerEvent } from '@app/strategy-core';
import {
  asAccountId,
  asProfileId,
  asUserId,
  ENTRY_HALT_REASONS,
  PROTECTIVE_STOP_UNPLACED_CODE,
  PROTECTIVE_STOP_UNPLACED_PERSISTENCE_MS,
  type ManualOverridePayload,
} from '@app/contracts';
import { entryHaltKeys, profileRepoFromScope } from '@app/db';
import type { TickJobData } from 'queues/job-payloads.js';
import { callAsync } from 'lib/call-async.js';
import { raceDeadline } from 'lib/race-deadline.js';
import type { AppliedDecision } from 'executor/live-executor.js';
import { readRawSnapshot } from './snapshot-loader.js';
import {
  buildOrderRearmKey,
  buildOrderRefusalKey,
  buildProfileTickMetaKey,
} from 'executor/redis-namespace.js';
import type { AuditEntry } from 'audit-shipper/audit-shipper.js';
import { mergeStrategyAudit } from './merge-strategy-audit.js';
import { tickInputDigest } from './tick-input-digest.js';
import { buildTickInput, type BuiltTick, type WrittenCondition } from './build-tick-input.js';
import { errorMessage } from '@app/core/error';
import type { DecisionFailure, TickHandlerDeps, TickResult } from './tick-types.js';
import { applyEntryHalts } from './halt-filter.js';
import {
  acquireLease,
  applyPositionCap,
  POSITION_CAP_RECENT_FILL_WINDOW_MS,
  positionCapKey,
} from './position-cap.js';
import { extractLivePrice, mapEventToTrigger, tickIntervals } from './tick-event.js';
import {
  redisUnavailableSkip,
  symbolDelistedReap,
  symbolNotPermittedRetire,
  throttledSkip,
} from './tick-skip.js';
import {
  DEFAULT_PERSIST_TIMEOUT,
  isOrderRetriable,
  isOverrideKindSupported,
  REARM_TIMEOUT_MS,
  resolveOverrideOrderFate,
  settleOverride,
} from './override-settlement.js';
import { createOverrideTicket } from './override-ticket.js';
import {
  ORDER_REFUSAL_PROBE_MS,
  ORDER_REFUSAL_THRESHOLD,
  ORDER_REFUSAL_TTL_MS,
  orderRefusalGate,
  orderRefusalIdentityKey,
  parseOrderRefusalState,
  transitionOrderRefusal,
  type OrderPlacementOutcome,
  type OrderRefusalTransition,
  type PlacementDecision,
} from './order-refusal-circuit.js';

export type { TickHandlerDeps, TickResult };

// Deadline for the per-tick UI tick-meta Redis SET. Fixed at 100ms: this is a
// Redis (not Postgres) write, so it is unaffected by the storage-latency reasons
// the persist budget is tunable for.
const STAMP_TIMEOUT_MS = 100;

/**
 * How long the re-arm flag survives with no further tick. Several tick periods:
 * long enough that a genuine retry sequence keeps it alive, short enough that a
 * paused profile does not resume weeks later still claiming to be retrying.
 */
const REARM_WINDOW_MS = 900_000;

// A tick this slow carries a timing split on its audit row. A healthy tick is well under a second, so one second marks the ticks worth explaining without adding a field to every row.
const SLOW_TICK_MS = 1000;

/**
 * How long a RECOVERABLE protective-stop refusal has to hold before the operator
 * hears about it. The exchange band tracks a moving reference price, so a stop
 * that falls outside it can come back inside on its own within a few minutes,
 * and paging on every excursion would make the channel unreadable. Measured off
 * the condition span's start, never a tick count: tick cadence is per-profile,
 * so a count would mean a different real duration on every profile.
 *
 * A TERMINAL refusal skips this entirely. No price arms that stop, so waiting
 * cannot fix it and the wait is pure exposure.
 */
export const PROTECTIVE_STOP_BLOCKED_PERSISTENCE_MS = 900_000;

/**
 * The strategy's protective-stop blocker as the handler reads it off the state
 * it just committed. Deliberately the LIVE record rather than the stored
 * condition row: the row's `detail` freezes when the span opens, so its prices
 * would be stale by exactly the interval the alert waits out.
 */
interface ProtectiveStopBlockerView {
  readonly reason: string;
  readonly detail: Readonly<Record<string, unknown>>;
  /** No price can ever satisfy the band, so waiting is not a fix. */
  readonly terminal: boolean;
  /** A working stop is still resting on the exchange; only the re-arm is deferred. */
  readonly guarded: boolean;
}

const readProtectiveStopBlocker = (state: unknown): ProtectiveStopBlockerView | null => {
  if (typeof state !== 'object' || state === null) return null;
  const raw = (state as Record<string, unknown>)['protectiveStopBlocker'];
  if (typeof raw !== 'object' || raw === null) return null;
  const reason = (raw as Record<string, unknown>)['reason'];
  if (typeof reason !== 'string') return null;
  const rawDetail = (raw as Record<string, unknown>)['detail'];
  const detail: Readonly<Record<string, unknown>> =
    typeof rawDetail === 'object' && rawDetail !== null
      ? (rawDetail as Record<string, unknown>)
      : {};
  return {
    reason,
    detail,
    terminal: detail['terminal'] === true,
    guarded: detail['guarded'] === true,
  };
};

/**
 * The exit blocker's live detail off the state this tick just committed, read for the same reason the protective-stop view above is: the stored condition row's `detail` froze when the span opened, so on the aged span this alert waits for it names a stop price the strategy has long since moved past.
 *
 * The reason is deliberately not returned. The condition row written from this same state carries it, and that row is what the alert gates on, so re-testing it here would be a second comparison the first one has already decided.
 *
 * Only the `detail` check decides anything at the call site: reaching it needs an `exit-blocked` row whose code is the unplaced one, and that code was read off THIS same object by the condition writer, which yields a code only when the state and its `exitBlocker` are both shaped objects. The two checks above it restate that proof rather than make it, and they stay because the helper is exercised on its own and because a strategy that publishes a blocker with no `detail` is a real shape this must answer `{}` for.
 *
 * @param state - The `nextState` this tick produced, untyped because the handler is strategy-agnostic and only this one field concerns it.
 * @returns The blocker's detail record, empty when the strategy reported no exit blocker or no detail for it.
 */
const readExitBlockerDetail = (state: unknown): Readonly<Record<string, unknown>> => {
  if (typeof state !== 'object' || state === null) return {};
  const raw = (state as Record<string, unknown>)['exitBlocker'];
  if (typeof raw !== 'object' || raw === null) return {};
  const detail = (raw as Record<string, unknown>)['detail'];
  return typeof detail === 'object' && detail !== null ? (detail as Record<string, unknown>) : {};
};

export const createTickHandler = (
  deps: TickHandlerDeps,
): ((job: Job<TickJobData>) => Promise<TickResult>) => {
  const clock = deps.clock ?? { nowMs: () => Date.now() };
  const rng = deps.rng ?? { next: () => 0 };
  const persistTimeoutMs = deps.persistTimeoutMs ?? DEFAULT_PERSIST_TIMEOUT;
  const listHeldSymbols =
    deps.listHeldSymbols ??
    ((scope, filledSince) => profileRepoFromScope(scope).orders.listHeldSymbols(filledSince));

  return async (job) => {
    const data = job.data;
    const operatorId = asUserId(data.userId);
    const accountId = asAccountId(data.accountId);
    const profileId = asProfileId(data.profileId);
    const symbol = data.symbol;

    return deps.chain.run(`${profileId}:${symbol}`, async () => {
      const startMs = clock.nowMs();

      // The paired release for the bundle-builder's destructive override DEL.
      // Armed by the assembler the moment an override is consumed, disarmed at the
      // settle below, and compensated in the `finally` on every other way out:
      // three rethrowing catches and two graceful skip-returns today, plus
      // whatever gets added later. Compensating INSIDE the chain lock is
      // load-bearing: released first, the next tick for this symbol could consume a
      // newer override and this one's re-arm would then write the stale intent back
      // over an empty key, executing it.
      const overrideTicket = createOverrideTicket({
        redis: deps.redis,
        logger: deps.logger,
        ...(deps.settleOverrideAction ? { settleOverrideAction: deps.settleOverrideAction } : {}),
        ...(deps.notifyOverrideOutcome
          ? { notifyOverrideOutcome: deps.notifyOverrideOutcome }
          : {}),
        ...(deps.findActiveOverride ? { findActiveOverride: deps.findActiveOverride } : {}),
        ...(deps.markOverridePickedUp ? { markOverridePickedUp: deps.markOverridePickedUp } : {}),
        ...(deps.claimOverrideAction ? { claimOverrideAction: deps.claimOverrideAction } : {}),
        ...(deps.releaseOverrideClaim ? { releaseOverrideClaim: deps.releaseOverrideClaim } : {}),
        symbol,
        persistTimeoutMs,
        nowMs: () => clock.nowMs(),
        elapsedMs: () => clock.nowMs() - startMs,
      });

      try {
        // Best-effort stamp of operational tick metadata. Deadline-bounded (see
        // `raceDeadline`): a timeout, a rejection or a synchronous throw here only
        // delays the UI tick-health by one tick and never bubbles to the strategy.
        const stampTickMeta = (latencyMs: number, error: string | null): Promise<void> => {
          // The timeout warn alone cannot tell a blocked event loop from a slow Redis reply. A deadline timer that fires far past STAMP_TIMEOUT_MS ran late, which only a stalled loop causes; one near it means the reply itself was slow. performance.now() is monotonic and cannot throw outside the guard, unlike the injected clock.
          const armedAt = performance.now();
          return raceDeadline(
            // The key builder, the clock read, the ISO format and the serialise all sit
            // inside the thunk: each can throw, and outside it any of them would unwind a
            // tick that has already acted. `latencyMs` and `error` stay caller-supplied,
            // so the callers deriving them from `clock.nowMs()` or `errorMessage(err)`
            // still evaluate those outside the guard.
            () =>
              deps.redis.set(
                buildProfileTickMetaKey(accountId, profileId),
                JSON.stringify({
                  lastTickAt: new Date(clock.nowMs()).toISOString(),
                  lastTickLatencyMs: latencyMs,
                  lastTickError: error,
                }),
              ),
            STAMP_TIMEOUT_MS,
            () => {
              deps.logger.warn(
                {
                  profileId,
                  symbol,
                  deadlineFiredAfterMs: Math.round(performance.now() - armedAt),
                },
                `tick: stampTickMeta exceeded ${STAMP_TIMEOUT_MS}ms (UI tick-health will lag one tick)`,
              );
            },
            (err: unknown) => {
              deps.logger.warn(
                { profileId, symbol, err: err },
                'tick: stampTickMeta failed (UI tick-health will lag one tick)',
              );
            },
          );
        };

        const profile = await deps.resolveProfile(operatorId, accountId, profileId, symbol);
        if (!profile) {
          deps.logger.warn(
            { profileId, symbol },
            'tick: no profile context resolved (profile disabled?)',
          );
          return {
            profileId,
            symbol,
            latencyMs: clock.nowMs() - startMs,
            decisionCount: 0,
            throttled: false,
          };
        }

        const strategy = deps.registry.get(profile.strategyName);
        if (!strategy) {
          throw new Error(`tick: strategy "${profile.strategyName}" not registered`);
        }

        const intervals = tickIntervals(profile.candleInterval);
        const raw = await readRawSnapshot(deps.redis, {
          accountId,
          profileId,
          symbol,
          intervals,
          nowMs: startMs,
        });

        // Read + assemble the TickInput through the assembler: parse-or-
        // cold-load account + open-orders, reconcile + migrate the state
        // slice, source candles + revive indicators, build the market
        // snapshot. A migration failure throws (already logged by the
        // assembler); stamp tick-meta before the job DLQs so the operator
        // sees a diagnosable line, not a bare stack trace.
        const trigger: TriggerEvent = mapEventToTrigger(data);
        let built: BuiltTick;
        try {
          // A symbol this account has no permission to trade is refused by Binance
          // on every order it will ever emit, so it is retired here rather than
          // re-derived and re-refused every tick. Inside the try on purpose: the
          // symbol-info read it needs can itself confirm a delisting, and that
          // throw belongs to the catch below, whose copy is the accurate one.
          //
          // Gated on the two halts the assembler checks before its own symbol-info
          // read, because it now runs ahead of the assembler: an operator who has
          // pulled the kill switch or paused the coin must not have a binding
          // deleted and its WS subscription reconfigured underneath them. The
          // first tick after the halt clears retires it.
          if (raw.killSwitch === null && raw.symbolDisable === null) {
            const notPermittedSkip = await symbolNotPermittedRetire(deps, {
              scope: profile.scope,
              profileId,
              symbol,
              mode: profile.binanceMode,
              latencyMs: clock.nowMs() - startMs,
              nowMs: clock.nowMs(),
            });
            if (notPermittedSkip) {
              const retireLatencyMs = clock.nowMs() - startMs;
              await stampTickMeta(retireLatencyMs, null);
              return { ...notPermittedSkip, latencyMs: retireLatencyMs };
            }
          }
          built = await buildTickInput(deps, {
            profile,
            strategy,
            raw,
            intervals,
            clock,
            rng,
            trigger,
            livePrice: extractLivePrice(data),
            overrideTicket,
          });
        } catch (err) {
          const latencyMs = clock.nowMs() - startMs;
          await stampTickMeta(latencyMs, errorMessage(err));
          // A symbol Binance no longer lists on this profile's mode is a
          // self-healing skip, not a dead-letter: reap the flat unpinned binding
          // and return a graceful skip so the job never retries a symbol that will
          // not come back. Checked before the governor case; a non-delisted error
          // returns null and falls through. `profile` was resolved above.
          const delistSkip = await symbolDelistedReap(err, deps, {
            scope: profile.scope,
            profileId,
            symbol,
            latencyMs,
            nowMs: clock.nowMs(),
          });
          if (delistSkip) return delistSkip;
          // Governor bulk-read backpressure is a self-healing skip, not a job
          // failure: tick-meta stamped above, metric + warn recorded in the helper,
          // the next market event re-ticks. A non-matching error rethrows so a
          // genuine failure still dead-letters.
          const skip = redisUnavailableSkip(err, deps, { profileId, symbol, latencyMs });
          if (skip) return skip;
          throw err;
        }

        // Kill-switch short-circuit. The strategy keeps the WS subscriptions
        // open so a fast resume is possible; we just emit a noop tick.
        if (built.kind === 'kill-switch') {
          deps.metrics?.record('tick_throttled_kill_switch', 1, {
            profileId,
            symbol,
          });
          const killLatencyMs = clock.nowMs() - startMs;
          await stampTickMeta(killLatencyMs, null);
          return throttledSkip({ profileId, symbol, latencyMs: killLatencyMs });
        }

        // Per-symbol pause short-circuit. A paused coin freezes new buy+sell
        // decisions: a silent throttled noop, no action-log, no cancel, no sell.
        // Resting orders stay live; the next event re-ticks once the pause clears.
        if (built.kind === 'symbol-paused') {
          deps.metrics?.record('tick_throttled_symbol_pause', 1, {
            profileId,
            symbol,
          });
          const pauseLatencyMs = clock.nowMs() - startMs;
          await stampTickMeta(pauseLatencyMs, null);
          return throttledSkip({ profileId, symbol, latencyMs: pauseLatencyMs });
        }

        const { input: tickInput, commit, auditBlockers } = built;

        let output: TickOutput<unknown>;
        try {
          // Fail closed on a schema-invalid assembled bundle. The bundle-builder's
          // sub-parsers already degrade bad Redis sub-values to null (fail open);
          // this rejects an ASSEMBLED bundle the strategy cannot consume, i.e. an
          // assembler-drift bug, before it reaches tick(). A throw here is caught
          // below like any tick failure: the job DLQs and state stays uncommitted.
          strategy.bundleSchema.parse(tickInput.bundle);
          // Tick latency alone cannot say whether a saturated event loop is spent inside the plugin or in the handler around it, so the pure call is timed on its own. performance.now() because the injected clock is millisecond-grained and a flat tick can cost less than one.
          const strategyStartedAt = performance.now();
          output = strategy.tick(tickInput) as TickOutput<unknown>;
          deps.metrics?.record('strategy_tick_ms', performance.now() - strategyStartedAt, {
            profileId,
            symbol,
          });
        } catch (err) {
          // A failure at the strategy boundary is deterministic in this override:
          // `tick()` is pure, and an assembler-drift bundle re-assembles the same
          // way, so the next tick would die here too. Compensating with a re-arm
          // would loop a poison override to the TTL, and the symbol would commit no
          // state at all for that window — no trailing sell, no protective stop, on
          // a live position. Mark it before the rethrow so the ticket settles instead.
          overrideTicket.markDeterministicAbort();
          deps.logger.error({ profileId, symbol, err: err }, 'tick threw, DLQ + state untouched');
          await stampTickMeta(clock.nowMs() - startMs, errorMessage(err));
          throw err;
        }
        // When the decision was reached, so a slow tick can be split into deciding and acting.
        const decidedMs = clock.nowMs() - startMs;

        // Record->replay frame trace: capture the verbatim Redis blobs, the
        // live-price override, the trigger, the serialisable profile slice, and the
        // strategy's decisions so this exact tick can be replayed offline and
        // asserted drift-free. Only after tick() succeeds (a thrown tick has no
        // decisions to assert). A true no-op when tracing is off.
        if (deps.frameRecorder) {
          deps.frameRecorder.record({
            raw,
            livePrice: extractLivePrice(data),
            trigger,
            intervals,
            profile: {
              userId: operatorId,
              profileId,
              symbol,
              strategyName: profile.strategyName,
              strategyVersion: profile.strategyVersion,
              candleInterval: profile.candleInterval,
              binanceMode: profile.binanceMode,
              quoteAsset: profile.quoteAsset,
              weightLimit1m: profile.weightLimit1m,
              needsAccountDeployedQuote: profile.needsAccountDeployedQuote,
              config: profile.config,
            },
            decisions: output.decisions,
          });
        }

        // Forward strategy-emitted log entries to the worker logger at the
        // matching level. Strategies are pure (no `console.log` allowed) so
        // they buffer their diagnostics into `output.logs`; without this
        // forwarding step every `tt-technicals-gate-veto`, `tt-manual-order-skipped`,
        // and friends get discarded before reaching Datadog or the operator.
        // Profile + symbol are pinned on every entry so the line is
        // greppable across multi-profile runs.
        for (const entry of output.logs) {
          // Strategy context first, pinned fields second, so an entry that
          // happens to carry its own profileId/symbol (e.g., a tt-cross-symbol
          // log when grid trades land) cannot overwrite the canonical
          // attribution and silently misroute the log in Datadog.
          const ctx = { ...(entry.context ?? {}), profileId, symbol };
          deps.logger[entry.level](ctx, entry.message);
        }

        // Same forwarding step for `output.metrics`. Without it the entries are
        // written by the strategy, returned on the tick output, and then read by
        // nothing — every strategy counter would sit at zero on /metrics, which
        // is indistinguishable from a path that never fired.
        //
        // The entry NAME rides as a label rather than becoming a catalogue member:
        // strategy names are dotted, per-plugin, and some are built at runtime, so
        // no closed union can cover them and an uncatalogued name is dropped
        // silently by the sink.
        for (const entry of output.metrics) {
          // The value is plugin-authored and reaches prom-client's counter, which
          // throws on a negative or infinite increment. This drain runs BEFORE the
          // decisions are dispatched, so an unusable value would abort the tick,
          // rethrow, and — the strategy being deterministic — fail every retry,
          // stranding the symbol unmanaged over an observability side-channel.
          // NaN is dropped too: prom-client stores it without complaint, which
          // poisons the series for good.
          if (!Number.isFinite(entry.value) || entry.value < 0) {
            deps.logger.warn(
              { profileId, symbol, strategy: profile.strategyName, name: entry.name },
              'dropped an unusable strategy metric value',
            );
            continue;
          }
          // Entry tags first, canonical attribution second, so a strategy tag that happens to be called `symbol` cannot misattribute the series. Of the free-form tags only `reason` and `side` are declared on the metric; `cap`, `level`, `regime` and friends are dropped by the sink's label projection on purpose, not by oversight — promoting a tag only one strategy emits multiplies the series count for every strategy.
          //
          // `side` earns its place because without it the entry-path and exit-path emits of one metric name collapse onto a single series, and "is it refusing to open a position or refusing to close one" is the first question asked of these counters — the second being far more urgent than the first. Its value space is small and closed at each emitter, so the cost is a small constant factor rather than the unbounded fan-out the dropped tags carry. This projection is strategy-agnostic by contract: it declares which tag NAMES survive and never which values, so no strategy's vocabulary reaches this file.
          deps.metrics?.record('strategy_metric_total', entry.value, {
            ...(entry.tags ?? {}),
            strategy: profile.strategyName,
            name: entry.name,
            profileId,
            symbol,
          });
        }

        // Entry breakers: when the portfolio-risk cron has flagged this profile on any of the three (the daily loss limit, the loss-streak guard, or the drawdown guard), suppress new BUY orders while that flag stands. SELLs, cancels, and events still flow so exits and protective stops keep running. Fail-open, see `applyEntryHalts`. Each flag self-clears on its own TTL: the daily one at the next UTC day, each guard after its configured pause. These three are the only things that pause buys — config-proof and edge-decay are advisory (dashboard + heads-up), never a halt.
        const decisions: readonly Decision[] = output.decisions;
        const halt = await applyEntryHalts(
          deps.redis,
          entryHaltKeys({ accountId, profileId }),
          decisions,
          deps.logger,
          { profileId, symbol },
        );
        // The cap decides over every symbol's held state at once, so the count and the applyAll that makes it true must not interleave with a sibling symbol's tick: both could read "one slot left" and both enter. The lease is a per-profile in-process chain key taken while already inside this symbol's chain, never the reverse. An operator override is an explicit order and is exempt, so a tick carrying one takes no lease and does no read. The cap off (0) costs neither.
        let releaseCap: () => void = () => undefined;
        let keptDecisions = halt.kept;
        let capDropped: readonly Decision[] = [];
        const carriesOverride =
          (tickInput.bundle as { override?: ManualOverridePayload | null }).override != null;
        if (
          profile.maxOpenPositions > 0 &&
          !carriesOverride &&
          halt.kept.some(
            (d) =>
              (d.type === 'place-order' || d.type === 'replace-order') && d.intent.side === 'BUY',
          )
        ) {
          releaseCap = await acquireLease(deps.chain, positionCapKey(profileId));
          try {
            const heldSymbols = await listHeldSymbols(
              profile.scope,
              new Date(clock.nowMs() - POSITION_CAP_RECENT_FILL_WINDOW_MS),
            );
            const capped = applyPositionCap(
              halt.kept,
              symbol,
              new Set(heldSymbols),
              profile.maxOpenPositions,
            );
            if (capped.dropped.length > 0) {
              // Routine while the profile sits at its limit and repeats every tick the signal holds, so debug plus a counter rather than a warn.
              deps.metrics?.record('tick_throttled_position_cap', 1, { profileId, symbol });
              deps.logger.debug(
                { profileId, symbol, held: capped.held, max: profile.maxOpenPositions },
                'position cap reached — new BUY suppressed',
              );
              keptDecisions = capped.kept;
              capDropped = capped.dropped;
            }
          } catch (err) {
            deps.logger.warn(
              { profileId, symbol, err },
              'position cap held-symbols read failed — proceeding without cap',
            );
          }
        }
        // A throw between taking the lease and the release `finally` below would hold the profile's key forever and wedge every later entry of every symbol of the profile, so this stretch releases on its own way out too.
        let refusalState: ReturnType<typeof parseOrderRefusalState>;
        let placementDecision: PlacementDecision | undefined;
        let refusalGate: { readonly defer: boolean; readonly probe: boolean };
        try {
          refusalState = parseOrderRefusalState(raw.orderRefusal);
          placementDecision = keptDecisions.find(
            (decision): decision is PlacementDecision =>
              decision.type === 'place-order' || decision.type === 'replace-order',
          );
          refusalGate =
            refusalState !== undefined && placementDecision !== undefined
              ? orderRefusalGate(refusalState, placementDecision, clock.nowMs())
              : { defer: false, probe: false };
        } catch (err) {
          releaseCap();
          throw err;
        }
        // Did an earlier tick for this (profile, symbol) leave an order un-placed and
        // its state un-advanced? Then this tick is that retry, and the audit says so.
        // Read as part of the tick's opening snapshot pipeline rather than as its own
        // round-trip here: this flag is audit attribution, never a decision input, and
        // the only writer is this same handler strictly further down, so the earlier
        // read observes the identical value.
        const wasRearmed = typeof raw.orderRearm === 'string';

        // Hand the executor the ownership proof this tick already resolved, plus
        // the config scalars it already read, so the bindings build reuses both
        // instead of re-running `scopeProfile` and re-reading `profile.findById`.
        //
        // `applyAll` fails CLOSED on a contract violation (a tick emitting more than
        // one place-order): it throws before transmitting anything. Stamp tick-meta
        // so the DLQ line is diagnosable — mirroring the strategy.tick() DLQ path —
        // then RE-THROW so the job fails and the state stays un-committed. applyAll
        // already logged the cause with profile attribution, so no second log here.
        let applied: readonly AppliedDecision[];
        // The override's row is the arbiter of the race with an operator cancel, and
        // this is where the verdict is enforced. `false` means the row is no longer
        // ours to act on: the operator cancelled it, or the claim could not be
        // confirmed and the cancel route's delete guard is therefore still open.
        //
        // The WHOLE tick stands down, not just the override's own decisions. The
        // simpler rule is also the safer one: the strategy's decisions were derived
        // from a bundle carrying an override that turned out not to be ours, so the
        // next tick should re-derive them from state rather than this one dispatching
        // a subset of them. Positioned before `markOrderAttempted()` so compensation
        // still sees `orderAttempted === false` and can hand the override back; state
        // is not committed and the audit is not published until further down, so
        // returning here leaves nothing half-applied.
        try {
          if (!(await overrideTicket.whenClaimed())) {
            deps.metrics?.record('tick_throttled_override_claim', 1, { profileId, symbol });
            const claimLatencyMs = clock.nowMs() - startMs;
            await stampTickMeta(claimLatencyMs, null);
            return throttledSkip({ profileId, symbol, latencyMs: claimLatencyMs });
          }
          // Past this line an order may be on the wire, so an abort can no longer
          // re-arm the override: the next tick would place a second one under a fresh
          // clientOrderId, which Binance's open-order dedup does not catch. Coarse on
          // purpose (any placement — a `place-order` or a `replace-order`, not just the
          // override's) — the same fail-safe the defer path applies, and for the same
          // reason: no plugin is trusted to have stamped the override id on the order it
          // emitted. `cancel-order` alone does not trip it, matching that same scoping:
          // nothing can be left resting.
          if (placementDecision !== undefined && !refusalGate.defer) {
            overrideTicket.markOrderAttempted();
          }
          // That marker also started the pick-up breadcrumb, and this is the last point
          // at which it is still worth having: past here an order may be on the wire,
          // and a crash then must not leave a row that reads "no tick ever ran inside
          // the window". Bounded and non-throwing, so the worst it can cost a dispatch
          // is the persist budget; a tick that emitted no order stamps nothing and this
          // resolves immediately.
          await overrideTicket.whenPickedUpStamped();
          try {
            applied = await deps.executor.applyAll(
              { userId: operatorId, profileId, clock, strategyName: strategy.name },
              accountId,
              keptDecisions,
              profile.scope,
              { quoteAsset: profile.quoteAsset, weightLimit1m: profile.weightLimit1m },
              refusalGate.defer ? { deferRepeatedRefusal: true } : undefined,
            );
          } catch (err) {
            await stampTickMeta(clock.nowMs() - startMs, errorMessage(err));
            throw err;
          }
        } finally {
          releaseCap();
        }

        // What happened to the ORDER decisions. `applyAll` stops the chain at the
        // first failed order and records every decision behind it as skipped, so the
        // first failure here is the real one and the rest are its bystanders.
        const orderFailure = applied.find(
          (a) =>
            (a.decision.type === 'place-order' ||
              a.decision.type === 'cancel-order' ||
              a.decision.type === 'replace-order') &&
            a.result.ok === false,
        );
        const failure: DecisionFailure | undefined =
          orderFailure && orderFailure.result.ok === false ? orderFailure.result : undefined;
        const willRetry = failure !== undefined && isOrderRetriable(failure);
        const rearmKey = buildOrderRearmKey(profileId, symbol);

        // Whether it is SAFE to commit turns on THE PLACEMENT, and on its `phase`
        // ALONE. Two separate traps here:
        //
        //  - Not on the FIRST failed order. A batch shaped [cancel(stop), MARKET
        //    SELL] with a FLAT nextState — a contract the executor must still handle,
        //    though both strategies now fuse that pair into one `replace-order` — is
        //    the case that bites. A cancel that dies on a transport error returns
        //    `ambiguous`; the chain breaks and the SELL is stamped SKIPPED — never
        //    transmitted. Reading the CANCEL's phase would say
        //    "accepted/ambiguous ⇒ commit", and the bot would record itself flat while
        //    the coin is still in the wallet and its stop may still be resting. The
        //    question `nextState` hangs on is whether the ORDER IT ASSUMED WAS PLACED
        //    was placed. `applyAll` throws before applying anything if a tick emits
        //    more than one place-order, so there is at most one such decision to ask.
        //  - Not on `retryable`. That answers a different question — would a retry ever
        //    succeed — and the two are orthogonal. A SELL refused -1013 / -2010 (both
        //    non-retryable) never executed, so the flat state is a LIE either way.
        const placement = applied.find(
          (a) =>
            (a.decision.type === 'place-order' || a.decision.type === 'replace-order') &&
            a.result.ok === false,
        );
        const placementResult: DecisionFailure | undefined =
          placement && placement.result.ok === false ? placement.result : undefined;
        const orderDidNotExecute =
          placementResult !== undefined &&
          (placementResult.phase === 'pre-call' || placementResult.phase === 'rejected');
        // Only when no placement survived: a kept placement may have landed, and un-advancing then would double it on the next tick.
        const placementSuppressed =
          placementDecision === undefined &&
          [...halt.dropped, ...capDropped].some(
            (d) => d.type === 'place-order' || d.type === 'replace-order',
          );
        let refusalTransition: OrderRefusalTransition | undefined;
        let persistedRefusalEvent: OrderRefusalTransition['event'] = null;
        if (refusalState !== undefined) {
          const placementIndex = applied.findIndex(
            (item) =>
              item.decision.type === 'place-order' || item.decision.type === 'replace-order',
          );
          const appliedPlacement = placementIndex < 0 ? undefined : applied[placementIndex];
          const blockedByEarlierOrder =
            placementIndex > 0 &&
            applied
              .slice(0, placementIndex)
              .some(
                (item) =>
                  (item.decision.type === 'place-order' ||
                    item.decision.type === 'cancel-order' ||
                    item.decision.type === 'replace-order') &&
                  !item.result.ok,
              );
          let outcome: OrderPlacementOutcome | null = null;
          if (placementDecision !== undefined) {
            if (refusalGate.defer) {
              outcome = { kind: 'circuit-deferred', decision: placementDecision };
            } else if (
              appliedPlacement === undefined ||
              (appliedPlacement.result.ok === false && appliedPlacement.result.deferred === true) ||
              blockedByEarlierOrder
            ) {
              outcome = { kind: 'not-attempted', decision: placementDecision };
            } else {
              outcome = {
                kind: 'result',
                decision: placementDecision,
                result: appliedPlacement.result,
              };
            }
          }

          refusalTransition = transitionOrderRefusal(refusalState, outcome, clock.nowMs());
          const refusalKey = buildOrderRefusalKey(accountId, profileId, symbol);
          const needsWrite =
            refusalTransition.state === null
              ? raw.orderRefusal !== null
              : refusalTransition.state !== refusalState;
          let refusalStatePersisted = !needsWrite;
          if (needsWrite) {
            await raceDeadline(
              async () => {
                if (refusalTransition?.state === null) {
                  await deps.redis.del(refusalKey);
                } else if (refusalTransition?.state !== undefined) {
                  await deps.redis.set(
                    refusalKey,
                    JSON.stringify(refusalTransition.state),
                    'PX',
                    ORDER_REFUSAL_TTL_MS,
                  );
                }
                refusalStatePersisted = true;
              },
              REARM_TIMEOUT_MS,
              () => {
                deps.logger.warn(
                  { profileId, symbol },
                  'tick-handler: order refusal state write timed out; diagnosis will retry next tick',
                );
              },
              (err: unknown) => {
                deps.logger.warn(
                  { profileId, symbol, err },
                  'tick-handler: order refusal state write failed; diagnosis will retry next tick',
                );
              },
            );
          }
          persistedRefusalEvent = refusalStatePersisted ? refusalTransition.event : null;

          const recordOrderRefusalCondition = deps.recordOrderRefusalCondition;
          if (refusalStatePersisted && recordOrderRefusalCondition) {
            const openState =
              refusalTransition.state?.count === ORDER_REFUSAL_THRESHOLD
                ? refusalTransition.state
                : null;
            try {
              await recordOrderRefusalCondition(profile.scope, {
                symbol,
                code: openState === null ? null : String(openState.rejection.code),
                ...(openState === null
                  ? {}
                  : {
                      changeKey: orderRefusalIdentityKey(openState),
                      detail: {
                        request: openState.request,
                        rejection: openState.rejection,
                        threshold: ORDER_REFUSAL_THRESHOLD,
                        probeEveryMs: ORDER_REFUSAL_PROBE_MS,
                      },
                    }),
                now: new Date(clock.nowMs()),
                msg:
                  openState === null
                    ? `${symbol}: order refusal loop cleared`
                    : `${symbol}: Binance repeatedly refused the same order (${openState.rejection.code})`,
              });
            } catch (err) {
              deps.logger.warn(
                { profileId, symbol, err },
                'tick-handler: order refusal condition write failed; retrying next tick',
              );
            }
          }

          const probeResult =
            refusalGate.probe && outcome?.kind === 'result' ? outcome.result : undefined;
          if (persistedRefusalEvent === 'tripped') {
            deps.logger.warn(
              {
                profileId,
                symbol,
                code: refusalTransition.state?.rejection.code,
                msg: refusalTransition.state?.rejection.msg,
              },
              'tick-handler: repeated Binance order refusal circuit tripped',
            );
          } else if (probeResult && (probeResult.ok || probeResult.phase !== 'pre-call')) {
            deps.logger.info(
              {
                profileId,
                symbol,
                ok: probeResult.ok,
                ...(probeResult.ok ? {} : { phase: probeResult.phase }),
              },
              'tick-handler: probed a repeatedly refused Binance order',
            );
          }

          if (
            persistedRefusalEvent !== null &&
            refusalTransition.state?.count === ORDER_REFUSAL_THRESHOLD &&
            deps.notifyOrderRefusalLoop
          ) {
            const notify = deps.notifyOrderRefusalLoop;
            const openState = refusalTransition.state;
            void callAsync(() =>
              notify({
                operatorId,
                accountId,
                profileId,
                symbol,
                identityKey: orderRefusalIdentityKey(openState),
                request: openState.request,
                rejection: openState.rejection,
                probe: persistedRefusalEvent === 'probe-refused',
              }),
            ).catch((err: unknown) => {
              deps.logger.warn(
                { profileId, symbol, err },
                'tick-handler: could not notify the operator about an order refusal loop',
              );
            });
          }
        }
        let writtenConditions: readonly WrittenCondition[] = [];

        // Commit the per-symbol slice through the load handle: PG-first
        // two-column write stamped at the version the read settled on (the
        // closure captured it, NOT a blind `strategy.version`), then a Redis
        // cache refresh. The PG write is raced against `persistTimeoutMs`; a
        // stalled persister degrades to a warn so the tick continues.
        //
        // UNLESS the order provably never executed. Then the state is deliberately
        // left UN-ADVANCED: a strategy that now believes its stop is armed would
        // never emit it again, so committing `nextState` would bury the failure
        // permanently. The un-advanced state makes the next tick recompute from fresh
        // market data and re-emit the order. THAT is the retry — there is no replay
        // queue and there must not be one, because a replayed order is a stale-priced
        // order. `willRetry` (which also weighs `retryable`) decides only whether we
        // ADVERTISE a retry: the audit flag and the alert wording.
        //
        // A BUY the entry halt or position cap dropped leaves state un-advanced too, because the strategy's state assumed the entry was placed, and no re-arm flag or warning is raised because nothing failed.
        //
        // On `accepted` / `ambiguous` the order may be LIVE on the exchange, so the
        // state that assumed it landed is the truthful one and we COMMIT — re-issuing
        // from an un-advanced state would double the order.
        if (orderDidNotExecute || placementSuppressed) {
          if (orderDidNotExecute && !refusalGate.defer) {
            deps.logger.warn(
              {
                profileId,
                symbol,
                phase: placementResult.phase,
                retryable: placementResult.retryable,
                reason: placementResult.reason,
                // The order the tick could not place is not always the one that FAILED:
                // a broken cancel skips the placement behind it.
                ...(failure !== undefined && failure !== placementResult
                  ? { blockedBy: failure.reason }
                  : {}),
              },
              'tick-handler: an order never reached the exchange — state left un-advanced so the next tick re-issues it',
            );
          }
          // The blockers are still recorded even though the body is not. An OPEN
          // blocker describes what the strategy EVALUATED this tick, so it is
          // truthful on a deliberately un-advanced state — and withholding it
          // would leave every span start unknown for as long as the placement
          // keeps failing, which for a shed order budget is a designed steady
          // state, not a blip. Only open ones, hence 'evaluated': the body was
          // thrown away, and the exit paths null these fields optimistically
          // before the order is known to have landed, so recording a clear would
          // delete a row the persisted state still implies.
          writtenConditions = await auditBlockers(output.nextState, 'evaluated');
          if (orderDidNotExecute) {
            await raceDeadline(
              () => deps.redis.set(rearmKey, '1', 'PX', REARM_WINDOW_MS, 'NX'),
              REARM_TIMEOUT_MS,
              () => {
                deps.logger.warn(
                  { profileId, symbol },
                  'tick-handler: could not flag the order re-arm (visibility only; the retry still happens)',
                );
              },
              (err: unknown) => {
                deps.logger.warn(
                  { profileId, symbol, err: err },
                  'tick-handler: could not flag the order re-arm (visibility only; the retry still happens)',
                );
              },
            );
          }
        } else {
          writtenConditions = await commit(output.nextState, persistTimeoutMs);
          // Every order decision this tick landed: the retry sequence, if there was one, is over. Skip the DEL only when the read succeeded and found the flag unset (this handler is its only writer, so the DEL would be a no-op round trip that turned Redis latency into warns on every ordinary tick); an errored read cannot tell, so it still clears.
          if (failure === undefined && raw.orderRearm !== null) {
            await raceDeadline(
              () => deps.redis.del(rearmKey),
              REARM_TIMEOUT_MS,
              () => {
                deps.logger.warn(
                  { profileId, symbol },
                  'tick-handler: could not clear the order re-arm flag',
                );
              },
              (err: unknown) => {
                deps.logger.warn(
                  { profileId, symbol, err: err },
                  'tick-handler: could not clear the order re-arm flag',
                );
              },
            );
          }
        }

        // Loud, but not once per tick: a stop the exchange keeps refusing fails the
        // same way every tick, and the throttle behind this dep collapses the repeat.
        // Fire-and-forget — the notify fans out to Postgres and N outbound webhooks,
        // and it fires exactly when the network is already misbehaving, the worst
        // possible moment to hold the per-(profile, symbol) chain lock waiting on it.
        // A deferred batch is excluded: nothing failed, the resting stop is
        // still protecting, and the next tick re-emits. Alerting on it would
        // train the operator to ignore the one channel that carries real
        // order failures. A result superseded by a fill is excluded too: the
        // stop already closed the position, so nothing is unguarded.
        if (
          failure !== undefined &&
          failure.deferred !== true &&
          failure.supersededByFill !== true &&
          orderFailure !== undefined &&
          persistedRefusalEvent !== 'tripped' &&
          persistedRefusalEvent !== 'probe-refused' &&
          deps.notifyOrderFailed
        ) {
          const notify = deps.notifyOrderFailed;
          const decisionType = orderFailure.decision.type;
          if (
            decisionType === 'place-order' ||
            decisionType === 'cancel-order' ||
            decisionType === 'replace-order'
          ) {
            void callAsync(() =>
              notify({
                operatorId,
                accountId,
                profileId,
                symbol,
                decisionType,
                result: failure,
                willRetry,
              }),
            ).catch((err: unknown) => {
              deps.logger.warn(
                { profileId, symbol, err: err },
                'tick-handler: could not notify the operator that an order failed',
              );
            });
          }
        }

        // A protective stop the exchange band refuses is DEFERRED, not attempted,
        // so nothing above can catch it: no order is sent, nothing fails, and the
        // block above stays silent while the coin may be sitting with nothing
        // under it. This is the only place that says so.
        //
        // `guarded` outranks `terminal`: a working stop is still resting on the
        // exchange and only the re-arm is deferred, which is not an operator
        // problem and would train them to ignore the naked case. Fire-and-forget
        // for the same reasons as the order-failed alert above.
        //
        // Scoped to the BAND refusal, and only that one. The message below tells the operator to widen the stop offset, which is the wrong instruction for a base-sizing refusal. `terminal` is published by the band classifier alone, and `guarded` by the band classifier and the full-size refusal (which leaves any resting stop in place and reports whether it still covers the holding); the foreign-lock and partial-size refusals publish neither, so an absent `guarded` there would be taken as "nothing is protecting this". The CONDITION row stays generic for all four reasons; it is the notification, whose copy tells one story, that is narrowed here, and the sizing reasons still owe an alert of their own.
        // Whether the band alert below passed its TICK-SIDE gate, which is not the same as a band blocker existing: most of them are guarded, sub-window, or a reason that alert does not cover. It is not proof of delivery either — the send is fire-and-forget and the notifier's own hourly window can still drop it — but that window is the same hour and keyed on the same coin as the unplaced one below, so a dropped band send means the operator has already been told about this coin inside the hour. Suppressing on the gate rather than on delivery is therefore what keeps the unplaced alert from being a second page about one position.
        let bandAlertFired = false;
        const stopBlocker = readProtectiveStopBlocker(output.nextState);
        if (
          stopBlocker !== null &&
          stopBlocker.reason === 'price-outside-exchange-band' &&
          !stopBlocker.guarded &&
          deps.notifyProtectiveStopBlocked
        ) {
          const sinceMs =
            writtenConditions.find((w) => w.condition === 'protective-stop-blocked')?.sinceMs ??
            null;
          // Terminal fails OPEN on an unknown span: a lost condition write is a
          // Postgres blip, and letting it mute an unguarded position would make
          // the alert least reliable exactly when the system is already unwell.
          const heldLongEnough =
            sinceMs !== null && clock.nowMs() - sinceMs >= PROTECTIVE_STOP_BLOCKED_PERSISTENCE_MS;
          if (stopBlocker.terminal || heldLongEnough) {
            bandAlertFired = true;
            const notify = deps.notifyProtectiveStopBlocked;
            void callAsync(() =>
              notify({
                operatorId,
                accountId,
                profileId,
                symbol,
                reason: stopBlocker.reason,
                detail: stopBlocker.detail,
                terminal: stopBlocker.terminal,
                sinceMs,
              }),
            ).catch((err: unknown) => {
              deps.logger.warn(
                { profileId, symbol, err: err },
                'tick-handler: could not notify the operator that a protective stop could not be placed',
              );
            });
          }
        }

        // The block above reports one named CAUSE — the exchange's price band refuses the stop. This one reports the OUTCOME: whatever the cause, the position is held and nothing is resting on the exchange that would sell it. That covers every refusal the band classifier never sees, and it is the state the strategy re-reports on every tick without anything ever escalating it.
        //
        // Only the duration separates it from an entry that opened a second ago, so the span is the whole signal — which makes picking the row that dates it the whole job. The CODE is the gate, not the condition: `AUDITED_BLOCKERS` writes exactly one `exit-blocked` row per symbol per tick whatever the reason is, so matching on the condition alone would hand this the span of a `priced-stop-resting` row and page the operator about a fully guarded position. Reading the code off the row rather than re-testing the live state keeps one comparison: the row that dates the span is the row that has to be about this state, and a second test against the state would be a guard the first one already decided.
        const unplacedSinceMs = writtenConditions.find(
          (w) => w.condition === 'exit-blocked' && w.code === PROTECTIVE_STOP_UNPLACED_CODE,
        )?.sinceMs;
        // Fails CLOSED on an undated span, unlike the band alert above. That one has `terminal`, an independent span-free signal that something is permanently wrong, so it can fire without an age. There is no such signal here: without the span this is indistinguishable from the tick right after an entry, and firing anyway would page on every new position each time `recordCondition` threw and `createBlockerAudit` swallowed it. The row is re-read next tick, so a lost write costs one tick of delay, not the alert.
        //
        // Suppressed when the band alert already went out this tick: both describe the same unguarded coin, and the band one carries the more specific instruction.
        if (
          unplacedSinceMs !== null &&
          unplacedSinceMs !== undefined &&
          !bandAlertFired &&
          clock.nowMs() - unplacedSinceMs >= PROTECTIVE_STOP_UNPLACED_PERSISTENCE_MS &&
          deps.notifyProtectiveStopUnplaced
        ) {
          const notify = deps.notifyProtectiveStopUnplaced;
          void callAsync(() =>
            notify({
              operatorId,
              accountId,
              profileId,
              symbol,
              sinceMs: unplacedSinceMs,
              detail: readExitBlockerDetail(output.nextState),
            }),
          ).catch((err: unknown) => {
            deps.logger.warn(
              { profileId, symbol, err: err },
              'tick-handler: could not notify the operator that a position has no protective stop resting',
            );
          });
        }

        // Audit batch. The payload is what the raw tick trace serves verbatim,
        // and what lands in `action_logs.ctx` for every tick the drainer keeps —
        // so it is the operator's only record of what a tick actually saw. The
        // strategy narrows its own `output.events` union into the block it wants
        // audited; the worker never inspects the events. Most ticks emit
        // nothing, so `extractAudit` returns `undefined` and the payload stays
        // small.
        const latencyMs = clock.nowMs() - startMs;
        const auditPayload: Record<string, unknown> = {
          enqueuedAtMs: data.enqueuedAtMs,
          eventPayload: data.payload,
          // The inputs the decision was actually taken on. Without them a log
          // row says WHAT the bot did but never why it sized or priced it that
          // way, which is the question that sends an operator digging. Only the
          // two assets this symbol trades are carried, not the whole wallet:
          // every field here is paid for on every tick, in Redis memory.
          input: tickInputDigest(tickInput),
          // The strategy's own per-branch trace. It already goes to pino, where
          // it is unsearchable per-tick after the fact; carrying it here is what
          // lets a captured row explain the path the strategy took.
          ...(output.logs.length > 0
            ? {
                strategyLogs: output.logs.map((l) => ({
                  level: l.level,
                  message: l.message,
                  ...(l.context !== undefined ? { context: l.context } : {}),
                })),
              }
            : {}),
          // True when THIS tick is itself the retry of an order an earlier tick could
          // not place. Without it a re-issued order reads as a fresh decision and the
          // operator cannot tell a retry storm from normal churn.
          ...(wasRearmed ? { rearmed: true } : {}),
          // Latency alone cannot say whether a slow tick was slow to decide or slow to act, and an order that reaches the exchange seconds late is a different fault from a slow read. Slow ticks only, so the ordinary tick pays nothing for it.
          ...(latencyMs >= SLOW_TICK_MS
            ? { timing: { decidedMs, executeMs: latencyMs - decidedMs } }
            : {}),
          results: applied.map((a) => ({
            type: a.decision.type,
            ok: a.result.ok,
            // Carry the failure reason (Binance code + message, or the pre-call
            // refusal) into the audit so triage sees WHY an order action failed,
            // not just that it did. `phase` and `retryable` ride along because they
            // are what decide whether the bot re-issues the order — reading the audit
            // without them cannot explain why it did or did not. Success results
            // carry none of it.
            ...(a.result.ok
              ? {}
              : {
                  reason: a.result.reason,
                  phase: a.result.phase,
                  retryable: a.result.retryable,
                  ...(a.result.supersededByFill === true ? { supersededByFill: true } : {}),
                  // An exchange refusal names no price, so a price-band or notional refusal cannot be explained afterwards without the trigger, limit and size that were sent.
                  ...('params' in a.decision ? { order: a.decision.params } : {}),
                }),
          })),
        };
        mergeStrategyAudit(auditPayload, strategy.extractAudit?.(output.events ?? []), (key) =>
          deps.logger.warn(
            { profileId, symbol, strategy: strategy.name, key },
            'tick: strategy extractAudit key collides with a worker audit field; dropped',
          ),
        );
        const auditEntry: AuditEntry = {
          accountId,
          profileId,
          // Correlates the durable `action_logs` row with the raw stream entry
          // it came from. (profile, symbol, time) does not: the drainer stamps
          // whole batches inside one microsecond, so a row cannot be matched
          // back to its trace on timestamp alone.
          tickId: randomUUID(),
          ts: clock.nowMs(),
          symbol,
          event: data.event,
          latencyMs,
          decisionTypes: applied.map((a) => a.decision.type),
          clientOrderIds: applied
            .map((a) =>
              a.decision.type === 'place-order' || a.decision.type === 'replace-order'
                ? a.decision.intent.clientOrderId
                : null,
            )
            .filter((c): c is string => c !== null),
          payload: auditPayload,
        };
        await deps.auditShipper.publish(auditEntry);

        // Settle the operator-pushed override the bundle-builder pulled out of
        // Redis: either mark its `override_actions` row consumed (else the SPA's
        // `GET /override` shows the executed override as "pending" forever) or
        // re-arm the Redis key when the strategy signalled a transient defer. The
        // bundle re-narrows through Zod at the strategy boundary, so
        // `bundle.override` is the typed ManualOverridePayload here.
        const bundleOverride = (tickInput.bundle as { override?: ManualOverridePayload | null })
          .override;
        if (bundleOverride?.overrideActionId) {
          // Belt-and-suspenders against the api capability gate. The gate rejects
          // an override for an action the strategy does not support, but a stale
          // override already in Redis (written before the gate, or by direct
          // manipulation) can still reach the bundle. The strategy's tick() has no
          // branch for an action it does not declare, so it silently ignores it —
          // warn loudly so the drop is not silent. `settleOverride` still consumes
          // it (never re-arms it: an action the strategy cannot honour would loop
          // until the TTL), so it does not linger as perpetually pending. An
          // override carrying no `kind` is a malformed/legacy shape rather than a
          // capability mismatch — leave that to the strategy's own Zod narrowing.
          const supported = isOverrideKindSupported(
            strategy.capabilities.operatorActions,
            bundleOverride.kind,
          );
          if (!supported) {
            deps.logger.warn(
              {
                profileId,
                symbol,
                strategy: strategy.name,
                overrideActionId: bundleOverride.overrideActionId,
                kind: bundleOverride.kind,
              },
              'tick-handler: dropped override unsupported by strategy; action not applied',
            );
          }
          // A deliberate FAIL-SAFE, not a duplicate of the exact `overrideActionId`
          // attribution below. Exact attribution trusts the strategy to stamp the id
          // on the order it emitted for the override; this coarse check trusts
          // nothing. A plugin that places the override's order but forgets the stamp
          // would look, to exact attribution, like a tick that emitted no order at
          // all — and a defer would then re-arm it, handing the same override to the
          // next tick, which places a SECOND order (a later candle yields a different
          // clientOrderId, so Binance's open-order dedup does not catch it). A double
          // market SELL is not a bug worth trusting every present and future plugin
          // to avoid, so the worker refuses to re-arm any tick that placed anything.
          const placedAnOrder = applied.some(
            (a) =>
              (a.decision.type === 'place-order' || a.decision.type === 'replace-order') &&
              (a.result.ok || a.result.deferred !== true),
          );
          if (output.overrideDeferred === true && placedAnOrder) {
            deps.logger.error(
              {
                profileId,
                symbol,
                strategy: strategy.name,
                overrideActionId: bundleOverride.overrideActionId,
              },
              'tick-handler: strategy set overrideDeferred while placing an order — refusing to re-arm (would double-execute)',
            );
          }
          // Disarm BEFORE the settle, not after: from here the normal path owns this
          // override, and the compensating settle must not run even if this one
          // fails. Settling twice is the one thing at-most-once cannot survive.
          overrideTicket.markSettled();
          // This path re-arms too (a deferred override, a retriable order failure), and
          // a re-arm must hand the row back unclaimed. The stamp travels with the
          // release so it can only ever clear the claim THIS tick made.
          const claimAt = overrideTicket.claimAt();
          await settleOverride({
            redis: deps.redis,
            logger: deps.logger,
            ...(deps.settleOverrideAction
              ? { settleOverrideAction: deps.settleOverrideAction }
              : {}),
            ...(deps.notifyOverrideOutcome
              ? { notifyOverrideOutcome: deps.notifyOverrideOutcome }
              : {}),
            ...(deps.releaseOverrideClaim && claimAt
              ? { releaseOverrideClaim: deps.releaseOverrideClaim, claimAt }
              : {}),
            scope: profile.scope,
            symbol,
            persistTimeoutMs,
            override: bundleOverride,
            ...(built.overrideTtlMs === undefined ? {} : { ttlMs: built.overrideTtlMs }),
            // The TTL was read before the strategy ran; charge this tick's own
            // latency against it so a re-arm restores the operator's deadline
            // rather than pushing it out by a tick on every defer.
            elapsedMs: latencyMs,
            deferred: output.overrideDeferred === true && !placedAnOrder,
            supported,
            ...(output.overrideDeclineReason === undefined
              ? {}
              : { declineReason: output.overrideDeclineReason }),
            orderFate: resolveOverrideOrderFate(
              bundleOverride.overrideActionId,
              applied,
              halt.dropped,
              // The first active kind names the breaker in the operator-facing reason; `kinds` is non-empty whenever `dropped` is.
              ENTRY_HALT_REASONS[halt.kinds[0] ?? 'daily-loss'],
            ),
          });
        }

        // Metrics
        deps.metrics?.record('tick_latency_ms', latencyMs, {
          profileId,
          symbol,
        });
        deps.metrics?.record('decision_count', decisions.length, {
          profileId,
          symbol,
        });
        deps.metrics?.record('binance_api_weight', raw.weightUsed1m, {
          profileId,
        });

        // Fire-and-forget on the success path so a stalled Redis cannot
        // extend tick latency. The throw paths await because the worker is
        // about to DLQ the job and rotate; we want the meta to land first.
        void stampTickMeta(latencyMs, null);

        return {
          profileId,
          symbol,
          latencyMs,
          decisionCount: decisions.length,
          throttled: false,
        };
      } catch (err) {
        // The numerator of every tick-health ratio, and the last thing that
        // touches the error: rethrown unchanged so BullMQ still retries and
        // DLQ-routes exactly as before. The throttled skips `return` from inside
        // the try and never reach here, which is what keeps an operator's pause
        // from reading as a fault.
        deps.metrics?.record('tick_failures_total', 1, { profileId, symbol });
        throw err;
      } finally {
        // The denominator, in the `finally` so it counts once on every way out —
        // completed, throttled and thrown alike. Recorded before the compensate
        // so a future change there cannot swallow the count.
        deps.metrics?.record('tick_total', 1, { profileId, symbol });
        // Never throws, so it cannot replace the error already in flight.
        await overrideTicket.compensate();
      }
    });
  };
};
