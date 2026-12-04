import { apiFetch } from '../../../shared/lib/api';

export const read = (): Promise<unknown> => apiFetch('/accounts/{accountId}/profiles/{profileId}/logs', {});

export const denied = (): Promise<unknown> => apiFetch('/account/ai-provider', {});

export const signIn = (): Promise<unknown> => apiFetch('/auth/sign-in/email', {});

export const refused = (): Promise<unknown> =>
  apiFetch('/accounts/{accountId}/profiles/{profileId}/start', {}, { method: 'POST' });
