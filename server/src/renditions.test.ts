import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { run } from './media/ffmpeg.js';

describe('run', () => {
  // A rendition's timeout is duration * 6000 ms, fractional for most probed durations, and
  // Bun.spawn threw "The "timeout" property must be of type integer" for every TV version.
  it('accepts a fractional timeout', async () => {
    expect(await run('ffmpeg', ['-hide_banner', '-version'], 128.1234567 * 6_000)).toContain(
      'ffmpeg',
    );
  });
});

let root: string;
let media: string;
let app: OrcflixApp;

const req = (url: string, init?: RequestInit) => app.app.request(url, init);

/** A GoPro-like clip: H.264 at a high bitrate (qp 0), moov at the end, AAC sound. */
async function clip(file: string, size: string, seconds: number, color = 'testsrc2') {
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', `${color}=size=${size}:rate=30`],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
    ...['-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0'],
    ...['-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
  ]);
}

async function items(): Promise<MediaItem[]> {
  return (await (await req('/api/categories/goprovideos/items')).json()) as MediaItem[];
}
const byTitle = async (title: string) => (await items()).find((i) => i.title === title)!;

async function boxes(buf: Uint8Array): Promise<string[]> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: string[] = [];
  for (let p = 0; p + 8 <= buf.byteLength && out.length < 4;) {
    const size = dv.getUint32(p);
    out.push(String.fromCharCode(...buf.subarray(p + 4, p + 8)));
    if (size < 8) break;
    p += size;
  }
  return out;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-renditions-'));
  media = path.join(root, 'media');
  const gopro = path.join(media, 'GoProVideos');
  await mkdir(gopro, { recursive: true });
  await clip(path.join(gopro, 'GX010001.MP4'), '2704x2028', 1);
  await clip(path.join(gopro, 'GX010002.MP4'), '640x360', 2);
  // Low bitrate: no TV version.
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'color=c=gray:size=160x90:rate=10', '-t', '2'],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
    path.join(gopro, 'Calm.mp4'),
  ]);
  const config = loadConfig({
    MEDIA_SOURCE: 'local',
    MEDIA_ROOT: media,
    DATA_DIR: path.join(root, 'data'),
  });
  // 4 Mbit/s and up get a TV version here (the real default is 20).
  app = buildApp(config, {
    overrides: {},
    renditions: { minBytesPerSec: 500_000, preset: 'veryfast', threads: 4, nice: false },
  });
  await app.catalog.rescan();
  await app.catalog.probesSettled();
  await Bun.sleep(50);
  await app.renditions!.idle();
});

afterAll(async () => {
  app?.transcoder.killAll();
  await rm(root, { recursive: true, force: true });
});

describe('TV renditions', () => {
  it('gives high-bitrate videos a 1080p TV version, aspect kept, and none to the others', async () => {
    const big = await byTitle('GX010001');
    const small = await byTitle('GX010002');
    const calm = await byTitle('Calm');
    expect(big.tv).toMatchObject({ width: 1440, height: 1080 });
    expect(big.tv!.url).toStartWith(`/api/items/${big.id}/tv?v=`);
    expect(small.tv).toMatchObject({ width: 640, height: 360 });
    expect(small.tv!.bitrateKbps).toBeGreaterThan(0);
    expect(calm.tv).toBeUndefined();
    expect((await req(`/api/items/${calm.id}/tv`)).status).toBe(404);
  });

  it('serves it with ranges and a real length, moov at the front, H.264 + AAC, same duration', async () => {
    const item = await byTitle('GX010002');
    const head = await req(`/api/items/${item.id}/tv`, { headers: { range: 'bytes=0-65535' } });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-type')).toBe('video/mp4');
    expect(head.headers.get('content-length')).toBe('65536');
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    const first = new Uint8Array(await head.arrayBuffer());
    const order = await boxes(first);
    expect(order[0]).toBe('ftyp');
    expect(order.indexOf('moov')).toBeLessThan(
      order.indexOf('mdat') === -1 ? 9 : order.indexOf('mdat'),
    );
    const whole = await req(item.tv!.url);
    const file = path.join(root, 'tv.mp4');
    await Bun.write(file, await whole.arrayBuffer());
    const info = JSON.parse(
      await run('ffprobe', [
        ...['-v', 'error', '-show_entries', 'stream=codec_name,profile:format=duration'],
        ...['-of', 'json', file],
      ]),
    ) as { streams: Array<{ codec_name: string; profile?: string }>; format: { duration: string } };
    expect(info.streams.map((s) => s.codec_name)).toEqual(['h264', 'aac']);
    expect(info.streams[0].profile).toBe('High');
    expect(Math.abs(Number(info.format.duration) - 2)).toBeLessThan(0.2);
  });

  it('makes a new one when the file changes and deletes the old one', async () => {
    const before = await byTitle('GX010002');
    const dir = path.join(root, 'data', 'renditions');
    const oldFiles = (await readdir(dir)).filter((n) => n.startsWith(`${before.id}-`));
    expect(oldFiles.length).toBe(2); // .mp4 + .json
    await Bun.sleep(1100); // a new mtime: a new version
    await clip(path.join(media, 'GoProVideos', 'GX010002.MP4'), '640x360', 3);
    await app.catalog.rescan();
    await app.catalog.probesSettled();
    await Bun.sleep(50);
    await app.renditions!.idle();
    const after = await byTitle('GX010002');
    expect(after.tv).toBeDefined();
    expect(after.tv!.url).not.toBe(before.tv!.url);
    const files = (await readdir(dir)).filter((n) => n.startsWith(`${after.id}-`));
    expect(files.length).toBe(2);
    expect(files.some((n) => oldFiles.includes(n))).toBe(false);
  });
});
