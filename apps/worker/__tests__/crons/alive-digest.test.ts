// Contract for createAliveDigest — the alive cron's per-profile digest.
// Fetches Binance balances and fans them out to the profile's notifiers;
// no-ops cleanly when there are no notifiers or no credentials.

import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import type { AnyNotifyProvider, NotifyProviderRegistry } from '@app/notify';

import { createAliveDigest, tradingStatus } from '../../src/crons/alive-digest.js';
import type { NotifierRowInput } from '../../src/notifiers/lookup.js';
import type { ActiveProfile } from '../../src/profile-manager/profile-manager.js';

const stubLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

const profile: ActiveProfile = {
  profileId: 'p1',
  userId: 'u1',
  candleInterval: '1h',
  symbols: ['BTCUSDT'],
} as unknown as ActiveProfile;

const TRADING = JSON.stringify({ status: 'TRADING' });

const notifierRow = (overrides?: Partial<NotifierRowInput>): NotifierRowInput => ({
  provider: 'slack',
  config: { channel: '#trades' },
  secrets: { webhookUrl: 'https://hooks.example/abc' },
  enabled: true,
  ...overrides,
});

const restWith = (balances: readonly { asset: string; free: string; locked: string }[]) =>
  ({ getAccount: async () => ({ balances }) }) as never;

