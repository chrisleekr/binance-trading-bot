export const demoApp = {
  routes: [
    { method: 'GET', path: '/api/accounts/:accountId/profiles/:profileId/logs' },
    {
      method: 'ALL',
      path: '/api/accounts/*',
      handler: (_c: unknown, next: () => Promise<void>): Promise<void> => next(),
    },
    { method: 'POST', path: '/api/*' },
    { method: 'ALL', path: '/api/*' },
  ],
};
