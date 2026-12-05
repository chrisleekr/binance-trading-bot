export const demoApp = {
  routes: [
    { method: 'GET', path: '/api/accounts/:accountId/profiles/:profileId/logs' },
    { method: 'ALL', path: '/api/account/ai-provider' },
    { method: 'ALL', path: '/api/auth/sign-in/*' },
    { method: 'POST', path: '/api/*' },
    { method: 'ALL', path: '/api/*' },
  ],
};
