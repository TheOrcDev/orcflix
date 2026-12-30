import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { run } from './media/ffmpeg.js';
import { needsMp4, RENDITION_FORMAT, RenditionService } from './media/renditions.js';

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

/** A low-bitrate 2 s clip (320x240) with the given codecs, for the plain-MP4 renditions. */
async function lowClip(file: string, video: string[], audio: string[]) {
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
    ...['-t', '2', ...video, ...audio, file],
  ]);
}

const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];

async function ffprobe(file: string) {
  return JSON.parse(
    await run('ffprobe', [
      ...['-v', 'error', '-show_entries', 'stream=codec_name,profile,channels,width,height'],
      ...['-show_entries', 'format=duration', '-of', 'json', file],
    ]),
  ) as {
    streams: Array<{
      codec_name: string;
      profile?: string;
      channels?: number;
      width?: number;
      height?: number;
    }>;
    format: { duration: string };
  };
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
  // Low bitrate, but not an MP4 the TV plays: a plain MP4 each (H.264 copied where it can be).
  await lowClip(path.join(gopro, 'Pooh.mkv'), x264, ['-c:a', 'dca', '-strict', '-2', '-ac', '2']);
  await lowClip(path.join(gopro, 'Rescuers.mkv'), x264, ['-c:a', 'ac3']);
  await lowClip(path.join(gopro, 'Oldie.avi'), ['-c:v', 'mpeg4'], ['-c:a', 'libmp3lame']);
  // HEVC Main 10 the TV plays directly: left alone (an H.264 copy would lose the 10 bits).
  await lowClip(
    path.join(gopro, 'Deep.mkv'),
    ['-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le'],
    ['-c:a', 'ac3'],
  );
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

describe('plain MP4 renditions of files the TV cannot play as they are', () => {
  async function tvFile(item: MediaItem): Promise<string> {
    const res = await req(item.tv!.url);
    expect(res.status).toBe(200);
    const file = path.join(root, `${item.id}.mp4`);
    await Bun.write(file, await res.arrayBuffer());
    return file;
  }

  async function sidecar(item: MediaItem): Promise<{ video?: string }> {
    const dir = path.join(root, 'data', 'renditions');
    const name = (await readdir(dir)).find(
      (n) => n.startsWith(`${item.id}-`) && n.endsWith('.json'),
    );
    return (await Bun.file(path.join(dir, name!)).json()) as { video?: string };
  }

  it('MKV with DTS: the H.264 copied as it is, the sound as stereo AAC, moov first', async () => {
    const item = await byTitle('Pooh');
    expect(item).toMatchObject({ container: 'mkv', audioCodec: 'dts', playback: 'transcode' });
    expect(item.tv).toMatchObject({ width: 320, height: 240 });
    expect(item.tv!.url).toStartWith(`/api/items/${item.id}/tv?v=`);
    const head = await req(item.tv!.url, { headers: { range: 'bytes=0-1023' } });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-type')).toBe('video/mp4');
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect(head.headers.get('content-length')).toBe('1024');
    const order = await boxes(new Uint8Array(await head.arrayBuffer()));
    expect(order.slice(0, 2)).toEqual(['ftyp', 'moov']);
    const info = await ffprobe(await tvFile(item));
    expect(info.streams.map((s) => s.codec_name)).toEqual(['h264', 'aac']);
    // The source's own stream (x264 ultrafast), not a new High-profile encode.
    expect(info.streams[0].profile).toBe('Constrained Baseline');
    expect(info.streams[1].channels).toBe(2);
    expect(Math.abs(Number(info.format.duration) - 2)).toBeLessThan(0.2);
    expect((await sidecar(item)).video).toBe('copy');
  });

  it('MKV with AC3 (played directly before): also a plain MP4, the video copied', async () => {
    const item = await byTitle('Rescuers');
    expect(item).toMatchObject({ container: 'mkv', audioCodec: 'ac3', playback: 'direct' });
    expect(item.tv).toMatchObject({ width: 320, height: 240 });
    const info = await ffprobe(await tvFile(item));
    expect(info.streams.map((s) => s.codec_name)).toEqual(['h264', 'aac']);
    expect(info.streams[0].profile).toBe('Constrained Baseline');
    expect((await sidecar(item)).video).toBe('copy');
  });

  it('AVI with MPEG-4 video: encoded to H.264 High', async () => {
    const item = await byTitle('Oldie');
    expect(item).toMatchObject({ videoCodec: 'mpeg4', playback: 'transcode' });
    expect(item.tv).toMatchObject({ width: 320, height: 240 });
    const info = await ffprobe(await tvFile(item));
    expect(info.streams.map((s) => s.codec_name)).toEqual(['h264', 'aac']);
    expect(info.streams[0].profile).toBe('High');
    expect((await sidecar(item)).video).toBe('encode');
  });

  it('leaves HEVC the TV plays directly, and plain MP4s, without one', async () => {
    const deep = await byTitle('Deep');
    expect(deep).toMatchObject({ videoCodec: 'hevc', playback: 'direct' });
    expect(deep.tv).toBeUndefined();
    expect((await byTitle('Calm')).tv).toBeUndefined();
  });
});

describe('needsMp4', () => {
  const v = (fields: Partial<MediaItem>) =>
    needsMp4({ playback: 'direct', container: 'mp4', videoCodec: 'h264', ...fields });
  it('is true for what goes through /transcode and for H.264 outside a plain MP4', () => {
    expect(v({ playback: 'transcode', container: 'mkv', audioCodec: 'dts' })).toBe(true);
    expect(v({ playback: 'transcode', container: 'avi', videoCodec: 'mpeg4' })).toBe(true);
    expect(v({ container: 'mkv', audioCodec: 'ac3' })).toBe(true);
    expect(v({ container: 'mkv', audioCodec: 'aac' })).toBe(true);
    expect(v({ container: 'mp4', audioCodec: 'ac3' })).toBe(true);
  });
  it('is false for plain MP4s, HEVC played directly and files not probed yet', () => {
    expect(v({ audioCodec: 'aac' })).toBe(false);
    expect(v({ container: 'mov', audioCodec: 'mp3' })).toBe(false);
    expect(v({ container: 'm4v' })).toBe(false);
    expect(v({ container: 'mkv', videoCodec: 'hevc', audioCodec: 'eac3' })).toBe(false);
    expect(v({ playback: 'transcode', videoCodec: undefined })).toBe(false);
  });
});

describe('RenditionService.sync', () => {
  it('keeps the rendition of a video not probed yet, and drops it once it is not wanted', async () => {
    const dir = path.join(root, 'sync-renditions');
    await mkdir(dir, { recursive: true });
    const version = 'v1';
    const base = `item1-${createHash('sha256').update(version).digest('hex').slice(0, 16)}-f${RENDITION_FORMAT}`;
    await Bun.write(path.join(dir, `${base}.mp4`), 'mp4');
    await Bun.write(
      path.join(dir, `${base}.json`),
      JSON.stringify({ width: 4, height: 2, bitrateKbps: 1 }),
    );
    const service = new RenditionService({
      dir,
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      minBytesPerSec: 1_000_000,
      localInput: async () => null,
    });
    const target = (fields: Partial<MediaItem>) => ({
      item: { id: 'item1', kind: 'video', title: 'One', durationSec: 100, ...fields } as MediaItem,
      ref: 'ref1',
      version,
      size: 1000,
    });
    const unprobed = target({});
    await service.sync([unprobed]);
    expect(unprobed.item.tv).toMatchObject({ width: 4, height: 2 });
    expect(service.file({ id: 'item1' }, version)).not.toBeNull();
    // Probed: a plain MP4 the TV plays at a low bitrate, so no rendition.
    const plain = target({
      playback: 'direct',
      container: 'mp4',
      videoCodec: 'h264',
      audioCodec: 'aac',
    });
    await service.sync([plain]);
    expect(plain.item.tv).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });
});
