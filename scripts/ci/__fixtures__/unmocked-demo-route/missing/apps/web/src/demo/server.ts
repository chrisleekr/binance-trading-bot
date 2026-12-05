export const demoApp = {
  routes: [
    { method: 'GET', path: '/api/accounts/:accountId/profiles/:profileId/logs' },
    { method: 'ALL', path: '/api/accounts/:accountId/profiles/:profileId/notify-providers/*' },
    { method: 'POST', path: '/api/*' },
    { method: 'ALL', path: '/api/*' },
  ],
};
