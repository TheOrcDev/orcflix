import type { MediaItem } from '@orcflix/shared';
import { describe, expect, it } from 'vitest';
import { codecSupport, playbackPlan, videoCodecString, type CanPlayType } from './capabilities';

const base: MediaItem = {
  id: 'x',
  categoryId: 'cartoons',
  title: 'X',
  kind: 'video',
  posterUrl: '',
  sizeBytes: 1,
  addedAt: '2026-12-04T00:00:00.000Z',
  playback: 'direct',
};
// Typical codec mixes (as ffprobe reports them through /api/items/:id).
const sampleMovie: MediaItem = {
  ...base,
  title: 'Sample Movie',
  container: 'mp4',
  videoCodec: 'h264',
  videoProfile: 'High',
  pixFmt: 'yuv420p',
  audioCodec: 'aac',
};
const ac3Movie: MediaItem = { ...sampleMovie, container: 'mkv', audioCodec: 'ac3' };
const hevcMovie: MediaItem = {
  ...sampleMovie,
  container: 'mkv',
  videoCodec: 'hevc',
  videoProfile: 'Main 10',
  pixFmt: 'yuv420p10le',
  audioCodec: 'ac3',
};
const vorbis: MediaItem = {
  ...sampleMovie,
  container: 'mkv',
  audioCodec: 'vorbis',
  playback: 'transcode',
};
const avi: MediaItem = {
  ...base,
  container: 'avi',
  videoCodec: 'mpeg4',
  audioCodec: 'mp3',
  playback: 'transcode',
};

// A player that knows these codec strings (substring match), like canPlayType.
const player =
  (...known: string[]): CanPlayType =>
  (type) =>
    known.some((k) => type.includes(k)) ? 'probably' : '';
// An older LG TV browser: H.264 + AAC/MP3, no HEVC, no AC3.
const oldTv = player('avc1.64', 'avc1.4D', 'avc1.42', 'mp4a.40.2', 'audio/mpeg');
// A newer TV: HEVC and AC3/EAC3 too.
const everything = player('avc1', 'hvc1', 'mp4a', 'ac-3', 'ec-3', 'audio/mpeg');

describe('videoCodecString', () => {
  it('builds RFC 6381 strings from the probed profile and bit depth', () => {
    expect(videoCodecString(sampleMovie)).toBe('avc1.640028');
    expect(videoCodecString({ ...sampleMovie, videoProfile: 'Main' })).toBe('avc1.4D4028');
    expect(videoCodecString({ ...sampleMovie, videoProfile: 'High 10' })).toBe('avc1.6E0028');
    expect(videoCodecString(hevcMovie)).toBe('hvc1.2.4.L120.B0');
    expect(videoCodecString({ ...hevcMovie, videoProfile: 'Main', pixFmt: 'yuv420p' })).toBe(
      'hvc1.1.6.L120.B0',
    );
    expect(videoCodecString(avi)).toBeUndefined();
  });
});

describe('codecSupport', () => {
  it('asks the player for the real codecs', () => {
    expect(codecSupport(ac3Movie, oldTv)).toEqual({ video: true, audio: false });
    expect(codecSupport(hevcMovie, oldTv)).toEqual({ video: false, audio: false });
    expect(codecSupport(hevcMovie, everything)).toEqual({ video: true, audio: true });
  });

  it('says no to audio no browser plays in MP4 (DTS, TrueHD, Vorbis)', () => {
    expect(codecSupport({ ...sampleMovie, audioCodec: 'dts' }, everything).audio).toBe(false);
    expect(codecSupport({ ...sampleMovie, audioCodec: 'truehd' }, null).audio).toBe(false);
  });

  it('cannot tell without canPlayType or codecs', () => {
    expect(codecSupport(sampleMovie, null)).toEqual({ video: undefined, audio: undefined });
    expect(codecSupport(base, oldTv)).toEqual({ video: undefined, audio: undefined });
    const throws: CanPlayType = () => {
      throw new Error('nope');
    };
    expect(codecSupport(sampleMovie, throws)).toEqual({ video: undefined, audio: undefined });
  });
});

