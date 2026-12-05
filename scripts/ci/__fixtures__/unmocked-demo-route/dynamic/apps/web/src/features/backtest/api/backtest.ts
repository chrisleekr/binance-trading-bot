import { apiFetch } from '../../../shared/lib/api';

export const read = (path: string, method: string): Promise<unknown> =>
  apiFetch(path, {}, { method });
