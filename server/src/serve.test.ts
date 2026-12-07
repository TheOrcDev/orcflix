import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { MediaActivity } from './media/activity.js';
import { serveNode, type NodeServer, type ServedResponse } from './serve.js';

const SIZE = 3_000_000;

/** A body that arrives in pieces, like a Drive download. */
function slowBody(size: number, onCancel?: () => void): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    async pull(c) {
      if (sent >= size) return c.close();
      const n = Math.min(65536, size - sent);
      sent += n;
      await Bun.sleep(0);
      c.enqueue(new Uint8Array(n).fill(sent % 251));
    },
    cancel() {
      onCancel?.();
    },
  });
}

let server: NodeServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

/** Raw response head, as a client on the wire sees it (fetch hides Transfer-Encoding). */
async function rawHead(url: URL): Promise<string> {
  const proc = Bun.spawn(['curl', '-s', '-D', '-', '-o', '/dev/null', url.href], {
    stdout: 'pipe',
  });
  return (await new Response(proc.stdout).text()).toLowerCase();
}

describe('serveNode', () => {
  it('keeps Content-Length on a streamed body (Bun.serve sends it chunked)', async () => {
    const app = new Hono().get('/file', () => {
      return new Response(slowBody(SIZE), { headers: { 'content-length': String(SIZE) } });
    });
    server = await serveNode({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
    const head = await rawHead(new URL('/file', server.url));
    expect(head).toContain(`content-length: ${SIZE}`);
    expect(head).not.toContain('transfer-encoding');
    const res = await fetch(new URL('/file', server.url));
    expect((await res.arrayBuffer()).byteLength).toBe(SIZE);
  });

  it('streams a body of unknown length chunked, and answers HEAD, 204 and 304 without a body', async () => {
    const app = new Hono()
      .get('/live', () => new Response(slowBody(200_000)))
      .get('/same', (c) => c.body(null, 304, { etag: '"x"' }))
      .post('/none', (c) => c.body(null, 204))
      .get('/head', () => new Response('hello', { headers: { 'content-length': '5' } }));
    server = await serveNode({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
    expect(await rawHead(new URL('/live', server.url))).toContain('transfer-encoding: chunked');
    expect((await fetch(new URL('/same', server.url))).status).toBe(304);
    expect((await fetch(new URL('/none', server.url), { method: 'POST' })).status).toBe(204);
    const head = await fetch(new URL('/head', server.url), { method: 'HEAD' });
    expect(head.headers.get('content-length')).toBe('5');
    expect(await head.text()).toBe('');
  });

  it('passes JSON bodies, the client address and refuses big bodies', async () => {
    const app = new Hono<{ Bindings: { requestIP(r: Request): { address: string } | null } }>().put(
      '/echo',
      async (c) =>
        c.json({ got: await c.req.json(), from: c.env.requestIP(c.req.raw)?.address ?? null }),
    );
    server = await serveNode({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, env) => app.fetch(req, env),
      maxBodyBytes: 1000,
    });
    const res = await fetch(new URL('/echo', server.url), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ positionSec: 12 }),
    });
    expect(await res.json()).toEqual({ got: { positionSec: 12 }, from: '127.0.0.1' });
    const big = await fetch(new URL('/echo', server.url), {
      method: 'PUT',
      body: 'x'.repeat(2000),
    });
    expect(big.status).toBe(413);
  });

  it('aborts the request signal and cancels the body when the client goes away', async () => {
    let aborted = false;
    let cancelled = false;
    const ended: ServedResponse[] = [];
    const app = new Hono().get('/file', (c) => {
      c.req.raw.signal.addEventListener('abort', () => (aborted = true));
      return new Response(
        slowBody(500_000_000, () => (cancelled = true)),
        { headers: { 'content-length': '500000000' } },
      );
    });
    server = await serveNode({
      port: 0,
      hostname: '127.0.0.1',
      fetch: app.fetch,
      onEnd: (info) => ended.push(info),
    });
    const ctrl = new AbortController();
    const res = await fetch(new URL('/file', server.url), { signal: ctrl.signal });
    const reader = res.body!.getReader();
    await reader.read();
    ctrl.abort();
    for (let i = 0; i < 100 && ended.length === 0; i++) await Bun.sleep(20);
    expect(aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(ended[0]).toMatchObject({ path: '/file', status: 200, aborted: true });
    expect(ended[0].bytes).toBeGreaterThan(0);
    expect(server.open).toBe(0);
  });

  it('counts media responses as activity while they are written', async () => {
    let now = 0;
    const activity = new MediaActivity(30_000, () => now);
    let release!: () => void;
    const gate = new Promise<void>((ok) => (release = ok));
    const app = new Hono().get('/api/items/:id/stream', () => {
      let sent = false;
      return new Response(
        new ReadableStream({
          async pull(c) {
            if (sent) return c.close();
            await gate;
            sent = true;
            c.enqueue(new Uint8Array(10));
          },
        }),
      );
    });
    const ends = new WeakMap<Request, () => void>();
    server = await serveNode({
      port: 0,
      hostname: '127.0.0.1',
      fetch: app.fetch,
      onStart: (req) => ends.set(req, activity.begin()),
      onEnd: (_info, req) => ends.get(req)?.(),
    });
    expect(activity.active).toBe(false);
    const pending = fetch(new URL('/api/items/x/stream', server.url)).then((r) => r.arrayBuffer());
    for (let i = 0; i < 50 && !activity.active; i++) await Bun.sleep(10);
    now = 60_000;
    expect(activity.active).toBe(true); // still open, however long ago it started
    release();
    await pending;
    for (let i = 0; i < 50 && server.open > 0; i++) await Bun.sleep(10);
    expect(activity.active).toBe(true); // just ended: quiet for 30 s
    now = 95_000;
    expect(activity.active).toBe(false);
  });
});