describe('playbackPlan', () => {
  it('plays a file the player decodes directly, with remux and transcode behind it', () => {
    expect(playbackPlan(sampleMovie, oldTv)).toEqual(['direct', 'remux', 'transcode']);
  });

  it('remuxes when only the audio is unsupported (AC3 on an older TV)', () => {
    expect(playbackPlan(ac3Movie, oldTv)).toEqual(['remux', 'transcode']);
    expect(playbackPlan(ac3Movie, everything)).toEqual(['direct', 'remux', 'transcode']);
    expect(playbackPlan({ ...sampleMovie, audioCodec: 'dts' }, everything)).toEqual([
      'remux',
      'transcode',
    ]);
  });

  it('transcodes when the video is unsupported (HEVC Main 10 without HEVC)', () => {
    expect(playbackPlan(hevcMovie, oldTv)).toEqual(['transcode']);
    expect(playbackPlan(hevcMovie, everything)).toEqual(['direct', 'remux', 'transcode']);
  });

  it("remuxes the server's transcode items whose video the player decodes", () => {
    expect(playbackPlan(vorbis, oldTv)).toEqual(['remux', 'transcode']);
    expect(playbackPlan(vorbis, null)).toEqual(['transcode']);
    expect(playbackPlan(avi, everything)).toEqual(['transcode']);
  });

  it('tries the file first when nothing is known (no probe, no canPlayType)', () => {
    expect(playbackPlan(base, oldTv)).toEqual(['direct', 'transcode']);
    expect(playbackPlan(sampleMovie, null)).toEqual(['direct', 'remux', 'transcode']);
  });
});

describe('TV version first', () => {
  const gopro: MediaItem = {
    ...base,
    title: 'GX010324',
    container: 'mp4',
    videoCodec: 'hevc',
    videoProfile: 'Main',
    pixFmt: 'yuvj420p',
    audioCodec: 'aac',
    tv: { url: '/api/items/x/tv?v=1', width: 1920, height: 1080, bitrateKbps: 9800 },
  };
  const lgTv: CanPlayType = (type) => (/avc1|hvc1|mp4a\.40/.test(type) ? 'probably' : '');
  const noHevc: CanPlayType = (type) => (/avc1|mp4a\.40/.test(type) ? 'probably' : '');

  it('puts the TV version before the file and its fallbacks', () => {
    expect(playbackPlan(gopro, lgTv)).toEqual(['tv', 'direct', 'remux', 'transcode']);
    // A desktop Chromium without HEVC: the TV version, else a transcode.
    expect(playbackPlan(gopro, noHevc)).toEqual(['tv', 'transcode']);
    expect(playbackPlan(gopro, null)).toEqual(['tv', 'direct', 'remux', 'transcode']);
  });

  // The Many Adventures of Winnie the Pooh: H.264 in MKV with DTS, and its plain MP4 TV version
  // (the H.264 copied, AAC sound). The LG TV showed a black picture for every live stream.
  it('puts the plain MP4 of an MKV with DTS before the live streams', () => {
    const pooh: MediaItem = {
      ...base,
      title: 'Pooh',
      container: 'mkv',
      videoCodec: 'h264',
      videoProfile: 'High',
      pixFmt: 'yuv420p',
      audioCodec: 'dts',
      playback: 'transcode',
      tv: { url: '/api/items/x/tv?v=1', width: 1792, height: 1080, bitrateKbps: 7300 },
    };
    expect(playbackPlan(pooh, lgTv)).toEqual(['tv', 'remux', 'transcode']);
    expect(playbackPlan({ ...pooh, tv: undefined }, lgTv)).toEqual(['remux', 'transcode']);
  });

  it('skips it where the player has no H.264, and without one', () => {
    expect(playbackPlan(gopro, () => '')).toEqual(['transcode']);
    expect(playbackPlan({ ...gopro, tv: undefined }, lgTv)).toEqual([
      'direct',
      'remux',
      'transcode',
    ]);
  });
});
