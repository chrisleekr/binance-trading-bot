// Freezes the candles and exchange filters the browser demo replays, so the demo still works when Binance is unreachable and CI never touches the network. Run: bun scripts/demo/snapshot-candles.ts [--end-ms=<ms>]
// Without --end-ms the window ends at the current minute. A pinned end regenerates a known window, which is how the committed file was chosen to contain closed trades.

import { writeFileSync } from 'node:fs';

import { fetchBreadthTickers, loadLiveMarket } from '../../apps/web/src/demo/engine/market';
import { MARKET_SYMBOLS, seriesNeeds } from '../../apps/web/src/demo/engine/needs';
import { WINDOW_DAYS } from '../../apps/web/src/demo/engine/plan';
import { buildSeed } from '../../apps/web/src/demo/engine/seed';

const OUT = new URL('../../apps/web/src/demo/engine/fallback-candles.json', import.meta.url);
// Only the filters the engine projects, to keep the file small.
const KEPT_FILTERS = new Set([
  'PRICE_FILTER',
  'LOT_SIZE',
  'NOTIONAL',
  'PERCENT_PRICE_BY_SIDE',
  'TRAILING_DELTA',
]);

// Binance pads decimals to eight places; trailing zeros carry no value and cost about a third of the file.
const trim = (value: string): string => (value.includes('.') ? value.replace(/\.?0+$/, '') : value);

const pinned = process.argv.find((arg) => arg.startsWith('--end-ms='))?.slice('--end-ms='.length);
// The first window only: the bundled file is the offline fallback, and a longer one would not fit the size budget.
const { profiles } = buildSeed();
const symbols = [...new Set([...profiles.flatMap((p) => p.symbols), ...MARKET_SYMBOLS])];
const market = await loadLiveMarket(
  fetch,
  symbols,
  (endMs) => seriesNeeds(profiles, endMs, WINDOW_DAYS),
  pinned === undefined ? undefined : Number(pinned),
);

const file = {
  tipMs: market.tipMs,
  tickers: await fetchBreadthTickers(fetch),
  exchange: market.exchange.map((s) => ({
    ...s,
    filters: s.filters.filter((f) => KEPT_FILTERS.has(f.filterType)),
  })),
  series: Object.fromEntries(
    [...market.series].map(([key, candles]) => [
      key,
      candles.map((c) => [
        c.openTimeMs,
        trim(c.open),
        trim(c.high),
        trim(c.low),
        trim(c.close),
        trim(c.volume),
      ]),
    ]),
  ),
};
writeFileSync(OUT, JSON.stringify(file));
console.log(
  `wrote ${OUT.pathname}: tip ${new Date(file.tipMs).toISOString()}, ${Object.keys(file.series).length} series`,
);
