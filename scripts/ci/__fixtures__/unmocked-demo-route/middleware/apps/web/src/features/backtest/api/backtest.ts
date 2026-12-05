import { apiFetch } from '../../../shared/lib/api';

export const read = (): Promise<unknown> => apiFetch('/accounts/{accountId}/profiles/{profileId}/logs', {});

export const unhandled = (): Promise<unknown> =>
  apiFetch('/accounts/{accountId}/profiles/{profileId}/orders', {});
