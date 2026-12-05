// Opens the demo build's home, profile and symbol pages and fails on anything the in-browser API could not answer: an unhandled call, a payload the app's schemas reject, or a server error. The fake API runs inside the page, so failures surface as console lines and rendered error text, not as network responses. Binance is answered from the frozen candle file, so the engine's results are the same on every run and nothing touches the network.

import { expect, test, type Page } from '@playwright/test';

import { stubBinance } from './_binance-stub';

const DEMO_FAILURE = /\[demo\]|PARSE_FAILED|response failed schema validation/;

/** Opens the demo's profile page and waits for the engine's first result to be on screen. */
async function openProfile(page: Page): Promise<void> {
  await page.goto('#/');
  const card = page.locator('[data-testid^="profile-card-"]').first();
  await expect(card).toContainText('Trailing Trade');
  await card.click();
  await expect(page).toHaveURL(/\/profiles\/[^/]+$/);
  await expect(page.getByTestId('money-positions')).toContainText('Open positions (3)');
}

test('home, profile and symbol pages load with no unhandled demo call', async ({ page }) => {
  const problems: string[] = [];
  const binanceUrls = await stubBinance(page);
  page.on('console', (message) => {
    if (DEMO_FAILURE.test(message.text())) problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));

  await page.goto('#/');
  await expect(page.getByTestId('demo-banner')).toContainText('Read-only demo');
  // Positive control: a seeded profile must render, or the checks below would pass over an empty app.
  const card = page.locator('[data-testid^="profile-card-"]').first();
  await expect(card).toContainText('Trailing Trade');

  await card.click();
  await expect(page).toHaveURL(/\/profiles\/[^/]+$/);
  await expect(page.getByText('At a glance', { exact: false }).first()).toBeVisible();

  await page.locator('a[href*="/symbols/BTCUSDT"]').first().click();
  await expect(page).toHaveURL(/\/symbols\/BTCUSDT/);
  await expect(page.getByRole('heading', { name: 'BTCUSDT' })).toBeVisible();
  // Let the symbol page's queries (ticker, depth, trades, candles) settle before reading failures.
  await page.waitForLoadState('networkidle');

  await expect(page.locator('body')).not.toContainText(DEMO_FAILURE);
  // The engine reached Binance, and only through the stub.
  expect(binanceUrls.length).toBeGreaterThan(0);
  expect(binanceUrls.every((url) => url.startsWith('https://data-api.binance.vision/'))).toBe(true);
  expect(problems).toEqual([]);
});

test("the dashboard shows the engine's closed trades and the symbol page agrees on positions", async ({
  page,
}) => {
  await stubBinance(page);
  await openProfile(page);

  await page.getByTestId('realised-period-a').click();
  // The frozen window closes two trades; zero would mean the replay did nothing.
  await expect(page.getByTestId('realised-trade-count')).toContainText(/^[1-9]\d* closed trades?/);

  const onDashboard = await page.getByTestId('money-position-BTCUSDT').innerText();
  const quantityAtPrice = /[\d.,]+ @ [\d.,]+/.exec(onDashboard)?.[0];
  expect(quantityAtPrice).toBeDefined();

  await page.locator('a[href*="/symbols/BTCUSDT"]').first().click();
  await expect(page.getByTestId('symbol-position')).toHaveText(quantityAtPrice as string);
});

test('falls back to the frozen candles when Binance errors, and still renders trades', async ({
  page,
}) => {
  const warnings: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
  });
  await stubBinance(page, 500);
  await openProfile(page);
  await page.getByTestId('realised-period-a').click();
  await expect(page.getByTestId('realised-trade-count')).toContainText(/^[1-9]\d* closed trades?/);
  expect(warnings.filter((text) => text.includes('Binance is unreachable'))).toHaveLength(1);
});

// Everything below drives the richer demo: two accounts, one profile per registered strategy, and the read-only rule that refuses every write.

interface Reply {
  status: number;
  body: { error?: { code: string; message: string } } & Record<string, unknown>;
}

