// Playwright config for the nightly check of the DEPLOYED browser demo. It hits real GitHub Pages and real Binance public endpoints on purpose: the CI demo lane stubs Binance, so only this run can see Binance API, CORS or regional changes and a bad Pages deploy.

import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

const config: PlaywrightTestConfig = defineConfig({
  testDir: './demo-live',
  fullyParallel: false,
  workers: 1,
  retries: 1,
  forbidOnly: true,
  timeout: 90_000,
  expect: { timeout: 30_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env['DEMO_URL'] ?? 'https://chrisleekr.github.io/binance-trading-bot/demo/',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium-desktop', use: { ...devices['Desktop Chrome'] } }],
});

export default config;
