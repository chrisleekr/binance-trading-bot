export const OPENAPI_DOC = {
  openapi: '3.1.0' as const,
  info: {
    title: 'binance-trading-bot API',
    version: '1.0.0',
    description:
      'HTTP + WebSocket API for the binance-trading-bot platform. The WebSocket route /api/profiles/{profileId}/ws is intentionally excluded from this spec; its envelope and per-topic payload schemas live in @app/contracts/src/ws-events.ts.',
  },
};
