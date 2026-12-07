import { randomBytes, timingSafeEqual } from 'node:crypto';
import { contentTypeFor, etagFor } from '../media/range.js';
import { proxyRangeResponse } from '../media/remote-range.js';
import type { ByteRange } from '../media/range.js';
import { redactedError } from './redact.js';
import type { FileStat } from '../media/source.js';

/** What the proxy needs from a remote source. */
export interface ProxyTarget {
  stat(ref: string): Promise<FileStat | null>;
  nameOf(ref: string): string | undefined;
  openRange(ref: string, range: ByteRange | null, signal: AbortSignal): Promise<Response | null>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * A tiny HTTP server for ffmpeg/ffprobe, listening on 127.0.0.1 only (random port) and
 * answering only under a random per-process secret path:
 *   http://127.0.0.1:<port>/<secret>/<fileId>/<name>
 * It proxies ranged GETs to the remote source, so ffprobe and poster grabs read just the
 * bytes they seek to (no full downloads), and live transcodes can seek too. The Drive
 * credentials never leave this process; ffmpeg only ever sees this URL.
 */
export class LoopbackProxy {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly secret = randomBytes(24).toString('base64url');

  constructor(private readonly target: ProxyTarget) {}

  /** The URL ffmpeg should open for `ref` (starts the listener on first use). */
  urlFor(ref: string): string {
    const server = this.start();
    const name = this.target.nameOf(ref) ?? 'media';
    return `http://127.0.0.1:${server.port}/${this.secret}/${encodeURIComponent(ref)}/${encodeURIComponent(name)}`;
  }

  private start(): ReturnType<typeof Bun.serve> {
    if (!this.server) {
      this.server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        // A paused transcode stops reading for a while; never cut ffmpeg's connection.
        idleTimeout: 0,
        fetch: (req, server) => this.handle(req, server.requestIP(req)?.address),
      });
    }
    return this.server;
  }

  private async handle(req: Request, remote: string | undefined): Promise<Response> {
    const notFound = () => new Response('not found', { status: 404 });
    if (remote !== undefined && !LOOPBACK.has(remote)) return notFound();
    const [, secret = '', rawRef = ''] = new URL(req.url).pathname.split('/');
    const a = Buffer.from(secret);
    const b = Buffer.from(this.secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return notFound();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('method not allowed', { status: 405 });
    }
    const ref = decodeURIComponent(rawRef);
    const st = await this.target.stat(ref);
    if (!st) return notFound();
    try {
      return await proxyRangeResponse(
        req,
        st.sizeBytes,
        { contentType: contentTypeFor(this.target.nameOf(ref) ?? ''), etag: etagFor(st.version) },
        (range, signal) => this.target.openRange(ref, range, signal),
      );
    } catch (err) {
      console.warn(`ffmpeg proxy: upstream read failed: ${redactedError(err).message}`);
      return new Response('upstream error', { status: 502 });
    }
  }

  /** Stop listening (tests, shutdown). */
  close(): void {
    this.server?.stop(true);
    this.server = null;
  }
}
