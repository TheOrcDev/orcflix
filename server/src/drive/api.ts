import { Limiter } from '../media/ffmpeg.js';
import type { ByteRange } from '../media/range.js';
import { redact } from './redact.js';

export const DRIVE_API_URL = 'https://www.googleapis.com/drive/v3';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';

/** The subset of a Drive `File` resource OrcFlix asks for. */
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** Bytes, as a decimal string (absent for Google Docs and folders). */
  size?: string;
  createdTime?: string;
  md5Checksum?: string;
  version?: string;
  trashed?: boolean;
  videoMediaMetadata?: { durationMillis?: string };
  /** Short-lived link to Drive's own small rendition of the file (images, videos). */
  thumbnailLink?: string;
}

/** A Drive API answer other than 2xx (after retries). The message is redacted. */
export class DriveHttpError extends Error {
  override name = 'DriveHttpError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(redact(message));
  }
}

/** Anything that hands out access tokens (AccessTokens, or a stub in tests). */
export interface TokenSource {
  get(): Promise<string>;
  invalidate(value: string): void;
}

export interface DriveApiOptions {
  tokens: TokenSource;
  /** Drive v3 base URL (tests point this at the fake). */
  baseUrl?: string;
  /** Max concurrent metadata calls (listings, lookups). Media reads are not limited here. */
  concurrency?: number;
  /** Retries on 429/5xx/rate-limit 403/network errors (default 5). */
  retries?: number;
  /** First backoff step in ms (default 500; doubles each retry, plus jitter, max 30 s). */
  baseDelayMs?: number;
  fetchFn?: typeof fetch;
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RATE_LIMIT_REASON = /rateLimitExceeded|userRateLimitExceeded|backendError/;

function abortError(): Error {
  return new DOMException('The operation was aborted.', 'AbortError');
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Drive error JSON -> 'message (reason)' for logs. */
function describeError(status: number, text: string): string {
  try {
    const e = (JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } })
      .error;
    if (e?.message) {
      const reason = e.errors?.[0]?.reason;
      return `Drive API ${status}: ${e.message}${reason ? ` (${reason})` : ''}`;
    }
  } catch {
    // not JSON
  }
  return `Drive API ${status}`;
}

/**
 * Minimal Google Drive v3 client. Read-only by construction: it only ever sends GET
 * requests (files.list, files.get, files.get?alt=media); nothing here can change Drive.
 * Retries 429/5xx with exponential backoff (honouring Retry-After), refreshes the access
 * token once on a 401, and limits concurrent metadata calls.
 */
export class DriveApi {
  private readonly base: string;
  private readonly limiter: Limiter;
  private readonly retries: number;
  private readonly baseDelayMs: number;
  private readonly fetchFn: typeof fetch;
  /** Metadata calls made (tests/diagnostics). */
  calls = 0;

  constructor(private readonly opts: DriveApiOptions) {
    this.base = (opts.baseUrl ?? DRIVE_API_URL).replace(/\/+$/, '');
    this.limiter = new Limiter(Math.max(1, opts.concurrency ?? 4));
    this.retries = opts.retries ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  /** One page-walked files.list: every match of `q`, only the given file fields. */
  async listAll(q: string, fileFields: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.json<{ files?: DriveFile[]; nextPageToken?: string }>('/files', {
        q,
        fields: `nextPageToken,files(${fileFields})`,
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        ...(pageToken ? { pageToken } : {}),
      });
      out.push(...(page.files ?? []));
      pageToken = page.nextPageToken || undefined;
    } while (pageToken);
    return out;
  }

  /** files.get metadata, or null when Drive says 404. */
  async getFile(id: string, fields: string): Promise<DriveFile | null> {
    try {
      return await this.json<DriveFile>(`/files/${encodeURIComponent(id)}`, {
        fields,
        supportsAllDrives: 'true',
      });
    } catch (err) {
      if (err instanceof DriveHttpError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * files.get?alt=media with an optional Range: Drive's own Response (200/206/416/404...),
   * body unread, so the caller streams it. `signal` aborts the upstream download.
   */
  openMedia(id: string, range: ByteRange | null, signal?: AbortSignal): Promise<Response> {
    const url = `${this.base}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`;
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    if (range) headers.range = `bytes=${range.start}-${range.end}`;
    return this.send(url, headers, signal);
  }

  /**
   * A file's thumbnailLink, fetched with the same auth: a small image Drive renders itself,
   * much cheaper than downloading a full photo. Only Google's thumbnail hosts (and this
   * API's own origin, for the fake Drive in tests) are ever called.
   */
  openThumbnail(link: string, signal?: AbortSignal): Promise<Response> {
    const url = new URL(link);
    const google = url.protocol === 'https:' && /(^|\.)googleusercontent\.com$/.test(url.hostname);
    if (!google && url.origin !== new URL(this.base).origin) {
      return Promise.reject(new Error('not a Drive thumbnail link'));
    }
    return this.send(url.href, {}, signal);
  }

  private async json<T>(pathname: string, params: Record<string, string>): Promise<T> {
    return this.limiter.run(async () => {
      this.calls++;
      const url = `${this.base}${pathname}?${new URLSearchParams(params)}`;
      const res = await this.send(url, { accept: 'application/json' });
      const text = await res.text();
      if (!res.ok) throw new DriveHttpError(res.status, describeError(res.status, text));
      return JSON.parse(text) as T;
    });
  }

  /** GET with auth, one token refresh on 401, and retries with backoff. */
  private async send(
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    let refreshed = false;
    let attempt = 0;
    for (;;) {
      const token = await this.opts.tokens.get();
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'GET',
          headers: { ...headers, authorization: `Bearer ${token}` },
          signal,
        });
      } catch (err) {
        if (signal?.aborted || attempt >= this.retries) {
          if (signal?.aborted) throw err;
          // No `cause`: the original error is unredacted and would be logged with it.
          // eslint-disable-next-line preserve-caught-error
          throw new Error(redact(`Drive request failed: ${(err as Error).message}`));
        }
        await sleep(this.delay(attempt++, null), signal);
        continue;
      }
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        this.opts.tokens.invalidate(token);
        await res.body?.cancel();
        continue;
      }
      let retry = RETRY_STATUS.has(res.status);
      if (res.status === 403) {
        // Drive reports some rate limits as 403; anything else (no access, quota) is final.
        const text = await res.text();
        retry = RATE_LIMIT_REASON.test(text);
        if (!retry || attempt >= this.retries) {
          return new Response(text, { status: 403, headers: res.headers });
        }
      }
      if (!retry || attempt >= this.retries) return res;
      await res.body?.cancel().catch(() => {});
      await sleep(this.delay(attempt++, res.headers.get('retry-after')), signal);
    }
  }

  private delay(attempt: number, retryAfter: string | null): number {
    const sec = retryAfter === null ? NaN : Number(retryAfter);
    if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 30_000);
    const step = this.baseDelayMs * 2 ** attempt;
    return Math.min(step + Math.random() * this.baseDelayMs, 30_000);
  }
}
