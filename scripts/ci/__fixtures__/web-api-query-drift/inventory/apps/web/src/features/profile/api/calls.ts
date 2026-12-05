import { apiFetch } from '../../../shared/lib/api';

const endpoint = (tail: string): string => `/accounts/{accountId}/profiles${tail}`;
const profilePath = (tail: string): string => endpoint(tail);

export const nested = (): Promise<unknown> => apiFetch(profilePath('/x'));
export const computedMethod = (): Promise<unknown> => fetch('/api/computed', { ['method']: 'POST' });
export const assets = (): Promise<Response> => fetch(`/assets/config.json`);
export const apiTemplate = (): Promise<Response> => fetch(`/api/tpl`);
export const assetsDynamic = (name: string): Promise<Response> => fetch(`/assets/${name}`);
export const dotted = (): Promise<Response> => fetch('/assets/../api/x');
export const dottedTemplate = (id: string): Promise<Response> => fetch(`/assets/%2E%2E/api/profiles/${id}`);
