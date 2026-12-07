import http from 'node:http';

/**
 * Serves a fetch handler (the Hono app) through Bun's node:http instead of Bun.serve.
 *
 * Why: Bun.serve drops a Content-Length set on any streamed body and sends it chunked, so a
 * Drive file reached the client with no length. The LG TV's media pipeline then takes it for a
 * live stream (an MP4 with its index at the end never starts, seeks snap back). node:http in Bun
 * sends the Content-Length the handler sets (tested: Bun 1.4), on the direct 3001 path the
 * packaged TV app uses, without the Vite proxy's fix-up.
 */

export interface ServedResponse {
  method: string;
  path: string;
  status: number;
  /** Body bytes written. */
  bytes: number;
  ms: number;
  /** The client went away before the body was done. */
  aborted: boolean;
  client: string | undefined;
}

export interface NodeServeOptions {
  port: number;
  hostname: string;
  fetch: (req: Request, env: NodeEnv) => Response | Promise<Response>;
  /** A response starts / ends (every request; media activity, throughput logs). */
  onStart?: (req: Request) => void;
  onEnd?: (info: ServedResponse, req: Request) => void;
  /** Request bodies above this are refused with 413 (the API takes small JSON only). */
  maxBodyBytes?: number;
}

/** What the handler sees as `c.env`: the same calls the routes use on Bun.serve's server. */
export interface NodeEnv {
  requestIP(req: Request): { address: string } | null;
  timeout(req: Request, seconds: number): void;
}

export interface NodeServer {
  url: URL;
  port: number;
  /** Responses still being written. */
  readonly open: number;
  close(): Promise<void>;
}

const MAX_BODY = 1 << 20;

export async function serveNode(opts: NodeServeOptions): Promise<NodeServer> {
  const maxBody = opts.maxBodyBytes ?? MAX_BODY;
  let open = 0;
  const addresses = new WeakMap<Request, string | undefined>();
  const env: NodeEnv = {
    requestIP: (req) => {
      const address = addresses.get(req);
      return address ? { address } : null;
    },
    // node:http has no idle timeout on a response in progress (a paused <video>).
    timeout: () => {},
  };

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  // A paused video keeps its response open for as long as it likes.
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const started = performance.now();
    const ctrl = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished) ctrl.abort();
    });
    const method = req.method ?? 'GET';
    const host = req.headers.host ?? `${opts.hostname}:${opts.port}`;
    const url = new URL(req.url ?? '/', `http://${host}`);
    const headers = new Headers();
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
    let body: Uint8Array<ArrayBuffer> | undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const read = await readBody(req, maxBody);
      if (read === 'too-large') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'request body too large' }));
        return;
      }
      body = read;
    }
    const request = new Request(url, {
      method,
      headers,
      ...(body && body.byteLength ? { body } : {}),
      signal: ctrl.signal,
    });
    addresses.set(request, req.socket.remoteAddress ?? undefined);

    open++;
    opts.onStart?.(request);
    let status = 500;
    let bytes = 0;
    try {
      let response: Response;
      try {
        response = await opts.fetch(request, env);
      } catch (err) {
        console.error(`${method} ${url.pathname} failed`, err);
        response = Response.json({ error: 'internal server error' }, { status: 500 });
      }
      status = response.status;
      const out: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (key !== 'set-cookie') out[key] = value;
      });
      const cookies = response.headers.getSetCookie?.() ?? [];
      res.writeHead(status, cookies.length ? { ...out, 'set-cookie': cookies } : out);
      const noBody = method === 'HEAD' || status === 204 || status === 304 || !response.body;
      if (noBody) {
        await response.body?.cancel().catch(() => {});
        res.end();
        finished = true;
        return;
      }
      bytes = await pump(response.body!, res, ctrl.signal);
      if (!ctrl.signal.aborted) {
        await new Promise<void>((ok) => res.end(ok));
        finished = true;
      }
    } catch {
      res.destroy();
    } finally {
      open--;
      opts.onEnd?.(
        {
          method,
          path: url.pathname,
          status,
          bytes,
          ms: performance.now() - started,
          aborted: !finished,
          client: req.socket.remoteAddress ?? undefined,
        },
        request,
      );
    }
  }

  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port, opts.hostname, () => {
      server.off('error', fail);
      ok();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  const shownHost = opts.hostname.includes(':') ? `[${opts.hostname}]` : opts.hostname;
  return {
    url: new URL(`http://${shownHost}:${port}/`),
    port,
    get open() {
      return open;
    },
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections?.();
      }),
  };
}

async function readBody(
  req: http.IncomingMessage,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | 'too-large'> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > max) return 'too-large';
    chunks.push(chunk);
  }
  const all = Buffer.concat(chunks);
  const out = new Uint8Array(new ArrayBuffer(all.byteLength));
  out.set(all);
  return out;
}

/** Writes `body` to `res` as the client takes it; stops (and cancels it) when the client goes. */
async function pump(
  body: ReadableStream<Uint8Array>,
  res: http.ServerResponse,
  signal: AbortSignal,
): Promise<number> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (!res.write(value)) {
        await new Promise<void>((ok) => {
          const go = () => {
            res.off('drain', go);
            res.off('close', go);
            ok();
          };
          res.on('drain', go);
          res.on('close', go);
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  return bytes;
}
