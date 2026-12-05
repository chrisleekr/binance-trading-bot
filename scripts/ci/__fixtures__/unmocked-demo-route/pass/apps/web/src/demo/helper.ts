import { apiFetch } from '../shared/lib/api';

export const demoOwnCall = (): Promise<unknown> =>
  apiFetch('/accounts/{accountId}/profiles/{profileId}/orders', {});
