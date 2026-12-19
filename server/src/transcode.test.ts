import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { writeFakeLibrary } from './dev/fake-media.js';
import { run } from './media/ffmpeg.js';
import { Slots, transcodeArgs, Transcoder } from './media/transcode.js';

let root: string;
let app: OrcflixApp;
let tape: MediaItem;
let long: MediaItem;
let camera: MediaItem;
let surround: MediaItem;
let hevc: MediaItem;
let items: MediaItem[];
let longPath: string;

const req = (url: string, init?: RequestInit) => app.app.request(url, init);

async function probe(buf: Buffer) {
  const file = path.join(root, `out-${Math.random()}.mp4`);
  await Bun.write(file, buf);
  const json = JSON.parse(
    await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=format_name,duration:stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,channels',
      '-of',
      'json',
      file,
    ]),
  ) as {
    streams: Array<{
      codec_type: string;
      codec_name: string;
      codec_tag_string?: string;
      profile?: string;
      pix_fmt?: string;
      channels?: number;
    }>;
    format: { format_name: string; duration: string };
  };
  return json;
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await Bun.sleep(20);
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-transcode-'));
  const media = path.join(root, 'media');
  const written = await writeFakeLibrary(
    media,
    [
      { rel: 'Movies/Tape.avi', kind: 'video', pattern: 'testsrc', seconds: 4, ageDays: 1 },
      { rel: 'Movies/Long.webm', kind: 'video', pattern: 'testsrc2', seconds: 60, ageDays: 2 },
      { rel: 'Movies/Phone.3gp', kind: 'video', pattern: 'testsrc', seconds: 3, ageDays: 3 },
      { rel: 'Movies/Camcorder.mpg', kind: 'video', pattern: 'testsrc', seconds: 3, ageDays: 4 },
    ],
    { width: 320, height: 180 },
  );
  longPath = written[1];
  await Bun.write(path.join(media, 'Movies', 'Broken.avi'), 'not a video');
  // Like GoPro files: a timecode in the metadata, from which the mp4 muxer would add a track.
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25', '-t', '2'],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
    ...['-timecode', '01:02:03:04', path.join(media, 'Movies', 'Camera.mov')],
  ]);
  // A movie the TV's <video> can't play as is: H.264 Baseline (a re-encode would be High)
  // with 5.1 AC3 in MKV, and HEVC Main 10 with AC3 (common in BluRay rips).
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25', '-t', '6'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6'],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-g', '25'],
    ...['-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-ac', '6', '-shortest'],
    path.join(media, 'Movies', 'Surround.mkv'),
  ]);
  await run('ffmpeg', [
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25', '-t', '3'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3'],
    ...['-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le'],
    ...['-x265-params', 'log-level=none:keyint=25', '-c:a', 'ac3', '-shortest'],
    path.join(media, 'Movies', 'Hevc.mkv'),
  ]);
  app = buildApp(loadConfig({ MEDIA_ROOT: media, DATA_DIR: path.join(root, 'data') }), {
    overrides: {},
  });
  items = (await (await req('/api/categories/movies/items')).json()) as MediaItem[];
  tape = items.find((i) => i.title === 'Tape')!;
  long = items.find((i) => i.title === 'Long')!;
  camera = items.find((i) => i.title === 'Camera')!;
  surround = items.find((i) => i.title === 'Surround')!;
  hevc = items.find((i) => i.title === 'Hevc')!;
});

afterAll(async () => {
  app.transcoder.killAll();
  await rm(root, { recursive: true, force: true });
});

