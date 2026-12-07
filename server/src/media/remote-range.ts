import { prepareRange, type ByteRange, type RangeOptions } from './range.js';
import type { ReadAhead } from './read-ahead.js';
import type { Segment } from './stream-cache.js';

/**
 * Bytes of the file held locally (the stream cache): a request inside them is answered
 * without asking upstream. `onRequest` sees every GET's range first (to start prefetches).
 */
export interface LocalBytes {
  lookup(range: ByteRange): Promise<Segment | null>;
  onRequest?(range: ByteRange | null): void;
  /** High-bitrate files: read upstream on two connections (see ReadAhead). */
  readAhead?: ReadAhead;
}

/**
 * Opens the upstream bytes for a range (null = whole file). Resolves to the upstream
 * Response (200/206/416/...), or null if the file is unknown. Must honour `signal`.
 */
export type RangeOpener = (
  range: ByteRange | null,
  signal: AbortSignal,
) => Promise<Response | null>;

/**
 * Wrap an upstream body so that cancelling ours (client went away) aborts the upstream
 * download, and an upstream error tears down both. Chunks are pulled one at a time, so
 * nothing is read from upstream faster than the client takes it.
 */
export function linkedBody(
  src: ReadableStream<Uint8Array>,
  abort: () => void,
): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          abort();
          controller.error(err);
        }
      },
      cancel(reason) {
        abort();
        reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * One upstream request for `range`, sent at once and read as the client takes it. A wrong
 * answer (not a 206 starting at range.start) errors the stream; cancelling aborts `ctrl`.
 */
function upstreamBody(
  open: RangeOpener,
  range: ByteRange,
  ctrl: AbortController,
): ReadableStream<Uint8Array> {
  const upstream = open(range, ctrl.signal);
  upstream.catch(() => {});
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (!reader) {
            const res = await upstream;
            const cr = res?.headers.get('content-range') ?? '';
            if (!res?.body || res.status !== 206 || !cr.startsWith(`bytes ${range.start}-`)) {
              await res?.body?.cancel().catch(() => {});
              throw new Error(`upstream answered ${res?.status ?? 'nothing'} for the rest`);
            }
            reader = res.body.getReader();
          }
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          ctrl.abort();
          controller.error(err);
        }
      },
      cancel(reason) {
        ctrl.abort();
        reader?.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Locally held bytes, then `rest` (already requested upstream, so its first byte, ~0.6 s
 * from Drive, arrives while the local bytes are being sent). Cancelling cancels `rest`.
 */
function stitchedBody(
  first: Blob,
  rest: ReadableStream<Uint8Array>,
  ctrl: AbortController,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> = first.stream().getReader();
  let onRest = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (!done) return controller.enqueue(value);
            if (onRest) return controller.close();
            reader = rest.getReader();
            onRest = true;
          }
        } catch (err) {
          ctrl.abort();
          controller.error(err);
        }
      },
      cancel(reason) {
        ctrl.abort();
        reader.cancel(reason).catch(() => {});
        if (!onRest) rest.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Bun.serve drops Content-Length from a streamed body and sends it chunked. The LG TV's media
 * pipeline fetches the file itself and treats a response without a length as a live stream it
 * cannot seek (a seek snaps back), so the length also goes out as X-Content-Length, which the
 * Vite proxy in front of the TV build (client/api-proxy.ts) turns back into
 * Content-Length.
 */
export const STREAM_LENGTH_HEADER = 'x-content-length';

function streamedResponse(
  body: ReadableStream<Uint8Array> | null,
  status: number,
  headers: Headers,
): Response {
  const length = headers.get('content-length');
  if (length !== null) headers.set(STREAM_LENGTH_HEADER, length);
  return new Response(body, { status, headers });
}

/** A controller aborted when the client goes away. */
function linkedAbort(signal: AbortSignal): AbortController {
  const ctrl = new AbortController();
  if (signal.aborted) ctrl.abort();
  else signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  return ctrl;
}

/**
 * Serve a remote file of `size` bytes with HTTP range semantics by proxying to `open`:
 * 304/416/HEAD are answered locally; GET passes the range upstream and streams the
 * answer back (status, Content-Range, Content-Length passed through), never buffering it.
 * The upstream request is aborted when the client disconnects.
 */
export async function proxyRangeResponse(
  req: Request,
  size: number,
  opts: RangeOptions,
  open: RangeOpener,
  local?: LocalBytes,
): Promise<Response> {
  const prep = prepareRange(req, size, opts);
  if (prep instanceof Response) return prep;
  const { headers, range } = prep;

  if (req.method === 'HEAD') {
    if (range) {
      headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
      headers.set('content-length', String(range.end - range.start + 1));
    } else {
      headers.set('content-length', String(size));
    }
    return new Response(null, { status: range ? 206 : 200, headers });
  }

  local?.onRequest?.(range);
  const want = range ?? { start: 0, end: size - 1 };
  const seg = local && size > 0 ? await local.lookup(want) : null;
  if (seg && seg.start <= want.start && seg.end >= want.start) {
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('content-length', String(want.end - want.start + 1));
    const status = range ? 206 : 200;
    const first = seg.data.slice(
      want.start - seg.start,
      Math.min(want.end, seg.end) - seg.start + 1,
    );
    if (want.end <= seg.end) return new Response(first, { status, headers });
    const rest = { start: seg.end + 1, end: want.end };
    const ctrl = linkedAbort(req.signal);
    const ra = local?.readAhead;
    const restBody =
      ra?.applies(rest) === true
        ? ra.body(open, rest, ra.openFirst(open, rest, ctrl), ctrl)
        : upstreamBody(open, rest, ctrl);
    return streamedResponse(stitchedBody(first, restBody, ctrl), status, headers);
  }

  const ctrl = linkedAbort(req.signal);
  const abort = () => ctrl.abort();
  const ra = size > 0 && local?.readAhead?.applies(want) ? local.readAhead : null;

  let upstream: Response | null;
  try {
    upstream = ra ? await ra.openFirst(open, want, ctrl) : await open(range, ctrl.signal);
  } catch (err) {
    if (ctrl.signal.aborted) return new Response(null, { status: 499 });
    throw err;
  }
  const json = (status: number, error: string) =>
    Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
  if (!upstream) return json(404, 'file not found');

  if (upstream.status === 416) {
    await upstream.body?.cancel().catch(() => {});
    headers.set('content-range', `bytes */${size}`);
    headers.delete('content-type');
    return new Response(null, { status: 416, headers });
  }
  if (upstream.status !== 200 && upstream.status !== 206) {
    await upstream.body?.cancel().catch(() => {});
    return json(upstream.status === 404 ? 404 : 502, `upstream answered ${upstream.status}`);
  }

  if (ra && upstream.status === 206) {
    // Read on two connections: the first chunk's answer, then the rest in chunks.
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('content-length', String(want.end - want.start + 1));
    const body = ra.body(open, want, Promise.resolve(upstream), ctrl);
    return streamedResponse(body, range ? 206 : 200, headers);
  }

  const length = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');
  if (upstream.status === 206) {
    headers.set(
      'content-range',
      contentRange ?? `bytes ${range?.start ?? 0}-${range?.end ?? size - 1}/${size}`,
    );
  }
  if (length !== null) headers.set('content-length', length);
  else if (upstream.status === 206 && range) {
    headers.set('content-length', String(range.end - range.start + 1));
  } else if (upstream.status === 200) headers.set('content-length', String(size));
  const body = upstream.body ? linkedBody(upstream.body, abort) : null;
  return streamedResponse(body, upstream.status, headers);
}
