import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installDemoBackend } from '@/demo';
import { startEngine } from '@/demo/engine/engine';
import { FakeWebSocket } from '@/demo/socket';
import { ACCOUNT_ID, TT_PROFILE_ID } from '@/demo/store';

// The install path starts the engine and the heartbeat, which have their own suites; here they must not run.
vi.mock('@/demo/engine/engine', async (original) => ({
  ...(await original<typeof import('@/demo/engine/engine')>()),
  startEngine: vi.fn(),
}));

describe('installDemoBackend', () => {
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realWebSocket;
  });

  it('sends non-api URLs to the original fetch and api URLs to the demo app', async () => {
    const original = vi.fn(() => Promise.resolve(new Response('ok')));
    globalThis.fetch = original as unknown as typeof fetch;
    installDemoBackend();

    await globalThis.fetch(`${globalThis.location.origin}/assets/app.js`);
    expect(original).toHaveBeenCalledTimes(1);

    const res = await globalThis.fetch(`${globalThis.location.origin}/api/auth/onboarding-status`);
    expect(original).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(globalThis.WebSocket).toBe(FakeWebSocket);
  });

  it('passes a non-api Request to the original fetch without wrapping it', async () => {
    const original = vi.fn(() => Promise.resolve(new Response('ok')));
    globalThis.fetch = original as unknown as typeof fetch;
    installDemoBackend();
    const request = new Request('https://example.com/upload', { method: 'POST', body: 'payload' });
    // Browsers move a Request input's body into any Request built from it, which would leave the original unusable for the real fetch. happy-dom does not, so the test asserts that no Request is built at all.
    const RealRequest = globalThis.Request;
    const built = vi.fn();
    globalThis.Request = new Proxy(RealRequest, {
      construct: (target, args) => {
        built();
        return Reflect.construct(target, args) as object;
      },
    });
    try {
      await globalThis.fetch(request);
    } finally {
      globalThis.Request = RealRequest;
    }
    expect(original).toHaveBeenCalledWith(request, undefined);
    expect(built).not.toHaveBeenCalled();
  });

  it('hands the engine the fetch captured before the patch, so Binance calls bypass the demo app', async () => {
    const original = vi.fn(() => Promise.resolve(new Response('ok')));
    globalThis.fetch = original as unknown as typeof fetch;
    installDemoBackend();
    const engineFetch = vi.mocked(startEngine).mock.calls.at(-1)?.[0] as typeof fetch;
    expect(engineFetch).not.toBe(globalThis.fetch);
    await engineFetch('https://data-api.binance.vision/api/v3/ping');
    expect(original).toHaveBeenCalledTimes(1);
  });
});

describe('download links', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  const link = (href: string): HTMLAnchorElement => {
    const a = document.createElement('a');
    a.href = href;
    document.body.append(a);
    return a;
  };

  it('saves a same-origin API link through the demo app instead of navigating', async () => {
    installDemoBackend();
    const create = vi.fn(() => 'blob:demo');
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
    const saved = new Promise<string>((resolve) => {
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        if (this.download) resolve(this.download);
      });
    });
    const a = link(`/api/accounts/${ACCOUNT_ID}/profiles/${TT_PROFILE_ID}/trade-archive/export`);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(await saved).toBe('trades-Trailing_Trade.ndjson');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('leaves links that are not same-origin API paths alone', () => {
    installDemoBackend();
    for (const href of ['https://example.com/api/x', '/accounts/a', '#/']) {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link(href).dispatchEvent(event);
      expect(event.defaultPrevented, href).toBe(false);
    }
  });

  it('shows the refusal instead of saving when the demo refuses the download', async () => {
    installDemoBackend();
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => 0);
    link('/api/backup').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() =>
      expect(spy).toHaveBeenCalledWith('This is not available in the read-only demo.'),
    );
  });

  it('tells the visitor when the file cannot be read instead of failing silently', async () => {
    installDemoBackend();
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => 0);
    vi.spyOn(Response.prototype, 'blob').mockRejectedValue(new Error('read failed'));
    const a = link(`/api/accounts/${ACCOUNT_ID}/profiles/${TT_PROFILE_ID}/trade-archive/export`);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith('This file could not be downloaded.'));
  });
});

describe('FakeWebSocket', () => {
  it('opens on a microtask and reports close', async () => {
    const socket = new FakeWebSocket('ws://x');
    const onopen = vi.fn();
    const onclose = vi.fn();
    socket.onopen = onopen;
    socket.onclose = onclose;
    expect(socket.readyState).toBe(FakeWebSocket.CONNECTING);
    await Promise.resolve();
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);
    expect(onopen).toHaveBeenCalledTimes(1);
    socket.close(4000);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(onclose.mock.calls[0]?.[0]).toMatchObject({ code: 4000 });
  });
});
