/** Inclusive byte range, as in HTTP Range / Content-Range. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a `Range` header against a file of `size` bytes (RFC 9110, single range only).
 * - `null`: no usable range (header missing, malformed, not bytes, or several ranges):
 *   serve the whole file with 200, as the RFC allows.
 * - `'unsatisfiable'`: well-formed but outside the file: answer 416.
 * - a range clamped to the file: answer 206.
 */
export function parseRange(
  header: string | undefined | null,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (a === '') {
    // Suffix: the last N bytes.
    const n = Number(b);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  const end = b === '' ? size - 1 : Number(b);
  if (b !== '' && end < start) return null; // invalid syntax: ignore
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
};

/** Content-Type for a media file name (by extension). */
export function contentTypeFor(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return VIDEO_TYPES[ext] ?? 'application/octet-stream';
}

/** Strong ETag from the source's content version. */
export function etagFor(version: string): string {
  return `"${version.replace(/[^\w.-]/g, '_')}"`;
}

/**
 * Serve a Blob (a Bun.file for local media) with HTTP range support.
 * The body is a (sliced) Blob, so Bun sends it from disk without buffering it.
 * HEAD is handled by Hono (GET handler, body dropped), so the headers match.
 */
export function rangeResponse(
  req: Request,
  blob: Blob,
  opts: { contentType: string; etag: string; lastModified?: Date },
): Response {
  const prep = prepareRange(req, blob.size, opts);
  if (prep instanceof Response) return prep;
  const { headers, range } = prep;
  if (!range) {
    headers.set('content-length', String(blob.size));
    return new Response(blob, { status: 200, headers });
  }
  headers.set('content-range', `bytes ${range.start}-${range.end}/${blob.size}`);
  headers.set('content-length', String(range.end - range.start + 1));
  return new Response(blob.slice(range.start, range.end + 1), { status: 206, headers });
}

export interface RangeOptions {
  contentType: string;
  etag: string;
  lastModified?: Date;
}

/**
 * The shared part of a ranged response for a file of `size` bytes: common headers,
 * If-None-Match (304), If-Range, and Range parsing (416). Returns the finished Response
 * for 304/416, otherwise the headers so far and the range to send (null = whole file).
 */
export function prepareRange(
  req: Request,
  size: number,
  opts: RangeOptions,
): Response | { headers: Headers; range: ByteRange | null } {
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'content-type': opts.contentType,
    etag: opts.etag,
    'cache-control': 'private, max-age=0, must-revalidate',
  });
  if (opts.lastModified) headers.set('last-modified', opts.lastModified.toUTCString());

  const ifNoneMatch = req.headers.get('if-none-match');
  if (ifNoneMatch && ifNoneMatch.split(',').some((t) => t.trim() === opts.etag)) {
    return new Response(null, { status: 304, headers });
  }

  // If-Range: only honor Range when the client's copy is still current.
  const ifRange = req.headers.get('if-range');
  const rangeHeader = ifRange && ifRange.trim() !== opts.etag ? null : req.headers.get('range');
  const range = parseRange(rangeHeader, size);

  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${size}`);
    headers.delete('content-type');
    return new Response(null, { status: 416, headers });
  }
  return { headers, range };
}
