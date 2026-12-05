// Playwright config for the backendless browser demo. Kept apart from the default config so the default lane's browser-bootstrap honesty gate never sees these specs, and serving needs no database, Redis or Binance fixture.

import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

const config: PlaywrightTestConfig = defineConfig({
  testDir: './demo',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    // Matches the port and base path scripts/ci/test-demo.sh serves the demo build on, and the subpath Pages deploys it at; specs use base-relative URLs ('#/') because a leading slash would resolve against the origin root. IPv4 literal because `localhost` can resolve to ::1 first.
    baseURL: 'http://127.0.0.1:4179/binance-trading-bot/demo/',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium-mobile',
      use: { ...devices['Pixel 5'], viewport: { width: 375, height: 667 } },
    },
    {
      name: 'chromium-desktop',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 } },
    },
  ],
});

export default config;
