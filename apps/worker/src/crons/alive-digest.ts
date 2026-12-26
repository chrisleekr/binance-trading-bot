// Daily "alive" balance digest.
//
// The `alive` cron fires at 09:00 and sends each active profile's
// operator a balance snapshot through every notifier configured for that
// profile. It is the bot's daily heartbeat — proof the worker is up and
// a record of what the account holds. It is gated on the profile's
// `notify_events` subscription for the `alive` category (default on), so an
// operator who only wants capital-safety alerts can mute the digest.
//
// It also names any bound symbol Binance is not trading, or whose status could not be read. A halted or delisted pair sends no price updates, so nothing else in the worker ever runs for it and the profile would otherwise sit on it in silence.

import { Decimal } from '@app/money';
import type { Logger } from 'pino';
import type { AccountId, ProfileId, UserId } from '@app/contracts';
import type { BinanceRestClient } from '@app/binance';
import type { NotifyMessage, NotifyProviderRegistry } from '@app/notify';
import { resolveNotifiersFromRows, type NotifierRowInput } from 'notifiers/lookup.js';
import { dispatchNotify } from 'notifiers/dispatch.js';
import type { ActiveProfile } from 'profile-manager/profile-manager.js';

export interface AliveDigestDeps {
  readonly logger: Logger;
  readonly resolveBinance: (
    operatorId: UserId,
    accountId: AccountId,
  ) => Promise<BinanceRestClient | null>;
  /** The profile's notifier rows; the worker wires this to `profileRepo(...).profileNotifiers.listForProfile`. */
  readonly listNotifiers: (
    operatorId: UserId,
    accountId: AccountId,
    profileId: ProfileId,
  ) => Promise<readonly NotifierRowInput[]>;
  /** Whether the profile is subscribed to the `alive` event (the worker wires this to `isProfileEventEnabled`). */
  readonly isEventEnabled: (
    operatorId: UserId,
    accountId: AccountId,
    profileId: ProfileId,
  ) => Promise<boolean>;
  /** Resolve the profile's display name for the digest header; the worker wires this to `profileRepo(...).profile.findById`. */
  readonly resolveProfileName: (
    operatorId: UserId,
    accountId: AccountId,
    profileId: ProfileId,
  ) => Promise<string | null>;
  /** The cached exchange-info JSON for each of the profile's symbols, in `profile.symbols` order and read from the keyspace of the account's Binance mode; `null` where the refresh holds no row, which is how a delisted pair reads. Never called for a profile with no symbols, so the wiring may issue one MGET, which Redis refuses with no keys. */
  readonly readSymbolInfos: (profile: ActiveProfile) => Promise<readonly (string | null)[]>;
  readonly notifyRegistry: NotifyProviderRegistry;
  /** Public "Live demo" mode: suppresses the alive-digest dispatch. */
  readonly liveDemo?: boolean;
}

/** How many held assets the digest lists before collapsing the rest into "+N more". */
const HOLDINGS_CAP = 6;

/** The bound symbols that are not known to be trading. */
interface TradingStatus {
  /** One `SYMBOL (Binance status X)` label per symbol Binance reports as anything but `TRADING`. */
  readonly halted: readonly string[];
  /** Symbols whose status could not be read. */
  readonly unknown: readonly string[];
}

/**
 * Sort out the symbols not known to be trading, from the exchange-info cache the refresh cron rewrites every five minutes. A missing row usually means a delisting, but a cold cache or a failed refresh leaves the same gap, so it counts as unknown.
 *
 * @param symbols - The profile's bound symbols.
 * @param rawInfos - Cached exchange-info JSON per symbol, parallel to `symbols`; `null` means the refresh holds no row for it.
 * @returns The halted and the unknown symbols, each in `symbols` order.
 */
export const tradingStatus = (
  symbols: readonly string[],
  rawInfos: readonly (string | null)[],
): TradingStatus => {
  const halted: string[] = [];
  const unknown: string[] = [];
  symbols.forEach((symbol, i) => {
    const raw = rawInfos[i] ?? null;
    if (raw === null) {
      unknown.push(symbol);
      return;
    }
    const { status } = JSON.parse(raw) as { status: string };
    if (status !== 'TRADING') halted.push(`${symbol} (Binance status ${status})`);
  });
  return { halted, unknown };
};

/**
 * Build the per-profile digest closure. The returned function fetches one
 * profile's Binance balances and fans a digest out to its notifiers. It
 * is a no-op (logged) when the profile has no notifiers or no
 * credentials; a Binance failure propagates so the caller can count it —
 * `safeNotify` already swallows individual provider failures.
 */
