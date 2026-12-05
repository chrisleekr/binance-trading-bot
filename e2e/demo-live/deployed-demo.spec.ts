// Loads the deployed demo against real Binance and fails on anything a visitor would see break: an unhandled call, a payload the app's schemas reject, an uncaught error, a registered strategy with no profile card, or a demo that renders but holds no position or order.

import { expect, test } from '@playwright/test';

// `demo engine:` is the engine's own warning and error prefix, including the one for falling back to the bundled snapshot, which a visitor sees as prices frozen at an old date.
const DEMO_FAILURE = /\[demo\]|demo engine:|PARSE_FAILED|response failed schema validation/;

test('the deployed demo opens on the dashboard with no demo failure', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => {
    // The engine reports supported outcomes, such as a short history window, at info level; only warnings and errors are failures.
    if (message.type() !== 'warning' && message.type() !== 'error') return;
    if (DEMO_FAILURE.test(message.text())) problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));

  await page.goto('#/');
  await expect(page.getByTestId('demo-banner')).toContainText('Read-only demo');
  // Positive control: an empty app would otherwise pass every negative check below. The strategy list is read from the demo's own API, so a strategy registered later needs a card with no edit here.
  const strategies = await page.evaluate(
    async () => (await (await fetch('/api/strategies')).json()) as { displayName: string }[],
  );
  expect(strategies.length).toBeGreaterThan(0);
  const cards = page.locator('[data-testid^="profile-card-"]');
  for (const { displayName } of strategies) {
    await expect(cards.filter({ hasText: displayName }).first()).toBeVisible();
  }
  // A demo that renders its cards but trades nothing looks empty to a visitor, so some card must report a held position or a resting order. The cards fill as each profile's replay lands.
  await expect
    .poll(async () => (await cards.allInnerTexts()).join(' '), { timeout: 60_000 })
    .toMatch(/[1-9]\d* (pos|orders)/);
  await page.waitForLoadState('networkidle');
  // The banner names no price source until the engine reports one, so this is checked only after the cards have filled from a loaded market. A silent fallback to the bundled candles fails here.
  await expect(page.getByTestId('demo-banner')).toHaveText('Read-only demo · live prices');

  await expect(page.locator('body')).not.toContainText(DEMO_FAILURE);
  expect(problems).toEqual([]);
});
