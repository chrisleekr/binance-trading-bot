import {
  ActiveSessionList,
  AiProviderConfigView,
  ApiKeyResponse,
  AuthSecuritySettings,
  BackupConfigResponse,
  LIVE_DEMO_DENIED_ROUTES,
  NotifyProviderList,
  NotifyProviderSavedConfig,
  OpsNotifyConfig,
  SecurityEventPage,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';

import { demoApp } from '@/demo/server';
import { TT_PROFILE_ID } from '@/demo/engine/seed';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const prof = `/api/accounts/${ACCOUNT}/profiles/${TT_PROFILE_ID}`;

/** Every read the web app makes whose path the hosted live demo denies, with the schema the web parses it with. */
const DENIED_ON_THE_HOSTED_DEMO: readonly (readonly [string, z.ZodType])[] = [
  [`/api/accounts/${ACCOUNT}/api-key`, ApiKeyResponse],
  ['/api/account/ai-provider', AiProviderConfigView],
  ['/api/account/ops-notify', OpsNotifyConfig],
  ['/api/backup/config', BackupConfigResponse],
  ['/api/auth/sessions', ActiveSessionList],
  ['/api/auth/security-settings', AuthSecuritySettings],
  ['/api/auth/security-events', SecurityEventPage],
  [`${prof}/notify-providers`, NotifyProviderList],
  [`${prof}/notify-providers/slack`, NotifyProviderSavedConfig],
];

const get = (path: string) => demoApp.fetch(new Request(`http://localhost${path}`));

describe('reads the hosted live demo denies', () => {
  it.each(DENIED_ON_THE_HOSTED_DEMO)(
    'answers %s with a valid secret-free payload, not the live-demo refusal',
    async (path, schema) => {
      const res = await get(path);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).not.toMatch(/live demo/i);
      expect(schema.safeParse(JSON.parse(text)).success).toBe(true);
    },
  );

  it('are all on the live-demo deny-list, so the list this test follows is the real one', () => {
    const denied = LIVE_DEMO_DENIED_ROUTES.map((entry) => entry.split(' ')[1] ?? '');
    const covers = (path: string): boolean =>
      denied.some((pattern) => {
        const re = new RegExp(
          `^${pattern.replace('/*', '(/.*)?').replace(/:[A-Za-z]+/g, '[^/]+')}$`,
        );
        return re.test(path);
      });
    for (const [path] of DENIED_ON_THE_HOSTED_DEMO) expect(covers(path), path).toBe(true);
  });

  it('reports no AI credential and no stored key material', async () => {
    const ai = AiProviderConfigView.parse(await (await get('/api/account/ai-provider')).json());
    expect([ai.anthropic.hasApiKey, ai.anthropic.hasOauthToken, ai.openai.hasApiKey]).toEqual([
      false,
      false,
      false,
    ]);
    const key = ApiKeyResponse.parse(await (await get(`/api/accounts/${ACCOUNT}/api-key`)).json());
    expect(Object.keys(key).sort()).toEqual([
      'createdAt',
      'label',
      'last4',
      'verificationError',
      'verificationStatus',
      'verifiedAt',
    ]);
  });

  it('describes the notifiers the real registry offers, with nothing saved', async () => {
    const list = NotifyProviderList.parse(await (await get(`${prof}/notify-providers`)).json());
    expect(list.map((p) => p.name).sort()).toEqual(['slack', 'telegram', 'webhook']);
    const saved = NotifyProviderSavedConfig.parse(
      await (await get(`${prof}/notify-providers/webhook`)).json(),
    );
    expect([saved.enabled, saved.config]).toEqual([null, null]);
    // A name the registry does not know is the API's real 404, not an empty form.
    expect((await get(`${prof}/notify-providers/nope`)).status).toBe(404);
  });

  it('still refuses every write on those paths', async () => {
    for (const [path] of DENIED_ON_THE_HOSTED_DEMO) {
      for (const method of ['PUT', 'PATCH', 'POST', 'DELETE']) {
        const res = await demoApp.fetch(new Request(`http://localhost${path}`, { method }));
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.text()).toContain('This demo is read-only');
      }
    }
  });
});
