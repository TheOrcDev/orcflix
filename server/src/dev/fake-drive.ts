import { createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { FOLDER_MIME } from '../drive/api.js';
import { DRIVE_SCOPE } from '../drive/auth.js';

/** A file or folder in the fake Drive. */
export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  createdTime: string;
  md5Checksum?: string;
  version: string;
  trashed: boolean;
  content?: Blob;
  durationMillis?: number;
  /** Drive's own small rendition (images): listed as thumbnailLink, served with auth. */
  thumbnail?: Blob;
}

export interface FakeRequest {
  method: string;
  path: string;
  q?: string;
  fields?: string;
  pageToken?: string;
  range?: string;
  alt?: string;
}

interface Fault {
  match: (path: string, alt: string | undefined) => boolean;
  status: number;
  retryAfter?: string;
  body?: unknown;
}

/**
 * A small fake of the Google Drive v3 API and Google's OAuth endpoints, for tests:
 * files.list (q subset, paging), files.get (metadata and alt=media with Range), about,
 * the token endpoint (authorization_code with PKCE, refresh_token) and an authorize
 * endpoint that "consents" at once. Counts bytes served per file, records requests,
 * and injects faults (429/5xx/401) on demand.
 */
export class FakeDrive {
  readonly clientId = 'fake-client.apps.googleusercontent.com';
  readonly clientSecret = 'fake-client-secret-not-real';
  refreshToken = '1//fake-refresh-token';
  readonly files = new Map<string, FakeFile>();
  readonly requests: FakeRequest[] = [];
  /** Thumbnail fetches ('<id>=s<size>'). */
  readonly thumbRequests: string[] = [];
  /** Bytes of file content actually handed out, per file id. */
  readonly bytesSent = new Map<string, number>();
  /** Media downloads in progress now / at most at once, per file id. */
  readonly activeMedia = new Map<string, number>();
  readonly maxActiveMedia = new Map<string, number>();
  readonly faults: Fault[] = [];
  /** Page size cap, to force paging with few files. */
  maxPageSize = 2;
  /** Delay per files.list call (to observe concurrency). */
  listDelayMs = 0;
  /** The next media download of this file is slow: this delay per 64 KiB. */
  slowNext: { id: string; partDelayMs: number } | null = null;
  /** The next media download of this file goes silent after this many bytes (not closed). */
  stallNext: { id: string; afterBytes: number } | null = null;
  /** Delay per 64 KiB handed out by a media download (a slow connection). */
  mediaPartDelayMs = 0;
  /** Delay per files.get metadata call (not alt=media). */
  metaDelayMs = 0;
  activeLists = 0;
  maxActiveLists = 0;
  tokenRefreshes = 0;
  tokenTtlSec = 3600;
  private validAccess = new Set<string>();
  private codes = new Map<string, { challenge: string; redirectUri: string }>();
  private nextId = 1;
  private server: ReturnType<typeof Bun.serve> | null = null;

  readonly rootId: string;

  constructor() {
    this.rootId = this.add({ name: 'My Drive', mimeType: FOLDER_MIME, parents: [] });
  }

  get url(): string {
    if (!this.server) throw new Error('fake drive not started');
    return `http://127.0.0.1:${this.server.port}`;
  }

  get endpoints() {
    return {
      apiUrl: `${this.url}/drive/v3`,
      tokenUrl: `${this.url}/token`,
      authUrl: `${this.url}/auth`,
    };
  }

  private add(f: Partial<FakeFile> & { name: string; mimeType: string; parents: string[] }) {
    // Ids look like Drive's: long, URL-safe.
    const id = f.id ?? `fake${String(this.nextId++).padStart(4, '0')}${'x'.repeat(24)}`;
    this.files.set(id, {
      createdTime: new Date(Date.UTC(2024, 0, this.nextId)).toISOString(),
      version: '1',
      trashed: false,
      ...f,
      id,
    });
    return id;
  }

  folder(name: string, parent = this.rootId, extra: Partial<FakeFile> = {}): string {
    return this.add({ name, mimeType: FOLDER_MIME, parents: [parent], ...extra });
  }

  async file(
    name: string,
    parent: string,
    content: Blob,
    extra: Partial<FakeFile> = {},
  ): Promise<string> {
    const hash = createHash('md5');
    for await (const chunk of content.stream()) hash.update(chunk);
    const md5 = hash.digest('hex');
    return this.add({
      name,
      mimeType: extra.mimeType ?? 'application/octet-stream',
      parents: [parent],
      content,
      md5Checksum: md5,
      ...extra,
    });
  }

  /** Make every issued access token invalid (Drive answers 401 until a refresh). */
  expireAccessTokens(): void {
    this.validAccess.clear();
  }

  /** Fail the next `times` requests matching `match` with `status`. */
  fail(
    times: number,
    status: number,
    match: Fault['match'] = () => true,
    extra: Partial<Fault> = {},
  ): void {
    for (let i = 0; i < times; i++) this.faults.push({ match, status, ...extra });
  }

