import type { MiddlewareHandler } from 'hono';
import type { Env } from './config.js';

/**
 * Origins allowed to call the API from another origin (CORS_ORIGINS overrides the list):
 * - 'null' and 'file://': the packaged LG webOS app, a file:// page inside the TV.
 * - The Vite dev server on this machine. Add the server's LAN address (to open the dev server
 *   from another device) with CORS_ORIGINS.
 * Requests without an Origin (same-origin pages, curl, <video>/<img> without crossorigin)
 * do not need CORS and are unaffected.
 */
export const DEFAULT_CORS_ORIGINS = [
  'null',
  'file://',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

/** CORS_ORIGINS: comma-separated origins, e.g. `null,file://,http://192.0.2.10:5173`. */
export function corsOrigins(env: Env): string[] {
  const raw = env.CORS_ORIGINS?.trim();
  if (!raw) return DEFAULT_CORS_ORIGINS;
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
    .map((origin) => (origin === 'file:' ? 'file://' : origin));
}

const ALLOW_METHODS = 'GET, HEAD, PUT, POST, OPTIONS';
// Media headers the player may read (ranges, the transcode start, 503 back-off).
const EXPOSE_HEADERS =
  'Content-Range, Accept-Ranges, Content-Length, ETag, X-Transcode-Start, X-Transcode-Video, Retry-After';

/**
 * CORS for every /api route (JSON, stream, transcode, posters, subtitles). The allowed origin
 * is echoed back, never `*`, and no credentials are allowed (the API has no cookies).
 *
 * Hand-rolled instead of hono/cors on purpose: that middleware touches `c.res` before the
 * handler and appends `Vary` after it, which makes Hono rebuild the Response from its body,
 * and a rebuilt `Bun.file().slice()` body sends the whole file (breaking 206 ranges and
 * sendfile). Here headers are only set in place on the handler's own Response.
 */
export function apiCors(origins: string[]): MiddlewareHandler {
  const allowed = new Set(origins);
  return async (c, next) => {
    const origin = c.req.header('origin');
    const ok = origin !== undefined && allowed.has(origin);

    // Preflight (PUT progress with a JSON body, or any non-simple request).
    if (c.req.method === 'OPTIONS' && c.req.header('access-control-request-method')) {
      const headers = new Headers({ vary: 'Origin, Access-Control-Request-Headers' });
      if (ok) {
        headers.set('access-control-allow-origin', origin);
        headers.set('access-control-allow-methods', ALLOW_METHODS);
        const requested = c.req.header('access-control-request-headers');
        if (requested) headers.set('access-control-allow-headers', requested);
        headers.set('access-control-max-age', '600');
        // Chromium's Private Network Access asks before a page reaches a LAN address; the TV
        // app (file://) calling the server on the LAN is exactly that.
        if (c.req.header('access-control-request-private-network') === 'true') {
          headers.set('access-control-allow-private-network', 'true');
        }
      }
      return new Response(null, { status: 204, headers });
    }

    await next();
    const set = (headers: Headers) => {
      headers.append('vary', 'Origin');
      if (!ok) return;
      headers.set('access-control-allow-origin', origin);
      headers.set('access-control-expose-headers', EXPOSE_HEADERS);
    };
    try {
      set(c.res.headers);
    } catch {
      // Immutable headers (a Response passed through from fetch): copy it once.
      const copy = new Response(c.res.body, c.res);
      set(copy.headers);
      c.res = undefined;
      c.res = copy;
    }
  };
}
