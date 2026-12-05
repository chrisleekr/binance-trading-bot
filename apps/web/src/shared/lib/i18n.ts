/*
 * i18n shim: typed t(key, vars?) conforming to ICU MessageFormat key shape.
 *
 * v1.0 ships English-only. This shim has a typed signature so a future swap
 * to formatjs / lingui / @lingui/core is a one-line provider injection at
 * `setI18nProvider(impl)`. See apps/web/README.md ("i18n provider swap").
 *
 * ICU key shape: dot.namespaced.snake_case identifiers.
 */

export type I18nVars = Readonly<Record<string, string | number>>;
export type I18nKey = `${string}.${string}`;
export type I18nProvider = (key: I18nKey, vars?: I18nVars) => string;

const en: Readonly<Record<string, string>> = {
  'app.title': 'BOT',
  'common.cancel': 'Cancel',
  'common.loading': 'Loading…',
  'demo.advisor_unavailable':
    'Asking the AI for config ideas is turned off in the demo. Suggestions already saved to a run stay readable below.',
  'demo.banner': 'Live demo · testnet · resets nightly',
  'demo.banner_browser_pending': 'Read-only demo',
  'demo.banner_browser': 'Read-only demo · live prices',
  'demo.banner_browser_snapshot': 'Read-only demo · prices from {date}',
  'demo.investigate_unavailable': 'Investigations are turned off in the demo.',
  'demo.reconcile_fees_unavailable':
    'Fee reconciliation is turned off in the demo, because it reads trade history from a real Binance account.',
  'nav.home': 'Home',
  'nav.profiles': 'Profiles',
  'nav.account': 'Account',
  'nav.skip_to_content': 'Skip to content',
  'nav.overview': 'Overview',
  'nav.history': 'History',
  'nav.backtest': 'Backtest',
  'nav.past_runs': 'Past runs',
  'nav.settings': 'Settings',
  'nav.section.monitor': 'Monitor',
  'nav.section.profiles': 'Profiles',
  'nav.section.account': 'Account',
  'nav.section.system': 'System',
  'nav.manage_account': 'Account',
  'nav.dust_transfer': 'Dust transfer',
  'nav.orphan_orders': 'Orphan orders',
  'nav.new_profile': 'New profile',
  'nav.backup_restore': 'Backup & restore',
  'nav.collapse': 'Collapse sidebar',
  'nav.expand': 'Expand sidebar',
  'theme.toggle.to_light': 'Switch to light theme',
  'theme.toggle.to_dark': 'Switch to dark theme',
  'theme.light': 'Light',
  'theme.dark': 'Dark',
  'error.title': 'Something went wrong',
  'error.retry': 'Retry',
  'error.unknown': 'An unknown error occurred. Try again.',
  'form.errors.blocked':
    'Some fields need attention. Open the sections below to find and fix them.',
  'auth.field.email': 'Email',
  'auth.field.password': 'Password',
  'auth.field.password.help': 'At least 12 characters.',
  'auth.field.email.placeholder': 'you@example.com',
  'auth.field.password.placeholder': '••••••••••••',
  'auth.error.generic': 'Could not complete the request. Try again.',
  'onboarding.title': 'Create master account',
  'onboarding.subtitle': 'First-run setup. This screen is shown once.',
  'onboarding.warning.title': 'Lost-password recovery requires host shell access',
  'onboarding.warning.body':
    'There is no in-app password recovery. If this password is lost, run `docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.prod.yml --env-file .env run --rm app bun /app/dist/reset-password.js --email <email>` on the server from the repo root. Store this password in a password manager now.',
  'onboarding.warning.single_sign_on.title': 'Lost-access recovery requires host shell access',
  'onboarding.warning.single_sign_on.body':
    'There is no in-app recovery. If you lose access to your identity provider account, run `docker compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.prod.yml --env-file .env run --rm app bun /app/dist/reset-password.js --email <email> --unlink-single-sign-on` on the server from the repo root, then set PASSWORD_SIGN_IN_ENABLED=1 and restart so the password it prints can sign in.',
  'onboarding.submit': 'Create account',
  'onboarding.single_sign_on.help':
    'The identity you sign in with becomes the only one that can sign in here. You can add a password later from Settings > Security.',
  'onboarding.submitting': 'Creating account…',
  'onboarding.error.password_too_short': 'Password must be at least 12 characters.',
  'onboarding.error.invalid_email': 'Enter a valid email address.',
  'onboarding.error.closed': 'Onboarding is already complete. Redirecting to sign in…',
  'login.title': 'Sign in',
  'login.subtitle': 'Operator access only.',
  'login.session_expired': 'Your session expired. Sign in again to pick up where you left off.',
  'login.submit': 'Sign in',
  'login.submitting': 'Signing in…',
  'login.error.invalid': 'Email or password is incorrect.',
  'login.error.rate_limited.with_retry': 'Too many attempts. Try again in {seconds} seconds.',
  'login.error.rate_limited.no_retry': 'Too many attempts. Try again later.',
  'login.error.invalid_email': 'Enter a valid email address.',
  'login.error.password_required': 'Password is required.',
  'login.or': 'or',
  'login.single_sign_on.redirecting': 'Opening your identity provider…',
  'login.single_sign_on.unavailable':
    'Your identity provider cannot be reached right now. The server checks again every few minutes.',
  'login.password_forced':
    'Single sign-on is unavailable, so password sign-in is switched on until it is back.',
  'login.error.account_not_linked':
    'That identity provider account is not the one linked to this app. Sign in with the linked account, or link a new one from Settings > Security after signing in another way.',
  'login.error.provider_refused':
    'Your identity provider answered in a way this app does not trust, so the sign-in was refused. Check the provider settings in the server configuration.',
  'login.error.email_not_verified':
    'Verify your email address with your identity provider, then try again.',
  'login.error.state_mismatch':
    'The sign-in took too long or was started in another tab. Start it again from this page.',
  'login.error.access_denied': 'The identity provider sign-in was cancelled.',
  'login.error.single_sign_on_failed': 'Single sign-on did not complete. Try again.',
  'consent.title': 'Authorize this AI agent',
  'consent.subtitle':
    'It is asking for access to your bot. Approve only a client you started yourself.',
  'consent.unknown_client': 'Unidentified client',
  'consent.client.from_label': 'Request from',
  'consent.client.claimed_name': 'Calls itself “{name}”',
  'consent.client.address_hint':
    'The web address above is the only part your bot can check. The name is whatever this client says about itself, so treat it as a claim, not proof.',
  'consent.allow': 'Allow',
  'consent.deny': 'Deny',
  'consent.scope.mcp_read.title': 'Read everything',
  'consent.scope.mcp_read.body':
    'Accounts, profiles, positions, orders, balances, trade history, logs and strategy settings. It cannot place or cancel anything with this alone.',
  'consent.scope.mcp_trade.title': 'Trade and change settings with real funds',
  'consent.scope.mcp_trade.body':
    'Place and cancel real orders, switch symbols on and off, rewrite strategy configuration, and widen the risk limits that would otherwise stop it. On a live account this spends real money without asking again.',
  'consent.scope.offline_access.title': 'Stay connected for up to 7 days',
  'consent.scope.offline_access.body':
    'The client can renew its access on its own instead of asking you again every hour. It stops working after 7 days without use, or as soon as you revoke agent access, change your password or sign out everywhere.',
  'consent.error.failed':
    'The authorization server rejected this decision. Start the flow again from your client.',
  'consent.error.unsigned':
    'This page was opened directly rather than by an authorization request, so there is nothing to approve.',
  'profile.switcher.label': 'Active profile',
  'profile.switcher.placeholder': 'Search profiles…',
  'profile.switcher.empty': 'No profiles found.',
  'profile.switcher.no_active': 'Select a profile',
  'profile.switcher.all': 'All profiles',
  'profile.switcher.kill_switch': 'Kill switch active on at least one profile',
  'home.heading': 'Home',
  'home.summary.unrealised': 'Unrealised P/L',
  'home.summary.practice': 'Testnet (practice)',
  'home.summary.positions': 'Open positions',
  'home.summary.open_orders': 'Open orders',
  'home.summary.account_value': 'Account value',
  'home.summary.account_value_hint': 'Everything in the wallet, priced now',
  'home.summary.account_value_unpriced_one': 'Priced coins only; {count} coin has no price',
  'home.summary.account_value_unpriced_other': 'Priced coins only; {count} coins have no price',
  'home.summary.profit_so_far': 'Profit so far',
  'home.summary.profit_so_far_hint': 'Closed trades, after fees',
  'home.summary.profit_so_far_fees_missing':
    'Closed trades. Some fees were never reported, so the real figure is lower.',
  'home.profiles.title': 'Profiles',
  'home.activity.title': 'Recent activity',
  'home.activity.empty': 'Nothing has happened yet.',
  'home.activity.error': 'Could not load recent activity.',
  'home.activity.partial': 'Some profiles’ activity could not be loaded.',
  'home.empty.title': 'No profiles yet',
  'home.empty.body': 'Create a profile to start trading on Binance.',
  'home.empty.cta': 'Create your first profile',
  'home.card.enabled': 'Enabled',
  'home.card.disabled': 'Disabled',
  'home.card.testnet': 'Testnet',
  'home.card.last_tick': 'Last tick',
  'home.card.last_tick.never': 'Never',
  'home.card.last_tick.ago.seconds': '{seconds}s ago',
  'home.card.last_tick.ago.minutes': '{minutes}m ago',
  'home.card.last_tick.ago.hours': '{hours}h ago',
  'home.card.last_tick.ago.days': '{days}d ago',
  'home.card.last_tick.awaiting': 'Awaiting first tick',
  'home.card.last_tick.configure_key': 'configure API key',
  'home.card.last_tick.check_permissions': 'check API key permissions',
  'home.card.latency': 'Latency',
  'home.card.latency.unknown': '—',
  'home.card.latency.ms': '{ms} ms',
  'symbol.tick.last_tick': 'Last tick',
  'symbol.tick.latency': 'Latency',
  'symbol.tick.awaiting': '— · awaiting first tick',
  'symbol.tick.configure_key': 'Set API key if not configured',
  'symbol.tick.configure_key.aria': 'Set API key for profile {profileName}',
  'home.card.pnl': 'PnL',
  'home.card.kill_switch': 'Kill switch',
  'home.card.exposure_warning': 'Orders or position still live',
  'home.card.open_orders': 'Open orders',
  'home.card.positions': 'Positions',
  'home.symbols.title': 'Symbols',
  'home.symbols.filter': 'Filter symbols',
  'home.symbols.empty': 'No symbols configured yet.',
  'home.symbols.no_match': 'No symbols match the filter.',
  'home.symbols.error': 'Could not load symbols.',
  'home.symbols.partial': 'Some profiles’ symbols could not be loaded.',
  'home.symbols.held': '{qty} held',
  'home.symbols.flat': 'no position',
  'home.symbols.order': '{count} order',
  'home.symbols.orders': '{count} orders',
  'home.symbols.disabled': 'disabled',
  'home.symbols.dot.held': 'Holding a position',
  'home.symbols.dot.flat': 'No open position',
  'home.symbols.dot.disabled': 'Symbol paused — strategy not trading it',
  'home.symbols.col.symbol': 'Symbol',
  'home.symbols.col.status': 'Status',
  'home.symbols.col.profile': 'Profile',
  'home.symbols.col.position': 'Position',
  'home.symbols.col.price': 'Price',
  'home.symbols.col.pnl': 'Unreal. P/L',
  'home.symbols.col.orders': 'Orders',
  'home.symbols.configure': 'Config',
  'home.symbols.configure.aria': 'Configure {symbol} on {profile}',
  'grid.status.holding': 'Holding',
  'grid.status.watching': 'Watching',
  'grid.status.blocked': 'Blocked',
  'grid.status.unprotected': 'No stop',
  'grid.status.stopStale': 'Old stop',
  'grid.status.paused': 'Paused',
  'grid.status.notHeld': 'Not held',
  'grid.status.notHeld.title':
    'Not held — nothing sellable backs this cost basis, so the bot has no position here and the figure is a note you left yourself.',
  'home.scoped.title': 'Profile',
  'home.scoped.discovery_title': 'Discovery',
  'home.scoped.discovery_off': 'Auto-discovery is off — the bot only trades the coins you added.',
  'home.scoped.discovery_off_link': 'Discovery settings',
  'home.scoped.deployed': 'Deployed',
  'home.scoped.exposure_cap': 'Exposure cap',
  'home.scoped.auto_symbols': 'In rotation',
  'home.scoped.holdings': 'Open positions',
  'home.scoped.realised': 'P/L',
  'home.scoped.realised_7d': '7-day P/L',
  'home.scoped.win_rate': 'Win rate',
  'home.scoped.trades': 'Trades',
  'home.scoped.now_tag': 'now',
  'home.scoped.by_source_title': 'P/L by source',
  'home.scoped.by_source_desc':
    'Where each coin came from for this period: discovery found it, you added it, or the bot recovered it after finding coins it was not tracking. Pinning a coin does not change this — it only stops discovery rotating it out. Win% is winners over trades; PF (profit factor) is gross wins over gross losses — above 1 makes money.',
  'home.balances.title': 'Balances',
  'home.balances.error': "Couldn't load balances. Retry shortly.",
  'profile.controls.rename': 'Rename profile',
  'profile.controls.bulk_order': 'Bulk manual order',
  'profile.controls.cancel': 'Cancel',
  'profile.controls.working': 'Working…',
  'profile.controls.notifier_gap': 'Live trading with no notifications enabled.',
  'profile.controls.kill_engage': 'Stop trading',
  'profile.controls.kill_release': 'Resume trading',
  'profile.controls.kill_engage_title': 'Stop trading on this profile?',
  'profile.controls.kill_release_title': 'Resume trading on this profile?',
  'profile.controls.kill_engage_body':
    'All decisions for this profile freeze immediately. Open orders are unaffected.',
  'profile.controls.kill_release_body':
    'Decisions will resume on the next tick. Open orders are unaffected.',
  'profile.controls.kill_failed': 'Could not change the emergency stop. Try again.',
  'profile.controls.save': 'Save',
  'profile.controls.saved': 'Saved.',
  'profile.controls.rename_title': 'Rename profile',
  'profile.controls.rename_body':
    'Letters, numbers, spaces, dashes, and underscores; up to 64 characters.',
  'profile.controls.rename_failed': 'Could not rename the profile. Try again.',
  'profile.controls.quote': 'Quote currency',
  'profile.controls.quote_title': 'Change quote currency',
  'profile.controls.quote_body':
    'Quote currency for this profile (e.g. USDT, BTC). Applies to every symbol. Changing it re-points discovery to the new markets and keeps any coins you already hold until they exit. Buy/grid amounts are set in this currency — review them after changing.',
  'profile.controls.quote_failed': 'Could not change the quote currency. Try again.',
  'profile.controls.enable': 'Enable profile',
  'profile.controls.disable': 'Disable profile',
  'profile.controls.enable_title': 'Enable this profile?',
  'profile.controls.disable_title': 'Disable this profile?',
  'profile.controls.enable_body':
    'The profile starts ticking and trades per its config — auto-buy, discovery, and sells. On a live profile this places real orders.',
  'profile.controls.disable_body':
    'The profile stops ticking; it will not open or manage positions. Resting exchange-side orders (e.g. a protective stop) stay until cancelled.',
  'profile.controls.enable_failed': 'Could not change the profile state. Try again.',
  'profile.controls.delete': 'Delete profile',
  'profile.controls.delete_title': 'Delete this profile?',
  'profile.controls.delete_body':
    'This permanently removes “{name}” and all its records (orders, history, settings). This cannot be undone. Coins you already hold on the exchange are not sold — only the bot’s record of them is removed.',
  'profile.controls.delete_confirm': 'Delete profile',
  'profile.controls.delete_cancel': 'Keep profile',
  'profile.controls.delete_failed': 'Could not delete the profile. Try again.',
  'profile.controls.delete_exposure_title': 'This profile is still active',
  'profile.controls.delete_exposure_body':
    'It still has {orders} live order(s) on the exchange and {positions} open position(s) (coins you currently hold). The bot can cancel those orders on Binance for you and then delete the profile — your coins stay in your wallet as plain holdings.',
  'profile.controls.delete_dispose': 'Cancel its orders and delete',
  'profile.controls.delete_disposition_cancel': 'Cancel its resting orders, then delete',
  'profile.controls.delete_disposition_handoff': 'Hand the position to another profile',
  'profile.controls.delete_handoff_label': 'Profile to receive the position',
  'profile.controls.delete_handoff_placeholder': 'Choose a profile…',
  'profile.controls.delete_handoff_confirm': 'Hand off and delete',
  'topbar.health.live': 'Bot live',
  'topbar.health.down': 'Bot down',
  'topbar.health.restart': 'Restart needed',
  'topbar.ticker.positions': 'Positions',
  'topbar.ticker.orders': 'Open orders',
  'topbar.ticker.unrealised': 'Unrealised P/L',
  'topbar.ticker.realised': 'Today',
  'topbar.ticker.label': 'Live trading summary',
  'topbar.kill.button': 'Stop all',
  'topbar.kill.all_stopped': 'All stopped',
  'topbar.kill.title': 'Stop all trading?',
  'topbar.kill.body':
    'This flips the kill switch (an emergency stop) on every profile below. The bot stops placing and managing orders immediately. Open positions and resting orders are left untouched.',
  'topbar.kill.confirm': 'Stop all trading',
  'topbar.kill.cancel': 'Cancel',
  'topbar.kill.failed': 'Could not stop {name} — try again.',
  'topbar.kill.resume_hint': 'Resume each profile from its own page when you are ready.',
  'home.error.title': 'Could not load profiles',
  'home.stats.title': 'At a glance',
  'home.stats.profiles': 'Profiles',
  'home.stats.open_orders': 'Open orders',
  'home.stats.positions': 'Positions',
  'notfound.title': 'Page not found',
  'notfound.body': 'The page you are looking for does not exist or has moved.',
  'notfound.cta': 'Go to home',
  'wizard.title': 'New profile',
  'wizard.subtitle': 'Create a profile that trades a Binance symbol set with one strategy.',
  'wizard.progress.step': 'Step {current} of {total}',
  'wizard.progress.label': 'Wizard progress',
  'wizard.nav.back': 'Back',
  'wizard.nav.next': 'Next',
  'wizard.nav.submit': 'Create profile',
  'wizard.nav.submitting': 'Creating profile…',
  'wizard.error.generic': 'Could not save the profile. Try again.',
  'wizard.error.server_validation': 'Server rejected the input. Adjust and retry.',
  'wizard.step1.title': 'Profile name',
  'wizard.step1.field.name': 'Profile name',
  'wizard.step1.field.name.placeholder': 'btc-grid',
  'wizard.step1.field.name.help':
    'Letters, numbers, spaces, dashes, and underscores. Must be unique within the account.',
  'wizard.step1.error.name_required': 'Profile name is required.',
  'wizard.step1.error.name_too_long': 'Profile name must be 64 characters or fewer.',
  'wizard.step1.error.name_invalid':
    'Profile name can only contain letters, numbers, spaces, dashes, and underscores.',
  'wizard.step2.title': 'Strategy',
  'wizard.step2.subtitle': 'Pick the trading strategy this profile will run.',
  'wizard.step2.empty': 'No strategies are registered on the server.',
  'wizard.step2.error.required': 'Select a strategy to continue.',
  'wizard.step2.version': 'v{version}',
  // Shared API-key safety guidance, rendered by <ApiKeyGuidance/> on the
  // standalone api-key form. Two operator actions that the bot's security
  // model depends on (docs/architecture/auth.md).
  'apiKey.guidance.title': 'Before you paste: secure the key on Binance',
  'apiKey.guidance.permissions':
    'Enable only “Enable Reading” and “Enable Spot & Margin Trading”. Leave “Enable Withdrawals” OFF — the bot never withdraws, so a leaked key without it cannot move funds off the exchange.',
  'apiKey.guidance.ipAllowlist':
    'Restrict the key to this server’s IP on the Binance console. Keys are stored unencrypted, so the IP allowlist is what stops a stolen key from trading elsewhere.',
  'history.tab.archive': 'Archive',
  'history.tab.audit': 'Audit',
  'history.tab.logs': 'Logs',
  'history.tab.activity': 'Activity',
  'activity.filter.all': 'All',
  'activity.filter.trades': 'Trades',
  'activity.filter.discovery': 'Discovery',
  'activity.filter.errors': 'Errors',
  'workspace.close': 'Close workspace',
  'edit.bulk_order.title': 'Bulk order',
  'edit.symbol_config.title': 'Symbol config',
  'edit.profile_config.title': 'Strategy',
  'edit.api_key.title': 'API key',
  'edit.notifications.title': 'Notifications',
  'edit.add_symbol.title': 'Add symbol',
  'edit.discovery.title': 'Discovery',
  'edit.risk.title': 'Risk',
  'edit.gate.title': 'Live gate',
  // Not plain "Settings": that is the operator-global page in the same nav, and
  // the rule here is that no label may name two destinations. The nav row and
  // this page's <h1> read the same either way, which was the actual defect.
  'edit.general.title': 'Profile settings',
  'profile.controls.config': 'Strategy config',
  'profile.controls.api_key': 'API key',
  'profile.controls.notifications': 'Notifications',
  'profile.controls.discovery': 'Discovery',
  'profile.controls.risk': 'Risk controls',
  'profile.controls.history': 'History',
  'profile.controls.backtest': 'Backtest',
  'home.symbols.add': 'Add symbol',
};

function interpolate(template: string, vars?: I18nVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const v = Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
    return v === undefined || v === null ? `{${name}}` : String(v);
  });
}

const fallbackProvider: I18nProvider = (key, vars) => {
  const tmpl = Object.prototype.hasOwnProperty.call(en, key) ? en[key] : undefined;
  return interpolate(tmpl ?? key, vars);
};

let provider: I18nProvider = fallbackProvider;

export function setI18nProvider(p: I18nProvider): void {
  provider = p;
}

export function t(key: I18nKey, vars?: I18nVars): string {
  return provider(key, vars);
}
