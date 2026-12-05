import { asDecimalString } from '@app/contracts';
import { toast } from 'sonner';

import {
  onBacktestProgress,
  startEngine,
  subscribe,
  type EngineSnapshot,
  type Reason,
} from '@/demo/engine/engine';
import { demoApp } from '@/demo/server';
import { FakeWebSocket, pushFrame, startHeartbeat } from '@/demo/socket';
import { backtestRunId, currentPrice } from '@/demo/store';

/**
 * Routes the app's own `/api/` calls to an in-browser Hono app so the real UI runs with no server, and fakes the event socket. Everything else (fonts, chunks, other origins) still uses the real fetch.
 */
export function installDemoBackend(): void {
  // Captured before the patch below: the engine reaches Binance's public host with it, and the patched fetch would route it nowhere.
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    // Routes on the URL alone: building a Request here would take over the body of a passed-through Request input and break the real fetch below.
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      globalThis.location.href,
    );
    if (url.origin === globalThis.location.origin && url.pathname.startsWith('/api/')) {
      return Promise.resolve(demoApp.fetch(new Request(input, init)));
    }
    return realFetch(input, init);
  };
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  document.addEventListener('click', saveApiDownload, true);
  subscribe(pushFrames);
  subscribe(exposePriceSource);
  onBacktestProgress((profileId, update) =>
    pushFrame(profileId, 'backtest-progress', { runId: backtestRunId(profileId), ...update }),
  );
  startHeartbeat();
  startEngine(realFetch);
}

/**
 * Tells the banner where prices come from without the app importing demo code: an attribute for the current value and an event for a change. `live` for Binance, otherwise the frozen snapshot's end time in milliseconds.
 *
 * @param snapshot - The snapshot just published; only a loaded market changes the answer.
 */
export function exposePriceSource(snapshot: EngineSnapshot): void {
  if (snapshot.source === 'none') return;
  document.documentElement.dataset['demoPrices'] =
    snapshot.source === 'binance' ? 'live' : String(snapshot.tipMs);
  window.dispatchEvent(new Event('demo-prices'));
}

/**
 * Tells open sockets what changed, with the same typed frames the real worker emits, so the UI refreshes the way it does against a live backend. Every replay publish reaches every profile, so queries on different pages refetch together and never cache different worlds.
 *
 * @param snapshot - The snapshot just published.
 * @param reason - `market` for new prices only, `replay` once strategies have been run again, `backtest` once the pre-computed runs are ready.
 */
export function pushFrames(snapshot: EngineSnapshot, reason: Reason): void {
  for (const profile of snapshot.world.profiles) {
    for (const symbol of profile.symbols) {
      const price = currentPrice(symbol);
      pushFrame(profile.id, 'symbol-state', {
        symbol,
        currentPrice: price === null ? null : asDecimalString(price),
      });
    }
    const run = snapshot.runs.get(profile.id);
    if (reason === 'backtest' && snapshot.backtests?.has(profile.id)) {
      pushFrame(profile.id, 'backtest-complete', { runId: backtestRunId(profile.id) });
    }
    if (reason !== 'replay' || !run) continue;
    pushFrame(profile.id, 'orders', { reason: 'replay' });
    pushFrame(profile.id, 'logs', {
      symbol: null,
      level: 'info',
      msg: `Replayed ${run.result.trades.length} fills on ${snapshot.source === 'binance' ? 'live' : 'frozen'} Binance candles`,
    });
    pushFrame(profile.id, 'profile-state', {
      enabled: true,
      lastTickAt: new Date(snapshot.publishedAtMs).toISOString(),
      lastTickLatencyMs: run.replayMs,
    });
  }
}

const REVOKE_DELAY_MS = 40_000;

/**
 * Serves export links from the demo app. A link click is a browser navigation, which the fetch patch never sees, so without this the click would load the static host's index.html instead of the file.
 *
 * @param event - Click anywhere in the document, filtered here to anchors that point at the same-origin API.
 */
function saveApiDownload(event: MouseEvent): void {
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!(anchor instanceof HTMLAnchorElement)) return;
  const url = new URL(anchor.href);
  if (url.origin !== globalThis.location.origin || !url.pathname.startsWith('/api/')) return;
  event.preventDefault();
  void Promise.resolve(demoApp.fetch(new Request(url)))
    .then(async (response) => {
      if (!response.ok) {
        // A refused download (the backup dump) must tell the visitor, not fail silently.
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        toast.error(body?.error?.message ?? 'This file is not available in the demo.');
        return;
      }
      const name = /filename="([^"]+)"/.exec(
        response.headers.get('content-disposition') ?? '',
      )?.[1];
      const link = document.createElement('a');
      const href = URL.createObjectURL(await response.blob());
      link.href = href;
      link.download = name ?? 'download';
      document.body.append(link);
      link.click();
      link.remove();
      // Revoking in the click's own tick can cancel the save in some browsers, so the blob URL outlives it.
      setTimeout(() => URL.revokeObjectURL(href), REVOKE_DELAY_MS);
    })
    .catch(() => toast.error('This file could not be downloaded.'));
}
