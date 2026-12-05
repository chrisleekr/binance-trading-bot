import type { ErrorCode } from '@app/contracts';

import { buildSeed, type DemoProfile } from './seed';

/** A request the demo answers with a contract error code instead of a result, the way the API's `HttpError` does. */
export class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** The one world the demo shows. Built once from the registry's defaults and never replaced. */
export const WORLD = buildSeed();

/**
 * @param id - A profile id.
 * @param accountId - When given, the profile must belong to this account.
 * @returns The profile.
 * @throws {Refusal} NOT_FOUND, as the API answers for a profile that is not the caller's.
 */
export const requireProfile = (id: string, accountId?: string): DemoProfile => {
  const found = WORLD.profiles.find(
    (p) => p.id === id && (accountId === undefined || p.accountId === accountId),
  );
  if (!found) throw new Refusal('NOT_FOUND', 'profile');
  return found;
};

/**
 * @param id - An account id.
 * @returns The account.
 * @throws {Refusal} NOT_FOUND when the id is not one of the demo's accounts.
 */
export const requireAccount = (id: string) => {
  const found = WORLD.accounts.find((a) => a.id === id);
  if (!found) throw new Refusal('NOT_FOUND', 'account');
  return found;
};
