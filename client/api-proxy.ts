import type { ProxyOptions } from 'vite';

// The server sends a streamed body's length as this header too (Bun.serve drops Content-Length
// on streams); see STREAM_LENGTH_HEADER in server/src/media/remote-range.ts.
export const STREAM_LENGTH_HEADER = 'x-content-length';

interface ProxiedHeaders {
  headers: Record<string, string | string[] | undefined>;
}

// Gives a streamed Drive file its Content-Length back before the proxy copies the headers.
// Without it the LG TV's media pipeline gets a chunked response of unknown size, takes it for
// a live stream and drops every seek (the position snaps back).
export function restoreStreamLength(res: ProxiedHeaders): void {
  const length = res.headers[STREAM_LENGTH_HEADER];
  delete res.headers[STREAM_LENGTH_HEADER];
  if (typeof length !== 'string' || !/^\d+$/.test(length)) return;
  if (res.headers['content-length'] === undefined) res.headers['content-length'] = length;
  delete res.headers['transfer-encoding'];
}

// `/api` → the backend, for `vite` (dev) and `vite preview` (the TV browser build). Set on both
// explicitly: the TV browser loads the preview, and every video byte goes through this proxy.
export function apiProxy(target: string): Record<string, ProxyOptions> {
  return {
    '/api': {
      target,
      configure: (proxy) => {
        proxy.on('proxyRes', (res) => restoreStreamLength(res));
      },
    },
  };
}
