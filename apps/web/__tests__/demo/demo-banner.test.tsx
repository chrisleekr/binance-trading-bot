import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DemoBanner } from '@/app/demo-banner';

afterEach(() => {
  vi.unstubAllEnvs();
  delete document.documentElement.dataset['demoPrices'];
});

describe('DemoBanner', () => {
  it('says the browser demo is read-only and offers no reset', () => {
    vi.stubEnv('MODE', 'demo');
    render(<DemoBanner />);
    expect(screen.getByTestId('demo-banner').textContent).toMatch(/^Read-only demo/);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('names no price source until the engine reports one', () => {
    vi.stubEnv('MODE', 'demo');
    render(<DemoBanner />);
    expect(screen.getByTestId('demo-banner').textContent).toBe('Read-only demo');
    act(() => {
      document.documentElement.dataset['demoPrices'] = 'live';
      window.dispatchEvent(new Event('demo-prices'));
    });
    expect(screen.getByTestId('demo-banner').textContent).toBe('Read-only demo · live prices');
  });

  it('names the frozen snapshot date once the engine reports one', () => {
    vi.stubEnv('MODE', 'demo');
    render(<DemoBanner />);
    act(() => {
      document.documentElement.dataset['demoPrices'] = String(Date.UTC(2026, 11, 1, 23, 59));
      window.dispatchEvent(new Event('demo-prices'));
    });
    const text = screen.getByTestId('demo-banner').textContent;
    expect(text).toBe('Read-only demo · prices from 2026-12-01');
    expect(text).not.toMatch(/live prices/);
  });

  it('keeps the hosted live-demo wording outside the browser demo', () => {
    vi.stubEnv('MODE', 'production');
    render(<DemoBanner />);
    expect(screen.getByTestId('demo-banner').textContent).toMatch(/resets nightly/i);
  });
});