describe('createAliveDigest', () => {
  it('skips the digest when the profile has no notifiers configured', async () => {
    const resolveBinance = vi.fn(async () => restWith([]));
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance,
      listNotifiers: async () => [],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
    })(profile);
    // No notifiers → no point spending a Binance call.
    expect(resolveBinance).not.toHaveBeenCalled();
  });

  it('skips the digest when the alive event is muted', async () => {
    const resolveBinance = vi.fn(async () => restWith([]));
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance,
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => false,
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
    })(profile);
    // Muted → no notifier resolution and no Binance call.
    expect(resolveBinance).not.toHaveBeenCalled();
  });

  it('skips disabled notifier rows', async () => {
    const resolveBinance = vi.fn(async () => restWith([]));
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance,
      listNotifiers: async () => [notifierRow({ enabled: false })],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
    })(profile);
    expect(resolveBinance).not.toHaveBeenCalled();
  });

  it('skips the digest when the profile has no resolvable credentials', async () => {
    const send = vi.fn(async () => undefined);
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance: async () => null,
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: {
        get: () => ({ name: 'slack', send }),
      } as unknown as NotifyProviderRegistry,
    })(profile);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a digest of non-zero balances to each configured notifier', async () => {
    const send = vi.fn<AnyNotifyProvider['send']>(async () => undefined);
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance: async () =>
        restWith([
          { asset: 'BTC', free: '0.5', locked: '0' },
          { asset: 'USDT', free: '0', locked: '0' },
          { asset: 'ETH', free: '0', locked: '2' },
        ]),
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => 'RealNet-Momentum',
      notifyRegistry: {
        get: (name: string) => (name === 'slack' ? { name: 'slack', send } : undefined),
      } as unknown as NotifyProviderRegistry,
    })(profile);

    expect(send).toHaveBeenCalledTimes(1);
    const arg = send.mock.calls[0]?.[0];
    if (!arg) throw new Error('expected one notification');
    expect(arg.message.topic).toBe('alive');
    expect(arg.message.title).toBe('Periodic summary');
    expect(arg.message.profile).toBe('RealNet-Momentum');
    expect(arg.message.severity).toBe('info');
    expect(arg.message.body).toBe('Running normally. 1 symbol active.');
    expect(arg.message.fields?.some((f) => f.label === 'Not trading')).toBe(false);
    // The zero-balance USDT row is dropped; BTC (free) and ETH (locked, total 2) stay.
    const holdings = arg.message.fields?.find((f) => f.label === 'Holdings')?.value;
    expect(holdings).toBe('0.5 BTC, 2 ETH');
    // config + secrets merged for the provider.
    expect(arg.config).toMatchObject({
      channel: '#trades',
      webhookUrl: 'https://hooks.example/abc',
    });
  });

  it('caps the holdings list with "+N more" and omits the profile when the name is unresolved', async () => {
    const send = vi.fn<AnyNotifyProvider['send']>(async () => undefined);
    // Eight held assets: HOLDINGS_CAP is 6, so two collapse into "+2 more".
    const balances = Array.from({ length: 8 }, (_, i) => ({
      asset: `A${i}`,
      free: '1',
      locked: '0',
    }));
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance: async () => restWith(balances),
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: {
        get: (name: string) => (name === 'slack' ? { name: 'slack', send } : undefined),
      } as unknown as NotifyProviderRegistry,
    })(profile);

    const message = send.mock.calls[0]?.[0];
    if (!message) throw new Error('expected one notification');
    expect(message.message.profile).toBeUndefined();
    expect(message.message.fields?.find((f) => f.label === 'Holdings')?.value).toContain('+2 more');
  });

  it('raises the digest to a warning that tells halted symbols from ones it could not check', async () => {
    const send = vi.fn<AnyNotifyProvider['send']>(async () => undefined);
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance: async () => restWith([]),
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: async () => [TRADING, JSON.stringify({ status: 'BREAK' }), null],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: {
        get: (name: string) => (name === 'slack' ? { name: 'slack', send } : undefined),
      } as unknown as NotifyProviderRegistry,
    })({ ...profile, symbols: ['BTCUSDT', 'PNUTUSDT', 'OLDUSDT'] });

    const arg = send.mock.calls[0]?.[0];
    if (!arg) throw new Error('expected one notification');
    expect(arg.message.severity).toBe('warn');
    expect(arg.message.body).toBe(
      'Running. Binance is not trading 1 of 3 symbols. The bot cannot buy or sell there until Binance reopens it. The bot could not check whether Binance is trading 1 of 3 symbols. If this repeats tomorrow, the pair may be delisted.',
    );
    expect(arg.message.fields?.find((f) => f.label === 'Not trading')?.value).toBe(
      'PNUTUSDT (Binance status BREAK)',
    );
    expect(arg.message.fields?.find((f) => f.label === 'Not checked')?.value).toBe('OLDUSDT');
  });

  it.each([
    ['the cache read fails', async () => Promise.reject(new Error('redis down'))],
    ['a cached row is not JSON', async () => ['{broken']],
  ])('still sends the digest, without claiming all is normal, when %s', async (_label, read) => {
    const send = vi.fn<AnyNotifyProvider['send']>(async () => undefined);
    const warn = vi.fn();
    await createAliveDigest({
      logger: { ...stubLogger, warn } as unknown as Logger,
      resolveBinance: async () => restWith([]),
      listNotifiers: async () => [notifierRow()],
      readSymbolInfos: read,
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: {
        get: (name: string) => (name === 'slack' ? { name: 'slack', send } : undefined),
      } as unknown as NotifyProviderRegistry,
    })(profile);
    expect(send.mock.calls[0]?.[0].message.body).toBe(
      'Running. The bot could not check whether Binance is trading 1 of 1 symbol. If this repeats tomorrow, the pair may be delisted.',
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'p1' }),
      expect.stringContaining('cache failed'),
    );
  });

  it.each([
    ['muted', { isEventEnabled: async () => false, listNotifiers: async () => [notifierRow()] }],
    ['without a notifier', { isEventEnabled: async () => true, listNotifiers: async () => [] }],
  ])('logs a not-trading symbol even when the profile is %s', async (_label, gates) => {
    const warn = vi.fn();
    await createAliveDigest({
      logger: { ...stubLogger, warn } as unknown as Logger,
      resolveBinance: async () => restWith([]),
      readSymbolInfos: async () => [JSON.stringify({ status: 'BREAK' })],
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
      ...gates,
    })(profile);
    expect(warn).toHaveBeenCalledWith(
      { profileId: 'p1', halted: ['BTCUSDT (Binance status BREAK)'], unknown: [] },
      expect.stringContaining('not known to be trading'),
    );
  });

  it('logs nothing about trading status while every symbol trades', async () => {
    const warn = vi.fn();
    await createAliveDigest({
      logger: { ...stubLogger, warn } as unknown as Logger,
      resolveBinance: async () => restWith([]),
      listNotifiers: async () => [],
      readSymbolInfos: async () => [TRADING],
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
    })(profile);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not read the exchange-info cache for a profile with no symbols', async () => {
    const readSymbolInfos = vi.fn(async () => []);
    await createAliveDigest({
      logger: stubLogger,
      resolveBinance: async () => restWith([]),
      listNotifiers: async () => [],
      readSymbolInfos,
      isEventEnabled: async () => true,
      resolveProfileName: async () => null,
      notifyRegistry: { get: () => undefined } as unknown as NotifyProviderRegistry,
    })({ ...profile, symbols: [] });
    expect(readSymbolInfos).not.toHaveBeenCalled();
  });
});

describe('tradingStatus', () => {
  it('keeps symbol order and counts a missing cache row as unknown, not halted', () => {
    expect(
      tradingStatus(
        ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'],
        [null, TRADING, JSON.stringify({ status: 'HALT' }), TRADING],
      ),
    ).toEqual({ halted: ['CUSDT (Binance status HALT)'], unknown: ['AUSDT'] });
  });

  it('returns nothing for a profile with no symbols', () => {
    expect(tradingStatus([], [])).toEqual({ halted: [], unknown: [] });
  });
});
