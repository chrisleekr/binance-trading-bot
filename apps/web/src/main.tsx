import type { OnboardingStatus } from '@app/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { planUnauthorizedRedirect } from '@/app/unauthorized-redirect';
import { ONBOARDING_STATUS_QUERY_KEY } from '@/features/auth/api/auth';
import { setOnUnauthorized } from '@/shared/lib/api';
import { setupPwa } from '@/shared/lib/pwa';
import { createQueryClient } from '@/shared/lib/query-client';
import { router } from '@/router';
import '@/styles/app.css';

async function start(): Promise<void> {
  // The demo has no backend and must never be served stale from a service worker cache.
  if (import.meta.env.MODE === 'demo') {
    const { installDemoBackend } = await import('@/demo');
    installDemoBackend();
  } else {
    setupPwa();
  }

  const queryClient = createQueryClient();
  router.update({ context: { queryClient } });

  setOnUnauthorized((returnTo) => {
    const status = queryClient.getQueryData<OnboardingStatus>(ONBOARDING_STATUS_QUERY_KEY);
    const plan = planUnauthorizedRedirect(
      router.state.location.pathname,
      returnTo,
      status?.demoMode ?? false,
    );
    if (plan) void router.navigate(plan);
  });

  const rootEl = document.getElementById('root');
  if (!rootEl) throw new Error('#root element missing in index.html');

  createRoot(rootEl).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

start().catch((error: unknown) => {
  // A rejected startup (for example the demo chunk failing to load) would otherwise leave a blank page.
  console.error('app failed to start', error);
  const root = document.getElementById('root');
  if (root) root.textContent = 'The app failed to load. Reload the page to try again.';
});