/** Records every failure a visitor could hit, so each test below can end with one check. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (DEMO_FAILURE.test(message.text())) problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
  return problems;
}

/** Calls the in-page fake API with the page's own patched fetch, the same path the app's buttons take. */
const api = (page: Page, method: string, path: string, body?: unknown): Promise<Reply> =>
  page.evaluate(
    async ({ method: m, path: p, body: b }) => {
      const res = await fetch(`/api${p}`, {
        method: m,
        ...(b === undefined
          ? {}
          : { body: JSON.stringify(b), headers: { 'content-type': 'application/json' } }),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Reply['body']) : {} };
    },
    { method, path, body },
  );

interface Account {
  id: string;
  name: string;
}
interface Profile {
  id: string;
  name: string;
  strategyName: string;
}

/** Waits for the first replay, then reads the demo's accounts and each account's profiles. */
async function world(
  page: Page,
): Promise<{ accounts: Account[]; profiles: Map<string, Profile[]> }> {
  await page.goto('#/');
  await expect(page.locator('[data-testid^="profile-card-"]').first()).toContainText(
    'Trailing Trade',
  );
  const accounts = (await api(page, 'GET', '/accounts')).body as unknown as Account[];
  const profiles = new Map<string, Profile[]>();
  for (const account of accounts) {
    profiles.set(
      account.id,
      (await api(page, 'GET', `/accounts/${account.id}/profiles`)).body as unknown as Profile[],
    );
  }
  return { accounts, profiles };
}

const card = (page: Page, name: string) =>
  page.locator('[data-testid^="profile-card-"]').filter({ hasText: name }).first();