  mediaRequests(id?: string): FakeRequest[] {
    return this.requests.filter(
      (r) => r.alt === 'media' && (!id || r.path.endsWith(`/files/${id}`)),
    );
  }

  start(): this {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch: this.app().fetch,
    });
    return this;
  }

  stop(): void {
    this.server?.stop(true);
    this.server = null;
  }

  private issueAccessToken(): string {
    const token = `ya29.fake-${randomBytes(6).toString('hex')}`;
    this.validAccess.add(token);
    return token;
  }

  private app() {
    const err = (status: number, message: string, reason = 'error') => ({
      error: { code: status, message, errors: [{ reason, message }] },
    });
    return (
      new Hono()
        .get('/auth', (c) => {
          const redirect = c.req.query('redirect_uri')!;
          const code = `fake-code-${randomBytes(4).toString('hex')}`;
          this.codes.set(code, {
            challenge: c.req.query('code_challenge') ?? '',
            redirectUri: redirect,
          });
          const to = new URL(redirect);
          to.searchParams.set('code', code);
          to.searchParams.set('state', c.req.query('state') ?? '');
          return c.redirect(to.toString(), 302);
        })
        .post('/token', async (c) => {
          this.requests.push({ method: 'POST', path: '/token' });
          const form = await c.req.parseBody();
          if (form.client_id !== this.clientId || form.client_secret !== this.clientSecret) {
            return c.json({ error: 'invalid_client' }, 401);
          }
          if (form.grant_type === 'refresh_token') {
            if (form.refresh_token !== this.refreshToken) {
              return c.json(
                { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
                400,
              );
            }
            this.tokenRefreshes++;
            return c.json({
              access_token: this.issueAccessToken(),
              expires_in: this.tokenTtlSec,
              scope: DRIVE_SCOPE,
              token_type: 'Bearer',
            });
          }
          if (form.grant_type === 'authorization_code') {
            const entry = this.codes.get(String(form.code));
            const challenge = createHash('sha256')
              .update(String(form.code_verifier))
              .digest('base64url');
            if (
              !entry ||
              entry.challenge !== challenge ||
              entry.redirectUri !== form.redirect_uri
            ) {
              return c.json({ error: 'invalid_grant' }, 400);
            }
            this.codes.delete(String(form.code));
            return c.json({
              access_token: this.issueAccessToken(),
              refresh_token: this.refreshToken,
              expires_in: this.tokenTtlSec,
              scope: DRIVE_SCOPE,
              token_type: 'Bearer',
            });
          }
          return c.json({ error: 'unsupported_grant_type' }, 400);
        })
        .use('/drive/v3/*', async (c, next) => {
          const alt = c.req.query('alt');
          this.requests.push({
            method: c.req.method,
            path: c.req.path,
            q: c.req.query('q'),
            fields: c.req.query('fields'),
            pageToken: c.req.query('pageToken'),
            range: c.req.header('range'),
            alt,
          });
          if (c.req.method !== 'GET') return c.json(err(405, 'read-only fake'), 405);
          const auth = c.req.header('authorization') ?? '';
          if (!this.validAccess.has(auth.replace(/^Bearer /, ''))) {
            return c.json(err(401, 'Invalid Credentials', 'authError'), 401);
          }
          const i = this.faults.findIndex((f) => f.match(c.req.path, alt));
          if (i >= 0) {
            const [f] = this.faults.splice(i, 1);
            const headers: Record<string, string> = f.retryAfter
              ? { 'retry-after': f.retryAfter }
              : {};
            return Response.json(f.body ?? err(f.status, 'injected fault', 'rateLimitExceeded'), {
              status: f.status,
              headers,
            });
          }
          await next();
        })
        .get('/drive/v3/about', (c) => c.json({ user: { emailAddress: 'viewer@example.com' } }))
        .get('/drive/v3/files', async (c) => {
          this.activeLists++;
          this.maxActiveLists = Math.max(this.maxActiveLists, this.activeLists);
          try {
            if (this.listDelayMs) await Bun.sleep(this.listDelayMs);
            const match = parseQuery(c.req.query('q') ?? '');
            if (!match) return c.json(err(400, 'Invalid Value', 'invalid'), 400);
            const all = [...this.files.values()].filter(match);
            const size = Math.min(Number(c.req.query('pageSize') ?? 100), this.maxPageSize);
            const start = Number(c.req.query('pageToken') ?? 0);
            const files = all.slice(start, start + size).map((f) => this.resource(f));
            const next = start + size < all.length ? String(start + size) : undefined;
            return c.json({ files, ...(next ? { nextPageToken: next } : {}) });
          } finally {
            this.activeLists--;
          }
        })
        // thumbnailLink target ('<id>=s<size>'); the real ones are on *.googleusercontent.com.
        .get('/drive/v3/thumb/:spec', (c) => {
          const id = c.req.param('spec').replace(/=s\d+$/, '');
          const f = this.files.get(id);
          this.thumbRequests.push(c.req.param('spec'));
          if (!f?.thumbnail) return c.json(err(404, 'no thumbnail', 'notFound'), 404);
          return new Response(f.thumbnail, { headers: { 'content-type': 'image/jpeg' } });
        })
        .get('/drive/v3/files/:id', async (c) => {
          const f = this.files.get(c.req.param('id'));
          if (!f) return c.json(err(404, 'File not found', 'notFound'), 404);
          if (c.req.query('alt') !== 'media') {
            if (this.metaDelayMs) await Bun.sleep(this.metaDelayMs);
            return c.json(this.resource(f));
          }
          if (!f.content) return c.json(err(403, 'not downloadable', 'fileNotDownloadable'), 403);
          return this.media(f, c.req.header('range'), c.req.raw.signal);
        })
    );
  }

  private resource(f: FakeFile) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      createdTime: f.createdTime,
      version: f.version,
      trashed: f.trashed,
      ...(f.content ? { size: String(f.content.size) } : {}),
      ...(f.md5Checksum ? { md5Checksum: f.md5Checksum } : {}),
      ...(f.durationMillis
        ? { videoMediaMetadata: { durationMillis: String(f.durationMillis) } }
        : {}),
      ...(f.thumbnail ? { thumbnailLink: `${this.url}/drive/v3/thumb/${f.id}=s220` } : {}),
    };
  }

  /** Serve content with Range, counting the bytes actually pulled by the client. */
  private media(f: FakeFile, range: string | undefined, signal?: AbortSignal): Response {
    const blob = f.content!;
    const size = blob.size;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      status = 206;
    }
    const reader = blob
      .slice(start, end + 1)
      .stream()
      .getReader();
    const active = (this.activeMedia.get(f.id) ?? 0) + 1;
    this.activeMedia.set(f.id, active);
    this.maxActiveMedia.set(f.id, Math.max(active, this.maxActiveMedia.get(f.id) ?? 0));
    const stall = this.stallNext?.id === f.id ? this.stallNext : null;
    if (stall) this.stallNext = null;
    const slow = this.slowNext?.id === f.id ? this.slowNext : null;
    if (slow) this.slowNext = null;
    let handed = 0;
    let unstall = () => {};
    let open = true;
    const finish = () => {
      if (!open) return;
      open = false;
      this.activeMedia.set(f.id, (this.activeMedia.get(f.id) ?? 1) - 1);
    };
    // A client that disconnects ends the download too (also while a pull is pending).
    signal?.addEventListener(
      'abort',
      () => {
        unstall();
        finish();
      },
      { once: true },
    );
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (this.mediaPartDelayMs) await Bun.sleep(this.mediaPartDelayMs);
          if (stall && handed >= stall.afterBytes) {
            await new Promise<void>((r) => (unstall = r)); // silent until cancelled
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            finish();
            return controller.close();
          }
          // Hand out at most 64 KiB at a time so the count tracks what the client takes.
          for (let o = 0; o < value.byteLength; o += 65536) {
            if (slow) await Bun.sleep(slow.partDelayMs);
            if (!open) return; // cancelled or disconnected while slow
            const part = value.subarray(o, o + 65536);
            this.bytesSent.set(f.id, (this.bytesSent.get(f.id) ?? 0) + part.byteLength);
            handed += part.byteLength;
            controller.enqueue(part);
          }
        },
        cancel: () => {
          unstall();
          finish();
          reader.cancel().catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    const headers: Record<string, string> = {
      'content-type': f.mimeType,
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
    };
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status, headers });
  }
}

const STR = `'((?:\\\\.|[^'\\\\])*)'`;
const CLAUSE = new RegExp(
  `^\\s*(?:${STR} in parents|trashed = (true|false)|mimeType = ${STR}|name = ${STR})\\s*(?:and\\b|$)`,
);
const unescape = (s: string) => s.replace(/\\(.)/g, '$1');

/** The q subset OrcFlix uses: `'<id>' in parents`, `trashed = x`, `mimeType = '..'`, `name = '..'`. */
function parseQuery(q: string): ((f: FakeFile) => boolean) | null {
  const tests: Array<(f: FakeFile) => boolean> = [];
  let rest = q;
  while (rest.trim()) {
    const m = CLAUSE.exec(rest);
    if (!m) return null;
    const [all, parent, trashed, mime, name] = m;
    if (parent !== undefined) tests.push((f) => f.parents.includes(unescape(parent)));
    else if (trashed !== undefined) tests.push((f) => f.trashed === (trashed === 'true'));
    else if (mime !== undefined) tests.push((f) => f.mimeType === unescape(mime));
    else if (name !== undefined) tests.push((f) => f.name === unescape(name));
    rest = rest.slice(all.length);
  }
  return (f) => tests.every((t) => t(f));
}
