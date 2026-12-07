import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preview, type PreviewServer } from 'vite';
import { apiProxy, restoreStreamLength } from './api-proxy';

describe('restoreStreamLength', () => {
  it('turns X-Content-Length into Content-Length and drops chunked', () => {
    const res = {
      headers: {
        'x-content-length': '1024',
        'transfer-encoding': 'chunked',
        'content-range': 'bytes 1428295818-1428296841/2040422598',
      } as Record<string, string | undefined>,
    };
    restoreStreamLength(res);
    expect(res.headers).toEqual({
      'content-length': '1024',
      'content-range': 'bytes 1428295818-1428296841/2040422598',
    });
  });

  it('leaves responses without it alone and ignores a bad value', () => {
    const plain = { headers: { 'transfer-encoding': 'chunked' } };
    restoreStreamLength(plain);
    expect(plain.headers).toEqual({ 'transfer-encoding': 'chunked' });
    const bad = { headers: { 'x-content-length': 'nope', 'transfer-encoding': 'chunked' } };
    restoreStreamLength(bad);
    expect(bad.headers).toEqual({ 'transfer-encoding': 'chunked' });
  });
});

// The TV loads `vite preview`, so check the real preview proxy end to end.
describe('vite preview /api proxy', () => {
  const SIZE = 2_000_000;
  let backend: Server;
  let server: PreviewServer;
  let dist: string;
  let base: string;

  beforeAll(async () => {
    // Like Bun.serve with a streamed body: chunked, the length only in X-Content-Length.
    backend = createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
      const start = m ? Number(m[1]) : 0;
      const end = m?.[2] ? Number(m[2]) : SIZE - 1;
      const length = end - start + 1;
      res.writeHead(m ? 206 : 200, {
        'accept-ranges': 'bytes',
        'content-type': 'video/mp4',
        'x-content-length': String(length),
        ...(m && { 'content-range': `bytes ${start}-${end}/${SIZE}` }),
      });
      let left = length;
      const send = () => {
        const n = Math.min(left, 64 * 1024);
        left -= n;
        if (left > 0) res.write(Buffer.alloc(n), () => setImmediate(send));
        else res.end(Buffer.alloc(n));
      };
      send();
    });
    await new Promise<void>((ok) => backend.listen(0, '127.0.0.1', ok));
    const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    dist = await mkdtemp(path.join(tmpdir(), 'orcflix-preview-'));
    await writeFile(path.join(dist, 'index.html'), '<!doctype html>');
    server = await preview({
      configFile: false,
      logLevel: 'silent',
      build: { outDir: dist },
      preview: { host: '127.0.0.1', port: 0, proxy: apiProxy(target) },
    });
    const address = server.httpServer.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await server?.close();
    await new Promise((ok) => backend?.close(ok));
    await rm(dist, { recursive: true, force: true });
  });

  const fetchRaw = (range?: string) =>
    new Promise<{ res: IncomingMessage; bytes: number }>((ok, fail) => {
      get(`${base}/api/items/x/stream`, { headers: range ? { range } : {} }, (res) => {
        let bytes = 0;
        res.on('data', (chunk: Buffer) => (bytes += chunk.length));
        res.on('end', () => ok({ res, bytes }));
      }).on('error', fail);
    });

  it.each([
    ['no Range', undefined, 200, SIZE, undefined],
    ['open-ended', 'bytes=0-', 206, SIZE, `bytes 0-${SIZE - 1}/${SIZE}`],
    ['mid-file', 'bytes=1500000-1500999', 206, 1000, `bytes 1500000-1500999/${SIZE}`],
    [
      'open-ended far in',
      'bytes=1400000-',
      206,
      SIZE - 1400000,
      `bytes 1400000-${SIZE - 1}/${SIZE}`,
    ],
  ])('passes a stream with its Content-Length (%s)', async (_, range, status, length, cr) => {
    const { res, bytes } = await fetchRaw(range);
    expect(res.statusCode).toBe(status);
    expect(res.headers['content-length']).toBe(String(length));
    expect(res.headers['transfer-encoding']).toBeUndefined();
    expect(res.headers['x-content-length']).toBeUndefined();
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-range']).toBe(cr);
    expect(bytes).toBe(length);
  });
});