test('the account switcher shows each account its own profiles', async ({ page }) => {
  const problems: string[] = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const [main, testnet] = accounts as [Account, Account];
  const strategies = (await api(page, 'GET', '/strategies')).body as unknown as {
    displayName: string;
  }[];

  // One card per registered strategy, so a strategy added later must show up here with no spec edit.
  for (const strategy of strategies) await expect(card(page, strategy.displayName)).toBeVisible();
  expect(profiles.get(main.id)).toHaveLength(strategies.length);
  await expect(card(page, 'Testnet Trailing Trade')).toHaveCount(0);

  await page.getByTestId('account-switcher-trigger').click();
  await page.getByTestId(`account-switcher-item-${testnet.id}`).click();
  await expect(card(page, 'Testnet Trailing Trade')).toBeVisible();
  await expect(card(page, 'Momentum')).toHaveCount(0);
  expect(profiles.get(testnet.id)).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('every profile page renders and shows its own symbols', async ({ page }) => {
  const problems = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  for (const account of accounts) {
    for (const profile of profiles.get(account.id) ?? []) {
      const symbols = (
        await api(page, 'GET', `/accounts/${account.id}/profiles/${profile.id}/symbols`)
      ).body as unknown as { symbol: string }[];
      expect(symbols.length, profile.name).toBeGreaterThan(0);
      await page.goto(`#/accounts/${account.id}/profiles/${profile.id}`);
      await expect(page.getByText('At a glance', { exact: false }).first()).toBeVisible();
      await expect(page.locator(`a[href*="/symbols/${symbols[0]?.symbol}"]`).first()).toBeVisible();
      await expect(page.locator('body')).not.toContainText(DEMO_FAILURE);
    }
  }
  expect(problems).toEqual([]);
});

test('a write button shows the read-only message and changes nothing', async ({ page }) => {
  const problems = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const main = accounts[0] as Account;
  const tt = profiles.get(main.id)?.find((p) => p.strategyName === 'trailing-trade') as Profile;

  await page.goto(`#/accounts/${main.id}/profiles/${tt.id}/general`);
  await page.getByTestId('profile-general-name-input').fill('Renamed by a visitor');
  await page.getByTestId('profile-general-name-save').click();
  await expect(
    page.getByText('This demo is read-only. Changes cannot be saved.').first(),
  ).toBeVisible();

  const after = (await api(page, 'GET', `/accounts/${main.id}/profiles/${tt.id}`)).body;
  expect(after['name']).toBe(tt.name);
  await page.goto('#/');
  await expect(card(page, tt.name)).toBeVisible();
  await expect(card(page, 'Renamed by a visitor')).toHaveCount(0);
  // A refused write is an answer, not a demo failure.
  expect(problems).toEqual([]);
});

test('the backtest list shows a completed run per profile and its detail page renders', async ({
  page,
}) => {
  const problems = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const runsOf = async (account: Account, profile: Profile) =>
    (await api(page, 'GET', `/accounts/${account.id}/profiles/${profile.id}/backtests`)).body[
      'items'
    ] as { runId: string; status: string }[];
  // The run is pre-computed from the engine's extended replay, so it reads as running until that lands.
  await expect
    .poll(
      async () => {
        const statuses: string[] = [];
        for (const account of accounts) {
          for (const profile of profiles.get(account.id) ?? []) {
            statuses.push(...(await runsOf(account, profile)).map((run) => run.status));
          }
        }
        return statuses.length > 0 && statuses.every((status) => status === 'done');
      },
      { timeout: 45_000 },
    )
    .toBe(true);

  for (const account of accounts) {
    for (const profile of profiles.get(account.id) ?? []) {
      const runs = await runsOf(account, profile);
      expect(runs, profile.name).toHaveLength(1);
      await page.goto(`#/accounts/${account.id}/profiles/${profile.id}/backtest?view=history`);
      await expect(page.getByTestId(`backtest-load-${runs[0]?.runId}`)).toBeVisible();
    }
  }

  const main = accounts[0] as Account;
  const tt = profiles.get(main.id)?.find((p) => p.strategyName === 'trailing-trade') as Profile;
  const [run] = await runsOf(main, tt);
  await page.goto(`#/accounts/${main.id}/profiles/${tt.id}/backtest?view=history`);
  await page.getByTestId(`backtest-load-${run?.runId}`).click();
  await expect(page.getByTestId('backtest-fills-table')).toBeVisible();
  await expect(page.locator('body')).not.toContainText(DEMO_FAILURE);
  expect(problems).toEqual([]);
});

test('the header strip and the home page agree on open positions after load', async ({ page }) => {
  await stubBinance(page);
  await page.goto('#/');
  const cards = page.locator('[data-testid^="profile-card-"]');
  // Reads wait for every profile's first replay, so the first paint already holds the complete world and the two surfaces cannot have cached different ones.
  await expect(cards.first()).toContainText(/\d+ pos/);
  const ticker = page
    .locator('[data-testid="topbar-ticker"], [data-testid="topbar-ticker-mobile"]')
    .locator('visible=true')
    .first();
  const header = Number(/Positions\s*(\d+)/i.exec(await ticker.innerText())?.[1]);
  const body = (await cards.allInnerTexts())
    .map((text) => Number(/(\d+) pos/.exec(text)?.[1] ?? 0))
    .reduce((a, b) => a + b, 0);
  expect(body).toBeGreaterThan(0);
  expect(header).toBe(body);
});

test('market breadth counts every USDT pair on the exchange, not just the demo coins', async ({
  page,
}) => {
  await stubBinance(page);
  await page.goto('#/');
  const meter = page.getByTestId('market-trend-breadth').getByRole('meter');
  // The demo trades nine coins, so a count in the hundreds can only come from the all-symbols tickers.
  await expect(meter).toHaveAttribute('aria-label', /of ([1-9]\d{2,}) pairs up/);
});

test('pages the hosted demo hides render their normal state, with no secret and no hosted wording', async ({
  page,
}) => {
  const problems = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const main = accounts[0] as Account;
  const tt = profiles.get(main.id)?.find((p) => p.strategyName === 'trailing-trade') as Profile;
  for (const route of [
    `/accounts/${main.id}/api-key`,
    `/accounts/${main.id}/settings`,
    `/accounts/${main.id}/profiles/${tt.id}`,
    `/accounts/${main.id}/profiles/${tt.id}/backtest?view=history`,
    '/settings/backup-restore',
    '/settings/security',
  ]) {
    await page.goto(`#${route}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body'), route).not.toContainText(
      /live demo|operator.s own|disabled in the|could not load|failed to load/i,
    );
  }
  await page.goto('#/settings');
  await expect(page.getByTestId('ops-notify-card')).toBeVisible();
  await expect(page.getByTestId('ops-notify-card')).not.toContainText(/could not|unavailable/i);
  const key = (await api(page, 'GET', `/accounts/${main.id}/api-key`)).body;
  expect(Object.keys(key).sort()).toEqual([
    'createdAt',
    'label',
    'last4',
    'verificationError',
    'verificationStatus',
    'verifiedAt',
  ]);
  expect(problems).toEqual([]);
});

test('orders, fees and trades come from one order ledger, as the live archive defines them', async ({
  page,
}) => {
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const main = accounts[0] as Account;
  const tt = profiles.get(main.id)?.find((p) => p.strategyName === 'trailing-trade') as Profile;
  const base = `/accounts/${main.id}/profiles/${tt.id}`;
  type Row = Record<string, unknown>;

  const archive = (await api(page, 'GET', `${base}/trade-archive`)).body['items'] as Row[];
  expect(archive.length).toBeGreaterThan(0);
  for (const trade of archive) {
    // Fees per asset as the real archive writes them, never the empty object that renders as a dash.
    expect(Object.keys(trade['fees'] as object), String(trade['id'])).toContain('USDT');
    expect(trade['feeBasis']).toBe('exact');
  }
  const detail = (await api(page, 'GET', `${base}/trade-archive/${archive[0]?.['id']}`)).body;
  const legs = detail['orders'] as Row[];
  // A volume-capped exit is one order with several fills, so it is one leg and one trade, not many.
  expect(new Set(legs.map((leg) => leg['orderId'])).size).toBe(legs.length);

  const symbols = (await api(page, 'GET', `${base}/symbols`)).body as unknown as {
    symbol: string;
  }[];
  const orders: Row[] = [];
  for (const { symbol } of symbols) {
    orders.push(
      ...((await api(page, 'GET', `${base}/symbols/${symbol}/orders`)).body['items'] as Row[]),
    );
  }
  // The history keeps filled orders after they leave the book, as the live orders table does.
  expect(orders.some((order) => order['status'] === 'FILLED')).toBe(true);

  // The scoreboard's net figure needs the fee basis the real API always sends, even with no discovery trades.
  const board = await api(page, 'GET', `${base}/discovery-scoreboard?period=a`);
  expect(board.status).toBe(200);
  expect(JSON.stringify(board.body)).toContain('"feeBasis":"exact"');
});

test('every download link the app renders is answered by the demo, never dropped', async ({
  page,
}) => {
  // A download link is a browser navigation, so the source scan that pairs fetch calls with demo routes never sees it. This walks the pages that render one and asks the demo for each.
  const problems = watch(page);
  await stubBinance(page);
  const { accounts, profiles } = await world(page);
  const main = accounts[0] as Account;
  const profile = (profiles.get(main.id) ?? [])[0] as Profile;
  const base = `/accounts/${main.id}/profiles/${profile.id}`;
  const hrefs = new Set<string>();
  for (const route of [
    `${base}/history?section=archive`,
    `${base}/history?section=audit`,
    `${base}/history?section=logs`,
    '/settings/backup-restore',
  ]) {
    await page.goto(`#${route}`);
    const links = page.locator('a[href^="/api/"]');
    await expect(links.first(), route).toBeAttached();
    for (const href of await links.evaluateAll((els) => els.map((el) => el.getAttribute('href'))))
      if (href) hrefs.add(href);
  }
  // Positive control: the trade, audit, log and backup links must all have been found.
  expect(hrefs.size).toBeGreaterThanOrEqual(4);
  for (const href of hrefs) {
    const reply = await page.evaluate(async (url) => {
      const res = await fetch(url);
      const text = await res.text();
      return { status: res.status, text };
    }, href);
    // A refusal is fine when it says why (the backup dump); a missing handler or a crash is not.
    const answered =
      reply.status < 400 || (reply.status === 403 && /"message":"[^"]+"/.test(reply.text));
    expect(answered, `${href} answered ${reply.status}: ${reply.text.slice(0, 120)}`).toBe(true);
  }
  expect(problems).toEqual([]);
});

test('a typed sign-in, set-up or consent address lands on the dashboard, not a form that cannot work', async ({
  page,
}) => {
  await stubBinance(page);
  for (const path of ['/login', '/onboarding', '/consent']) {
    await page.goto(`#${path}`);
    await expect(page.locator('[data-testid^="profile-card-"]').first()).toContainText(
      'Trailing Trade',
    );
    await expect(page).not.toHaveURL(new RegExp(`#${path}`));
  }
});
