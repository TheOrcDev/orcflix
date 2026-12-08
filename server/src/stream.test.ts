import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { writeFakeLibrary } from './dev/fake-media.js';
import { run } from './media/ffmpeg.js';
import { kindOf } from './media/kinds.js';
import { normalizeContainer, playbackFor } from './media/probe.js';
import { parseRange } from './media/range.js';

let root: string;
let app: OrcflixApp;
let item: MediaItem;
let items: MediaItem[];
let file: Buffer;

const req = (url: string, init?: RequestInit) => app.app.request(url, init);
const body = async (res: Response) => Buffer.from(await res.arrayBuffer());

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-stream-'));
  const media = path.join(root, 'media');
  const [abs] = await writeFakeLibrary(
    media,
    [
      { rel: 'Movies/Clip.mp4', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 1 },
      { rel: 'Movies/Tape.avi', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 2 },
      { rel: 'Movies/Web.webm', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 3 },
      { rel: 'Movies/Matroska.mkv', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 4 },
      { rel: 'Movies/Phone.3gp', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 5 },
      { rel: 'Movies/Camcorder.mpg', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 6 },
      { rel: 'Movies/Dvd.MPEG', kind: 'video', pattern: 'testsrc', seconds: 2, ageDays: 7 },
    ],
    { width: 160, height: 90 },
  );
  file = Buffer.from(await Bun.file(abs).arrayBuffer());
  // 10-bit encodes: H.264 High 10 (TV can't decode) and HEVC Main 10 (it can).
  for (const [name, codec] of [
    ['Hi10.mp4', 'libx264'],
    ['Main10.mkv', 'libx265'],
  ]) {
    await run('ffmpeg', [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x36'],
      ...['-t', '1', '-c:v', codec, '-pix_fmt', 'yuv420p10le'],
      ...(codec === 'libx265' ? ['-x265-params', 'log-level=none'] : []),
      path.join(media, 'Movies', name),
    ]);
  }
  app = buildApp(loadConfig({ MEDIA_ROOT: media, DATA_DIR: path.join(root, 'data') }), {
    overrides: {},
  });
  items = (await (await req('/api/categories/movies/items')).json()) as MediaItem[];
  item = items.find((i) => i.title === 'Clip')!;
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('parseRange', () => {
  it('parses open, closed and suffix ranges, clamped to the size', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
    expect(parseRange('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
  });

  it('ignores malformed or multi ranges and flags unsatisfiable ones', () => {
    expect(parseRange(undefined, 1000)).toBeNull();
    expect(parseRange('items=0-1', 1000)).toBeNull();
    expect(parseRange('bytes=0-1,5-6', 1000)).toBeNull();
    expect(parseRange('bytes=9-3', 1000)).toBeNull();
    expect(parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
  });
});

describe('GET /api/items/:id/stream', () => {
  it('serves the whole file with 200 and range headers', async () => {
    const res = await req(`/api/items/${item.id}/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('content-length')).toBe(String(file.length));
    expect(res.headers.get('etag')).toMatch(/^"[\w.-]+"$/);
    expect((await body(res)).equals(file)).toBe(true);
  });

  it('serves the first bytes with 206', async () => {
    const res = await req(`/api/items/${item.id}/stream`, { headers: { range: 'bytes=0-1' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(`bytes 0-1/${file.length}`);
    expect(res.headers.get('content-length')).toBe('2');
    expect((await body(res)).equals(file.subarray(0, 2))).toBe(true);
  });

  it('serves a middle range and an open-ended range', async () => {
    const mid = await req(`/api/items/${item.id}/stream`, {
      headers: { range: 'bytes=1000-1999' },
    });
    expect(mid.status).toBe(206);
    expect(mid.headers.get('content-range')).toBe(`bytes 1000-1999/${file.length}`);
    expect((await body(mid)).equals(file.subarray(1000, 2000))).toBe(true);

    const tail = await req(`/api/items/${item.id}/stream`, { headers: { range: 'bytes=5000-' } });
    expect(tail.status).toBe(206);
    expect((await body(tail)).equals(file.subarray(5000))).toBe(true);
  });

  it('serves a suffix range (bytes=-N)', async () => {
    const res = await req(`/api/items/${item.id}/stream`, { headers: { range: 'bytes=-500' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe(
      `bytes ${file.length - 500}-${file.length - 1}/${file.length}`,
    );
    expect((await body(res)).equals(file.subarray(file.length - 500))).toBe(true);
  });

  it('answers 416 for a range past the end', async () => {
    const res = await req(`/api/items/${item.id}/stream`, {
      headers: { range: `bytes=${file.length}-` },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe(`bytes */${file.length}`);
  });

  it('answers HEAD with the same headers and no body', async () => {
    const res = await req(`/api/items/${item.id}/stream`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe(String(file.length));
    expect((await body(res)).length).toBe(0);

    const part = await req(`/api/items/${item.id}/stream`, {
      method: 'HEAD',
      headers: { range: 'bytes=0-9' },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-length')).toBe('10');
  });

  it('honors If-None-Match and If-Range with the ETag', async () => {
    const etag = (await req(`/api/items/${item.id}/stream`, { method: 'HEAD' })).headers.get(
      'etag',
    )!;
    const cached = await req(`/api/items/${item.id}/stream`, {
      headers: { 'if-none-match': etag },
    });
    expect(cached.status).toBe(304);

    const current = await req(`/api/items/${item.id}/stream`, {
      headers: { range: 'bytes=0-9', 'if-range': etag },
    });
    expect(current.status).toBe(206);
    const stale = await req(`/api/items/${item.id}/stream`, {
      headers: { range: 'bytes=0-9', 'if-range': '"old"' },
    });
    expect(stale.status).toBe(200);
    expect((await body(stale)).length).toBe(file.length);
  });

  it('404s for an unknown item', async () => {
    expect((await req('/api/items/nope/stream')).status).toBe(404);
  });
});

describe('playback decision', () => {
  const info = (container: string, videoCodec: string, audioCodec?: string) => ({
    container,
    videoCodec,
    audioCodec,
  });

  it('plays H.264/HEVC with TV audio in MP4/M4V/MOV/MKV directly', () => {
    expect(playbackFor(info('mp4', 'h264', 'aac'))).toBe('direct');
    expect(playbackFor(info('m4v', 'hevc', 'ac3'))).toBe('direct');
    expect(playbackFor(info('mov', 'h264', 'eac3'))).toBe('direct');
    expect(playbackFor(info('mkv', 'hevc', 'mp3'))).toBe('direct');
    expect(playbackFor(info('mp4', 'h264'))).toBe('direct'); // silent
  });

  it('transcodes everything else', () => {
    expect(playbackFor(info('avi', 'mpeg4', 'mp3'))).toBe('transcode');
    expect(playbackFor(info('webm', 'vp9', 'opus'))).toBe('transcode');
    expect(playbackFor(info('mkv', 'h264', 'opus'))).toBe('transcode');
    expect(playbackFor(info('mkv', 'h264', 'dts'))).toBe('transcode');
    expect(playbackFor(info('mp4', 'av1', 'aac'))).toBe('transcode');
    expect(playbackFor(info('avi', 'h264', 'aac'))).toBe('transcode');
    expect(playbackFor(info('3gp', 'h263', 'amr_nb'))).toBe('transcode');
    expect(playbackFor(info('3gp', 'h264', 'aac'))).toBe('transcode'); // remuxed by the player
    expect(playbackFor(info('mpeg', 'mpeg1video', 'mp2'))).toBe('transcode');
    expect(playbackFor(info('mpeg', 'mpeg2video', 'mp2'))).toBe('transcode');
    expect(playbackFor(null)).toBe('transcode');
    expect(playbackFor({})).toBe('transcode');
  });

  it('checks bit depth and profile: no 10-bit H.264, HEVC Main 10 is fine', () => {
    const v = (videoCodec: string, videoProfile: string, pixFmt: string) => ({
      container: 'mkv',
      videoCodec,
      videoProfile,
      pixFmt,
      audioCodec: 'aac',
    });
    expect(playbackFor(v('h264', 'High', 'yuv420p'))).toBe('direct');
    expect(playbackFor(v('h264', 'Main', 'yuvj420p'))).toBe('direct');
    expect(playbackFor(v('h264', 'High 10', 'yuv420p10le'))).toBe('transcode');
    expect(playbackFor(v('h264', 'High 4:4:4 Predictive', 'yuv444p'))).toBe('transcode');
    expect(playbackFor(v('h264', 'High 4:2:2', 'yuv422p'))).toBe('transcode');
    expect(playbackFor(v('hevc', 'Main', 'yuv420p'))).toBe('direct');
    expect(playbackFor(v('hevc', 'Main 10', 'yuv420p10le'))).toBe('direct');
    expect(playbackFor(v('hevc', 'Rext', 'yuv422p10le'))).toBe('transcode');
    expect(playbackFor(v('hevc', 'Main 12', 'yuv420p12le'))).toBe('transcode');
  });

  it('probes real 10-bit files', () => {
    const byTitle = Object.fromEntries(items.map((i) => [i.title, i]));
    expect(byTitle.Hi10).toMatchObject({
      videoCodec: 'h264',
      videoProfile: 'High 10',
      pixFmt: 'yuv420p10le',
      playback: 'transcode',
    });
    expect(byTitle.Main10).toMatchObject({
      videoCodec: 'hevc',
      videoProfile: 'Main 10',
      playback: 'direct',
    });
    expect(byTitle.Clip).toMatchObject({ pixFmt: 'yuv420p', playback: 'direct' });
  });

  it('normalizes ffprobe format names', () => {
    expect(normalizeContainer('mov,mp4,m4a,3gp,3g2,mj2', 'A.M4V')).toBe('m4v');
    expect(normalizeContainer('mov,mp4,m4a,3gp,3g2,mj2', 'a.3gp')).toBe('3gp');
    expect(normalizeContainer('mov,mp4,m4a,3gp,3g2,mj2', 'a.3G2')).toBe('3g2');
    expect(normalizeContainer('mov,mp4,m4a,3gp,3g2,mj2', 'a.bin')).toBe('mp4');
    expect(normalizeContainer('mpeg', 'a.mpg')).toBe('mpeg');
    expect(normalizeContainer('matroska,webm', 'a.mkv')).toBe('mkv');
    expect(normalizeContainer('matroska,webm', 'a.webm')).toBe('webm');
    expect(normalizeContainer('avi', 'a.avi')).toBe('avi');
  });

  it('reports container, codecs and playback on the item (list and detail)', async () => {
    const byTitle = Object.fromEntries(items.map((i) => [i.title, i]));
    expect(byTitle.Clip).toMatchObject({
      playback: 'direct',
      container: 'mp4',
      videoCodec: 'h264',
      audioCodec: 'aac',
    });
    expect(byTitle.Matroska).toMatchObject({ playback: 'direct', container: 'mkv' });
    expect(byTitle.Tape).toMatchObject({
      playback: 'transcode',
      container: 'avi',
      videoCodec: 'mpeg4',
      audioCodec: 'mp3',
    });
    expect(byTitle.Web).toMatchObject({
      playback: 'transcode',
      container: 'webm',
      videoCodec: 'vp9',
      audioCodec: 'opus',
    });
    const detail = (await (await req(`/api/items/${byTitle.Tape.id}`)).json()) as MediaItem;
    expect(detail).toEqual(byTitle.Tape);
    expect(detail.durationSec).toBeCloseTo(2, 0);
  });

  it('serves AVI and WebM with their content types', async () => {
    const tape = items.find((i) => i.title === 'Tape')!;
    const web = items.find((i) => i.title === 'Web')!;
    const head = (id: string) => req(`/api/items/${id}/stream`, { method: 'HEAD' });
    expect((await head(tape.id)).headers.get('content-type')).toBe('video/x-msvideo');
    expect((await head(web.id)).headers.get('content-type')).toBe('video/webm');
  });
});

describe('old phone and camera formats (.3gp, .mpg, .mpeg)', () => {
  const byTitle = () => Object.fromEntries(items.map((i) => [i.title, i]));

  it('picks up .3gp/.3g2/.mpg/.mpeg as videos (any case), not .vob', () => {
    for (const name of ['a.3gp', 'a.3G2', 'a.mpg', 'a.MPEG']) expect(kindOf(name)).toBe('video');
    expect(kindOf('VTS_01_1.VOB')).toBeNull();
  });

  it('lists, probes and sends them to /transcode', () => {
    const { Phone, Camcorder, Dvd } = byTitle();
    expect(Phone).toMatchObject({
      playback: 'transcode',
      container: '3gp',
      videoCodec: 'h263',
      audioCodec: 'amr_nb',
    });
    expect(Camcorder).toMatchObject({
      playback: 'transcode',
      container: 'mpeg',
      videoCodec: 'mpeg1video',
      audioCodec: 'mp2',
    });
    expect(Dvd).toMatchObject({
      playback: 'transcode',
      container: 'mpeg',
      videoCodec: 'mpeg2video',
      audioCodec: 'mp2',
    });
    for (const item of [Phone, Camcorder, Dvd]) expect(item.durationSec).toBeCloseTo(2, 0);
  });

  it('serves them with their content types', async () => {
    const { Phone, Camcorder, Dvd } = byTitle();
    const type = async (id: string) =>
      (await req(`/api/items/${id}/stream`, { method: 'HEAD' })).headers.get('content-type');
    expect(await type(Phone.id)).toBe('video/3gpp');
    expect(await type(Camcorder.id)).toBe('video/mpeg');
    expect(await type(Dvd.id)).toBe('video/mpeg');
  });

  it('grabs a poster frame from each', async () => {
    const { Phone, Camcorder, Dvd } = byTitle();
    for (const item of [Phone, Camcorder, Dvd]) {
      const res = await req(item.posterUrl!);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      const jpeg = Buffer.from(await res.arrayBuffer());
      expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    }
  });
});
