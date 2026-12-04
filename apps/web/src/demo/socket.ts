import { WsEvent, type WsPayloadFor, type WsTopic } from '@app/contracts';

const HEARTBEAT_MS = 5_000;

/**
 * Exhaustive over the contract's topics so a new topic fails typecheck until the demo either emits it or says why it does not.
 */
export const TOPIC_COVERAGE: Record<WsTopic, 'emitted' | { notSimulated: string }> = {
  'symbol-state': 'emitted',
  orders: 'emitted',
  logs: 'emitted',
  'profile-state': 'emitted',
  heartbeat: 'emitted',
  'resync-required': {
    notSimulated: 'There is no event stream to fall behind, so a client never needs to resync.',
  },
  'backtest-progress': 'emitted',
  'backtest-complete': 'emitted',
};

/** Open sockets by the profile their URL names, so the engine can push to the profile it just recomputed. */
const open = new Map<string, Set<FakeWebSocket>>();
const seqs = new Map<string, number>();

/**
 * Sends one typed frame to every open socket of a profile. Parsed with the contract first, so a payload the real client would reject fails here instead of being silently dropped.
 *
 * @param profileId - The profile whose sockets receive the frame.
 * @param topic - The frame's topic.
 * @param payload - The payload the contract defines for that topic.
 */
export function pushFrame<T extends WsTopic>(
  profileId: string,
  topic: T,
  payload: WsPayloadFor<T>,
): void {
  const sockets = open.get(profileId);
  if (!sockets || sockets.size === 0) return;
  const seq = (seqs.get(profileId) ?? 0) + 1;
  seqs.set(profileId, seq);
  const frame = WsEvent.parse({ seq, ts: new Date().toISOString(), topic, payload });
  const data = JSON.stringify(frame);
  for (const socket of sockets) socket.onmessage?.(new MessageEvent('message', { data }));
}

/**
 * Starts the periodic liveness frame, which the client's connection badge reads as "the server is alive".
 */
export function startHeartbeat(): void {
  setInterval(() => {
    for (const profileId of open.keys()) pushFrame(profileId, 'heartbeat', {});
  }, HEARTBEAT_MS);
}

// `/accounts/:accountId/profiles/:profileId/ws`
const profileOf = (url: string | URL | undefined): string | null =>
  /\/profiles\/([^/]+)\/ws/.exec(String(url ?? ''))?.[1] ?? null;

/**
 * Stand-in for the profile event socket: it opens like a real one and receives the frames the engine pushes.
 */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly profileId: string | null;

  /**
   * Opens on a microtask so the caller can assign handlers first, as with a real socket.
   *
   * @param url - The socket URL; its profile segment decides which frames this socket receives.
   */
  constructor(url?: string | URL) {
    this.profileId = profileOf(url);
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      if (this.profileId) {
        const sockets = open.get(this.profileId) ?? new Set<FakeWebSocket>();
        sockets.add(this);
        open.set(this.profileId, sockets);
      }
      this.onopen?.(new Event('open'));
    });
  }

  /**
   * Mirrors the real close so the client's teardown and reconnect paths run unchanged.
   *
   * @param code - Close code reported to `onclose`.
   */
  close(code = 1000): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    if (this.profileId) open.get(this.profileId)?.delete(this);
    this.onclose?.(new CloseEvent('close', { code }));
  }
}