export const createAliveDigest = (
  deps: AliveDigestDeps,
): ((profile: ActiveProfile) => Promise<void>) => {
  return async (profile: ActiveProfile) => {
    // Logged before the mute and no-notifier exits: those profiles need the line most, since no message will carry it.
    let status: TradingStatus = { halted: [], unknown: [] };
    // The digest is the daily proof of life and a single failed profile is not retried, so a failed status read must not cost it the message.
    try {
      if (profile.symbols.length > 0) {
        status = tradingStatus(profile.symbols, await deps.readSymbolInfos(profile));
      }
    } catch (err) {
      status = { halted: [], unknown: profile.symbols };
      deps.logger.warn(
        { err, profileId: profile.profileId },
        'alive: reading the exchange-info cache failed',
      );
    }
    const { halted, unknown } = status;
    if (halted.length > 0 || unknown.length > 0) {
      deps.logger.warn(
        { profileId: profile.profileId, halted, unknown },
        "alive: some of this profile's symbols are not known to be trading",
      );
    }
    if (!(await deps.isEventEnabled(profile.operatorId, profile.accountId, profile.profileId))) {
      deps.logger.debug(
        { profileId: profile.profileId },
        'alive: digest muted by notify_events subscription, skipping',
      );
      return;
    }
    const resolved = resolveNotifiersFromRows(
      await deps.listNotifiers(profile.operatorId, profile.accountId, profile.profileId),
    );
    if (resolved.length === 0) {
      deps.logger.debug(
        { profileId: profile.profileId },
        'alive: no notifiers configured, skipping digest',
      );
      return;
    }
    const rest = await deps.resolveBinance(profile.operatorId, profile.accountId);
    if (!rest) {
      deps.logger.warn({ profileId: profile.profileId }, 'alive: no credentials, skipping digest');
      return;
    }
    const account = await rest.getAccount();
    // A live Binance account lists hundreds of zero-balance assets; the
    // digest only carries the assets the operator actually holds.
    const held = account.balances
      .map((b) => ({ asset: b.asset, total: new Decimal(b.free).plus(b.locked) }))
      .filter((b) => b.total.gt(0));
    const shown = held.slice(0, HOLDINGS_CAP).map((h) => `${h.total.toString()} ${h.asset}`);
    const more = held.length > HOLDINGS_CAP ? ` +${held.length - HOLDINGS_CAP} more` : '';
    const symbolCount = profile.symbols.length;
    const ofSymbols = `of ${symbolCount} ${symbolCount === 1 ? 'symbol' : 'symbols'}`;
    const problems = [
      ...(halted.length > 0
        ? [
            `Binance is not trading ${halted.length} ${ofSymbols}. The bot cannot buy or sell there until Binance reopens it.`,
          ]
        : []),
      ...(unknown.length > 0
        ? [
            `The bot could not check whether Binance is trading ${unknown.length} ${ofSymbols}. If this repeats tomorrow, the pair may be delisted.`,
          ]
        : []),
    ];
    const name = await deps.resolveProfileName(
      profile.operatorId,
      profile.accountId,
      profile.profileId,
    );
    const message: NotifyMessage = {
      severity: problems.length > 0 ? 'warn' : 'info',
      topic: 'alive',
      title: 'Periodic summary',
      ...(name ? { profile: name } : {}),
      body:
        problems.length > 0
          ? `Running. ${problems.join(' ')}`
          : `Running normally. ${symbolCount} ${symbolCount === 1 ? 'symbol' : 'symbols'} active.`,
      fields: [
        { label: 'Symbols', value: symbolCount > 0 ? profile.symbols.join(', ') : 'none' },
        ...(halted.length > 0 ? [{ label: 'Not trading', value: halted.join(', ') }] : []),
        ...(unknown.length > 0 ? [{ label: 'Not checked', value: unknown.join(', ') }] : []),
        { label: 'Holdings', value: shown.length > 0 ? shown.join(', ') + more : 'none' },
      ],
    };
    // Informational: an undelivered digest gets the dispatcher's warn log, not
    // a durable action_log row.
    await dispatchNotify(
      {
        registry: deps.notifyRegistry,
        logger: deps.logger,
        ...(deps.liveDemo ? { liveDemo: true } : {}),
      },
      resolved,
      message,
    );
    deps.logger.info(
      { profileId: profile.profileId, notifiers: resolved.length, assets: held.length },
      'alive: digest sent',
    );
  };
};
