import { WsEvent } from '@app/contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { exposePriceSource, pushFrames } from '@/demo';
import { getSnapshot } from '@/demo/engine/engine';
import { FakeWebSocket } from '@/demo/socket';
import { backtestRunId } from '@/demo/store';

import { startOffline } from './_engine';

const sockets: FakeWebSocket[] = [];

/** Opens one fake socket per seeded profile and records what each receives. */
const openAll = async () => {
  const received = new Map<string, WsEvent[]>();
  for (const profile of getSnapshot().world.profiles) {
    const socket = new FakeWebSocket(`ws://localhost/api/accounts/a/profiles/${profile.id}/ws`);
    const frames: WsEvent[] = [];
    socket.onmessage = (event) => frames.push(WsEvent.parse(JSON.parse(event.data as string)));
    received.set(profile.id, frames);
    sockets.push(socket);
  }
  await Promise.resolve();
  return received;
};

describe('exposePriceSource', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await startOffline();
  }, 60_000);

  it('tells the banner a frozen snapshot is frozen, and when it ends', () => {
    const seen = vi.fn();
    window.addEventListener('demo-prices', seen);
    exposePriceSource(getSnapshot());
    expect(getSnapshot().source).toBe('fallback');
    expect(document.documentElement.dataset['demoPrices']).toBe(String(getSnapshot().tipMs));
    expect(seen).toHaveBeenCalledTimes(1);
    exposePriceSource({ ...getSnapshot(), source: 'binance' });
    expect(document.documentElement.dataset['demoPrices']).toBe('live');
  });
});

describe('pushFrames', () => {
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await startOffline();
  }, 60_000);
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });

  it('gives every profile every topic the pages listen to on any replay publish', async () => {
    const received = await openAll();
    pushFrames(getSnapshot(), 'replay');
    expect(received.size).toBeGreaterThan(1);
    for (const [profileId, frames] of received) {
      const topics = new Set(frames.map((f) => f.topic));
      expect([...topics].sort(), profileId).toEqual([
        'logs',
        'orders',
        'profile-state',
        'symbol-state',
      ]);
    }
  });

  it('announces each pre-computed backtest by its run id and nothing else when it lands', async () => {
    const received = await openAll();
    pushFrames(getSnapshot(), 'backtest');
    for (const [profileId, frames] of received) {
      const complete = frames.filter((f) => f.topic === 'backtest-complete');
      expect(
        complete.map((f) => f.payload),
        profileId,
      ).toEqual([{ runId: backtestRunId(profileId) }]);
      expect(frames.some((f) => f.topic === 'orders')).toBe(false);
    }
  });

  it('sends only prices for a market-only publish', async () => {
    const received = await openAll();
    pushFrames(getSnapshot(), 'market');
    for (const frames of received.values()) {
      expect(new Set(frames.map((f) => f.topic))).toEqual(new Set(['symbol-state']));
    }
  });
});
