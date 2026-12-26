import {
  AiProviderConfigView,
  ActiveSessionList,
  ApiKeyResponse,
  AuthSecuritySettings,
  BackupConfigResponse,
  DEFAULT_OPS_NOTIFY_CONFIG,
  NotifyProviderList,
  NotifyProviderSavedConfig,
  SecurityEventPage,
} from '@app/contracts';
import { buildNotifyRegistry } from '@app/notify';
import type { z } from 'zod';

import { ago } from '@/demo/store';

// The hosted live demo refuses these reads because the real API would hand back credentials. The browser demo holds none, so each is answered with the shape the API's own secret-free projection returns, built from the same contract defaults. Nothing here is a secret to hide: there is no stored key, token, webhook or session.

const DAY = 86_400_000;

/**
 * The account's API key as the API projects it: only the last four characters, never the key or secret.
 *
 * @returns A verified key row.
 */
export const apiKey = () =>
  ({
    label: 'Demo key',
    last4: '0000',
    createdAt: ago(30 * DAY),
    verificationStatus: 'ok',
    verifiedAt: ago(30 * DAY),
    verificationError: null,
  }) satisfies z.input<typeof ApiKeyResponse>;

/**
 * The AI provider settings as the API projects them, with the secrets replaced by `has*` flags. The values are the database column defaults of an untouched install.
 *
 * @returns A config with no credential set.
 */
export const aiProvider = () =>
  ({
    provider: 'anthropic',
    anthropic: { model: 'claude-sonnet-5-6', hasApiKey: false, hasOauthToken: false },
    openai: { baseUrl: 'http://host.docker.internal:11434/v1', model: '', hasApiKey: false },
  }) satisfies z.input<typeof AiProviderConfigView>;

/** @returns The account's ops alert toggles, every category at the contract default. */
export const opsNotify = () => DEFAULT_OPS_NOTIFY_CONFIG;

/**
 * Scheduled-backup settings as an untouched install reports them: off, with no dump on disk. The values are the database column defaults.
 *
 * @returns The settings and status the backup page renders.
 */
export const backupConfig = () =>
  ({
    enabled: false,
    intervalHours: 24,
    retentionCount: 14,
    lastBackupAt: null,
    nextDueAt: null,
    recentBackups: [],
  }) satisfies z.input<typeof BackupConfigResponse>;

/** @returns The one session a visitor has: this browser. */
export const sessions = () =>
  ({
    sessions: [
      {
        id: 'demo-session',
        createdAt: ago(0),
        lastActiveAt: ago(0),
        expiresAt: ago(-30 * DAY),
        ipAddress: null,
        userAgent: null,
        current: true,
      },
    ],
  }) satisfies z.input<typeof ActiveSessionList>;

/** @returns The sign-in limits at the contract defaults. */
export const securitySettings = () => AuthSecuritySettings.parse({});

/** @returns An empty security activity page, since nobody has signed in or out of the demo. */
export const securityEvents = () =>
  ({ events: [], nextBefore: null }) satisfies z.input<typeof SecurityEventPage>;

const registry = buildNotifyRegistry();

/** @returns Every notifier the real registry offers, described exactly as the API describes them. */
export const notifyProviders = (): NotifyProviderList =>
  registry.describeAll().map((d) => ({ ...d, secretFields: [...d.secretFields] }));

/**
 * One notifier with nothing saved, the API's own "not configured yet" answer.
 *
 * @param name - Provider name from the route.
 * @returns The descriptor with `enabled` and `config` null, or null for a name the registry does not know.
 */
export const notifyProviderSaved = (name: string): NotifyProviderSavedConfig | null => {
  const descriptor = registry.describeAll().find((d) => d.name === name);
  return descriptor
    ? { ...descriptor, secretFields: [...descriptor.secretFields], enabled: null, config: null }
    : null;
};
