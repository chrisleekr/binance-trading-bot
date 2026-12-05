import { WsEvent, WsTopic } from '@app/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeWebSocket, TOPIC_COVERAGE, pushFrame, startHeartbeat } from '@/demo/socket';

const PROFILE = '22222222-2222-4222-8222-222222222222';
const url = `ws://localhost/api/accounts/a/profiles/${PROFILE}/ws`;

const open = async (target = url): Promise<{ socket: FakeWebSocket; frames: WsEvent[] }> => {
  const socket = new FakeWebSocket(target);
  const frames: WsEvent[] = [];
  socket.onmessage = (event) => frames.push(WsEvent.parse(JSON.parse(event.data as string)));
  await Promise.resolve();
  return { socket, frames };
};

afterEach(() => vi.useRealTimers());

describe('topic coverage', () => {
  it('emits the seven topics the UI reads and explains the one it does not', () => {
    const emitted = Object.entries(TOPIC_COVERAGE)
      .filter(([, v]) => v === 'emitted')
      .map(([k]) => k)
      .sort();
    expect(emitted).toEqual([
      'backtest-complete',
      'backtest-progress',
      'heartbeat',
      'logs',
      'orders',
      'profile-state',
      'symbol-state',
    ]);
    for (const topic of WsTopic.options) expect(TOPIC_COVERAGE[topic]).toBeDefined();
  });
});

describe('pushFrame', () => {
  it('delivers a contract-valid, sequenced frame to the sockets of that profile only', async () => {
    const mine = await open();
    const other = await open('ws://localhost/api/accounts/a/profiles/someone-else/ws');
    pushFrame(PROFILE, 'orders', { reason: 'replay' });
    pushFrame(PROFILE, 'symbol-state', { symbol: 'BTCUSDT', currentPrice: null });
    expect(mine.frames.map((f) => f.topic)).toEqual(['orders', 'symbol-state']);
    expect(mine.frames[1]!.seq).toBe(mine.frames[0]!.seq + 1);
    expect(other.frames).toEqual([]);
    mine.socket.close();
    other.socket.close();
  });

  it('stops delivering once the socket closes', async () => {
    const { socket, frames } = await open();
    socket.close();
    pushFrame(PROFILE, 'orders', {});
    expect(frames).toEqual([]);
  });

  it('refuses a payload the contract rejects instead of dropping it silently', async () => {
    const { socket } = await open();
    expect(() => pushFrame(PROFILE, 'profile-state', { enabled: 'yes' } as never)).toThrow();
    socket.close();
  });
});

describe('heartbeat', () => {
  it('pings every open socket about every five seconds', async () => {
    vi.useFakeTimers();
    const { socket, frames } = await open();
    startHeartbeat();
    vi.advanceTimersByTime(5_000);
    vi.advanceTimersByTime(5_000);
    expect(frames.filter((f) => f.topic === 'heartbeat')).toHaveLength(2);
    socket.close();
  });
});
