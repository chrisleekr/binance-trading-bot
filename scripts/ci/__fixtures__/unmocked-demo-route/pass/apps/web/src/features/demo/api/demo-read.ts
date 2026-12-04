import { apiFetch } from '../../../shared/lib/api';

export const demoNamedRead = (): Promise<unknown> =>
  apiFetch('/accounts/{accountId}/profiles/{profileId}/logs', {});
