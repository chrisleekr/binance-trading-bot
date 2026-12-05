import { FlaskConical } from 'lucide-react';
import { useSyncExternalStore } from 'react';

import { formatDate } from '@/shared/lib/format-time';
import { t } from '@/shared/lib/i18n';

// The browser demo publishes where its prices come from as `data-demo-prices` (`live`, or a frozen snapshot's end time in ms) and fires this event on change, so the banner needs no import of demo code. Until then the source is unknown, so the banner names no price source.
const PRICES_PENDING = 'pending';
const PRICES_EVENT = 'demo-prices';
const subscribePrices = (onChange: () => void): (() => void) => {
  window.addEventListener(PRICES_EVENT, onChange);
  return () => window.removeEventListener(PRICES_EVENT, onChange);
};
const readPrices = (): string => document.documentElement.dataset['demoPrices'] ?? PRICES_PENDING;

/**
 * Persistent banner at the very top of the shell so every screen names which demo this is, rendered only when the onboarding-status query reports demoMode (see AppShell / useDemoMode). The hosted live demo says it is a testnet sandbox that resets. The read-only browser demo (`import.meta.env.MODE === 'demo'`) says "live prices" while candles come from Binance, "prices from <date>" once the frozen snapshot is in use, and names no source before the first market loads.
 *
 * @returns The banner element for the current demo.
 */
export function DemoBanner() {
  const prices = useSyncExternalStore(subscribePrices, readPrices, () => PRICES_PENDING);
  const browserText =
    prices === PRICES_PENDING
      ? t('demo.banner_browser_pending')
      : prices === 'live'
        ? t('demo.banner_browser')
        : t('demo.banner_browser_snapshot', { date: formatDate(Number(prices), 'UTC') });
  return (
    <div
      data-testid="demo-banner"
      className="flex h-8 shrink-0 items-center justify-center gap-2 bg-accent px-4 text-center text-xs font-semibold tracking-wider text-accent-fg uppercase"
    >
      <FlaskConical className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{import.meta.env.MODE === 'demo' ? browserText : t('demo.banner')}</span>
    </div>
  );
}