describe('GET /api/items/:id/transcode', () => {
  it('streams fragmented MP4 that ffprobe reads as H.264 + AAC', async () => {
    const res = await req(`/api/items/${tape.id}/transcode`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.headers.get('accept-ranges')).toBe('none');
    expect(res.headers.get('content-length')).toBeNull();
    const buf = Buffer.from(await res.arrayBuffer());
    const info = await probe(buf);
    expect(info.format.format_name).toContain('mp4');
    const video = info.streams.find((s) => s.codec_type === 'video');
    const audio = info.streams.find((s) => s.codec_type === 'audio');
    expect(video).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p' });
    expect(audio?.codec_name).toBe('aac');
    expect(Number(info.format.duration)).toBeCloseTo(4, 0);
    await waitFor(() => app.transcoder.running.size === 0);
    expect(app.transcoder.slots.active).toBe(0);
  });

  it('turns H.263/AMR (.3gp) and MPEG-1/MP2 (.mpg) into H.264 + AAC', async () => {
    for (const title of ['Phone', 'Camcorder']) {
      const item = items.find((i) => i.title === title)!;
      expect(item.playback).toBe('transcode');
      const res = await req(`/api/items/${item.id}/transcode`);
      expect(res.status).toBe(200);
      const info = await probe(Buffer.from(await res.arrayBuffer()));
      const video = info.streams.find((s) => s.codec_type === 'video');
      const audio = info.streams.find((s) => s.codec_type === 'audio');
      expect(video).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p' });
      expect(audio?.codec_name).toBe('aac');
      expect(Number(info.format.duration)).toBeCloseTo(3, 0);
      await waitFor(() => app.transcoder.running.size === 0);
    }
    expect(app.transcoder.slots.active).toBe(0);
  });

  it('adds no timecode track for camera files with a timecode (GoPro)', async () => {
    const res = await req(`/api/items/${camera.id}/transcode`);
    expect(res.status).toBe(200);
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    expect(info.streams.map((s) => s.codec_type)).toEqual(['video']);
  });

  it('strips chapters (-map_chapters -1) so MKV remuxes emit no bin_data text track', () => {
    const args = transcodeArgs('movie.mkv', 1746, { mode: 'copy', codec: 'h264' });
    const idx = args.indexOf('-map_chapters');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('-1');
  });

  it('starts at ?start= (the stream is the rest of the file)', async () => {
    const res = await req(`/api/items/${tape.id}/transcode?start=2.5`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-transcode-start')).toBe('2.5');
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    expect(Number(info.format.duration)).toBeGreaterThan(1);
    expect(Number(info.format.duration)).toBeLessThan(2);
    // Junk start means 0; past the end is clamped.
    expect(
      (await req(`/api/items/${tape.id}/transcode?start=abc`, { method: 'HEAD' })).headers.get(
        'x-transcode-start',
      ),
    ).toBe('0');
    expect(
      (await req(`/api/items/${tape.id}/transcode?start=999`, { method: 'HEAD' })).headers.get(
        'x-transcode-start',
      ),
    ).toBe('3');
  });

  it('answers HEAD without starting ffmpeg', async () => {
    const res = await req(`/api/items/${long.id}/transcode`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(app.transcoder.running.size).toBe(0);
  });

  it('kills ffmpeg when the client goes away', async () => {
    const res = await req(`/api/items/${long.id}/transcode`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect((await reader.read()).value!.length).toBeGreaterThan(0);
    expect(app.transcoder.running.size).toBe(1);
    const [proc] = app.transcoder.running;
    await reader.cancel();
    expect(app.transcoder.slots.active).toBe(0);
    await proc.exited;
    expect(proc.signalCode).toBe('SIGKILL');
    await waitFor(() => app.transcoder.running.size === 0);
  });

  it('kills ffmpeg when the request is aborted', async () => {
    const abort = new AbortController();
    const res = await req(`/api/items/${long.id}/transcode`, { signal: abort.signal });
    expect(res.status).toBe(200);
    const [proc] = app.transcoder.running;
    abort.abort();
    await proc.exited;
    expect(proc.signalCode).toBe('SIGKILL');
    await waitFor(() => app.transcoder.running.size === 0);
    expect(app.transcoder.slots.active).toBe(0);
  });

  it('?video=copy remuxes: the H.264 stream is kept, AC3 5.1 becomes stereo AAC', async () => {
    expect(surround).toMatchObject({ videoCodec: 'h264', audioCodec: 'ac3' });
    const res = await req(`/api/items/${surround.id}/transcode?video=copy`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-transcode-video')).toBe('copy');
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    expect(info.format.format_name).toContain('mp4');
    const video = info.streams.find((s) => s.codec_type === 'video');
    const audio = info.streams.find((s) => s.codec_type === 'audio');
    // Copied, not encoded: the encoder would have made High profile.
    expect(video).toMatchObject({ codec_name: 'h264', profile: 'Constrained Baseline' });
    expect(audio).toMatchObject({ codec_name: 'aac', channels: 2 });
    expect(Number(info.format.duration)).toBeCloseTo(6, 0);
  });

  it('?video=copy from a later start begins at time 0 of the stream', async () => {
    const res = await req(`/api/items/${surround.id}/transcode?start=3&video=copy`);
    expect(res.headers.get('x-transcode-start')).toBe('3');
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    // Keyframes every second: starts at the keyframe at 3 s, so about 3 s are left.
    expect(Number(info.format.duration)).toBeGreaterThan(2.5);
    expect(Number(info.format.duration)).toBeLessThan(4.1);
  });

  it('?video=copy keeps HEVC Main 10 and tags it hvc1 for MP4 players', async () => {
    const res = await req(`/api/items/${hevc.id}/transcode?video=copy`);
    expect(res.headers.get('x-transcode-video')).toBe('copy');
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    const video = info.streams.find((s) => s.codec_type === 'video');
    expect(video).toMatchObject({
      codec_name: 'hevc',
      codec_tag_string: 'hvc1',
      profile: 'Main 10',
    });
  });

  it('?video=copy encodes a video codec MP4 cannot carry as is (VP9, MPEG-4)', async () => {
    const res = await req(`/api/items/${tape.id}/transcode?video=copy`);
    expect(res.headers.get('x-transcode-video')).toBe('encode');
    const info = await probe(Buffer.from(await res.arrayBuffer()));
    expect(info.streams.find((s) => s.codec_type === 'video')?.codec_name).toBe('h264');
    expect(
      (await req(`/api/items/${tape.id}/transcode`, { method: 'HEAD' })).headers.get(
        'x-transcode-video',
      ),
    ).toBe('encode');
  });

  it('500s for a file ffmpeg cannot read and 404s for unknown items', async () => {
    const items = (await (await req('/api/categories/movies/items')).json()) as MediaItem[];
    const broken = items.find((i) => i.title === 'Broken')!;
    expect(broken.playback).toBe('transcode');
    const res = await req(`/api/items/${broken.id}/transcode`);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain('transcode failed');
    expect(app.transcoder.slots.active).toBe(0);
    expect((await req('/api/items/nope/transcode')).status).toBe(404);
  });
});

describe('transcode concurrency cap', () => {
  it('Slots hands a freed slot to the next waiter and times out others', async () => {
    const slots = new Slots(1);
    const a = await slots.acquire(10);
    expect(a).not.toBeNull();
    expect(await slots.acquire(30)).toBeNull();
    const waiting = slots.acquire(1000);
    a!();
    a!(); // idempotent
    const b = await waiting;
    expect(b).not.toBeNull();
    expect(slots.active).toBe(1);
    b!();
    expect(slots.active).toBe(0);
  });

  it('refuses a transcode over the cap with 503 until one stops', async () => {
    const t = new Transcoder({ ffmpegPath: 'ffmpeg', concurrency: 1, queueWaitMs: 200 });
    const first = await t.start(longPath, 0);
    expect(first.ok).toBe(true);
    const second = await t.start(longPath, 10);
    expect(second).toMatchObject({ ok: false, status: 503 });
    // A seek: the old stream is cancelled, the new one gets the slot.
    const third = t.start(longPath, 20);
    if (first.ok) await first.body.cancel();
    const r = await third;
    expect(r.ok).toBe(true);
    if (r.ok) await r.body.cancel();
    t.killAll();
    expect(t.slots.active).toBe(0);
  });

  it('immediately preempts a previous transcode with the same client key', async () => {
    const t = new Transcoder({ ffmpegPath: 'ffmpeg', concurrency: 1, queueWaitMs: 200 });
    const first = await t.start(longPath, 0, undefined, undefined, '192.168.1.150:item1');
    expect(first.ok).toBe(true);
    const [firstProc] = t.running;
    // A new seek from the same client+item kills the old ffmpeg immediately and takes its slot.
    const second = await t.start(longPath, 20, undefined, undefined, '192.168.1.150:item1');
    expect(second.ok).toBe(true);
    await firstProc.exited;
    expect(firstProc.signalCode).toBe('SIGKILL');
    if (second.ok) await second.body.cancel();
    t.killAll();
    expect(t.slots.active).toBe(0);
  });
});
