import type { replayPrepared } from '@app/strategy-backtest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { binanceStub } from './_binance-stub';

type Input = Parameters<typeof replayPrepared>[0];
const captured: Input[] = [];

// A wrapper, not a replacement: the real replay still runs, so the engine reaches `ready`.
vi.mock('@app/strategy-backtest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@app/strategy-backtest')>();
  return {
    ...actual,
    replayPrepared: (input: Input) => {
      captured.push(input);
      return actual.replayPrepared(input);
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  captured.length = 0;
});

describe('replay wiring', () => {
  it('hands replayPrepared the demo pacing and yield, not a stand-in', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Reset first so the engine and this import share one module instance of replay.ts.
    vi.resetModules();
    const engine = await import('@/demo/engine/engine');
    const { paceDataSource, yieldToBrowser } = await import('@/demo/engine/replay');
    const ready = new Promise<void>((resolve) => {
      const off = engine.subscribe((snap) => {
        if (snap.status === 'ready') {
          off();
          resolve();
        }
      });
    });
    engine.startEngine(binanceStub().fetch);
    await ready;
    await engine.whenIdle();
    // Without this, an engine that never replays would pass the loop below.
    expect(captured).toHaveLength(engine.getSnapshot().world.profiles.length);
    for (const input of captured) {
      expect(input.paceDataSource).toBe(paceDataSource);
      expect(input.yieldToLoop).toBe(yieldToBrowser);
    }
  }, 120_000);
});
