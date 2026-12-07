import { hc, type ClientRequestOptions } from 'hono/client';
import type { AppType } from '@orcflix/server';
import { apiBase } from '../platform/api-base';

/**
 * Typed OrcFlix API client (Hono RPC): routes, params, query and JSON bodies are inferred
 * from the server's `AppType`, e.g. `await (await client.api.categories.$get()).json()`.
 * `base` is the server origin; '/' means same-origin (Vite proxies /api in dev).
 * The default `client` uses the build's API base: '/' in the browser, the absolute backend
 * URL in the TV app (VITE_API_BASE, see platform/api-base.ts).
 */
export function createClient(base = '/', options?: ClientRequestOptions) {
  return hc<AppType>(base, options);
}

export const client = createClient(apiBase);
