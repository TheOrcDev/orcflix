// Where the client finds the OrcFlix backend.
//
// - Browser (dev): '/', same origin; Vite proxies /api to the server.
// - TV app (`bun run webos:build`, Vite mode 'webos'): the page is a file:// URL inside the
//   installed app, so every API, stream and poster URL must be absolute: VITE_API_BASE is
//   required (your server on the LAN, e.g. http://192.0.2.10:3001; webos/.env API_BASE).
//   A TV build served by `vite preview` (the TV's browser) uses VITE_API_BASE=/.

/** The Vite mode of the TV build (`vite build --mode webos`). */
export const WEBOS_MODE = 'webos';

export type BuildEnv = Record<string, string | boolean | undefined>;

/**
 * The API base for this build: '/' (same origin) or an absolute http(s) origin without a
 * trailing slash. Throws on a VITE_API_BASE that is neither, so a typo fails the build's
 * first page load loudly instead of requesting file:///api/... on the TV.
 */
export function resolveApiBase(env: BuildEnv = import.meta.env): string {
  const raw = typeof env.VITE_API_BASE === 'string' ? env.VITE_API_BASE.trim() : '';
  if (!raw) {
    if (env.MODE !== WEBOS_MODE) return '/';
    throw new Error(
      "VITE_API_BASE is required for the TV build: your server's URL (http://<server-ip>:3001), or '/'",
    );
  }
  if (raw === '/') return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VITE_API_BASE must be '/' or an http(s) URL, got '${raw}'`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`VITE_API_BASE must be '/' or an http(s) URL, got '${raw}'`);
  }
  // Keep a path prefix (a reverse proxy at /orcflix), drop query, hash and trailing slashes.
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * A server-relative URL ('/api/items/x/poster') made absolute against `base`. Same-origin
 * builds and URLs that are already absolute (http:, data:, blob:) come back unchanged.
 */
export function apiUrl(base: string, url: string): string {
  if (base === '/' || !url.startsWith('/') || url.startsWith('//')) return url;
  return `${base}${url}`;
}

export const apiBase = resolveApiBase();
