import type { Playback } from '@orcflix/shared';
import { run, type FfmpegTools } from './ffmpeg.js';
import { extension } from './kinds.js';

/** What ffprobe tells us about a video file (cached per file version). */
export interface ProbeInfo {
  durationSec?: number;
  /**
   * Normalized: 'mp4' | 'm4v' | 'mov' | '3gp' | '3g2' | 'mkv' | 'webm' | 'avi' | ffprobe's
   * first format name ('mpeg' for .mpg/.mpeg).
   */
  container?: string;
  /** ffprobe codec_name of the first real video stream (cover art ignored), e.g. 'h264', 'hevc'. */
  videoCodec?: string;
  /** ffprobe profile of that video stream, e.g. 'High', 'High 10', 'Main 10'. */
  videoProfile?: string;
  /** ffprobe pix_fmt of that video stream, e.g. 'yuv420p', 'yuv420p10le'. */
  pixFmt?: string;
  /** ffprobe codec_name of the first audio stream, e.g. 'aac', 'ac3', 'mp3'. */
  audioCodec?: string;
  /** Frames per second of that video stream (23.976, 25, ...), for MicroDVD subtitles. */
  fps?: number;
}

/** Bump when ProbeInfo gains fields, so cached probes from older versions are redone. */
export const PROBE_VERSION = 2;

interface FfprobeJson {
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    profile?: string;
    pix_fmt?: string;
    avg_frame_rate?: string;
    r_frame_rate?: string;
    disposition?: { attached_pic?: number };
  }>;
  format?: { format_name?: string; duration?: string };
}

/** ffprobe's format_name ('mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm') + the file name -> one name. */
export function normalizeContainer(
  formatName: string | undefined,
  fileName: string,
): string | undefined {
  if (!formatName) return undefined;
  const formats = formatName.split(',');
  const ext = extension(fileName);
  if (formats.includes('mov') || formats.includes('mp4')) {
    // A .3gp/.3g2 stays itself (not 'mp4'): the TV isn't sent the raw file, even with H.264
    // in it; the player remuxes or transcodes it.
    return ['mp4', 'm4v', 'mov', '3gp', '3g2'].includes(ext) ? ext : 'mp4';
  }
  if (formats.includes('matroska')) return ext === 'webm' ? 'webm' : 'mkv';
  // .mpg/.mpeg (MPEG-1/2 program stream) is ffprobe's 'mpeg'.
  return formats[0];
}

/** ffprobe's '24000/1001' / '25/1' -> 23.976 / 25 (3 decimals); undefined for '0/0' or odd rates. */
export function parseFrameRate(rate: string | undefined): number | undefined {
  const [num, den = '1'] = (rate ?? '').split('/');
  const fps = Number(num) / Number(den);
  return Number.isFinite(fps) && fps >= 5 && fps <= 240 ? Math.round(fps * 1000) / 1000 : undefined;
}

/** The first video stream's frame rate via ffprobe, or undefined. */
export async function probeFrameRate(
  tools: FfmpegTools,
  input: string,
): Promise<number | undefined> {
  return tools.limiter.run(async () => {
    try {
      const stdout = await run(
        tools.ffprobePath,
        [
          '-v',
          'error',
          '-select_streams',
          'V:0',
          '-show_entries',
          'stream=avg_frame_rate,r_frame_rate',
          '-of',
          'json',
          input,
        ],
        30_000,
      );
      const s = (JSON.parse(stdout) as FfprobeJson).streams?.[0];
      return parseFrameRate(s?.avg_frame_rate) ?? parseFrameRate(s?.r_frame_rate);
    } catch {
      return undefined;
    }
  });
}

/** Parse `ffprobe -of json` output (exported for tests). */
export function parseProbe(json: FfprobeJson, fileName: string): ProbeInfo {
  const info: ProbeInfo = {};
  const sec = Number.parseFloat(json.format?.duration ?? '');
  if (Number.isFinite(sec) && sec > 0) info.durationSec = Math.round(sec * 10) / 10;
  const container = normalizeContainer(json.format?.format_name, fileName);
  if (container) info.container = container;
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find((s) => s.codec_type === 'audio');
  if (video?.codec_name) info.videoCodec = video.codec_name;
  if (video?.profile) info.videoProfile = video.profile;
  if (video?.pix_fmt) info.pixFmt = video.pix_fmt;
  if (audio?.codec_name) info.audioCodec = audio.codec_name;
  const fps = parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate);
  if (fps) info.fps = fps;
  return info;
}

/** Container, codecs and duration via ffprobe, or null if the file cannot be read. */
export async function probeMedia(
  tools: FfmpegTools,
  input: string,
  fileName: string,
): Promise<ProbeInfo | null> {
  return tools.limiter.run(async () => {
    try {
      const stdout = await run(
        tools.ffprobePath,
        [
          '-v',
          'error',
          '-show_entries',
          'format=format_name,duration:stream=codec_type,codec_name,profile,pix_fmt,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic',
          '-of',
          'json',
          input,
        ],
        30_000,
      );
      return parseProbe(JSON.parse(stdout) as FfprobeJson, fileName);
    } catch (err) {
      // run() has already redacted the message (it can name the loopback proxy URL).
      console.warn(`probe failed for ${fileName}: ${(err as Error).message}`);
      return null;
    }
  });
}

/** What an LG webOS TV plays natively. */
const DIRECT_CONTAINERS = new Set(['mp4', 'm4v', 'mov', 'mkv']);
const DIRECT_VIDEO = new Set(['h264', 'hevc']);
const DIRECT_AUDIO = new Set(['aac', 'ac3', 'eac3', 'mp3']);
/** 8-bit 4:2:0 only for H.264 (LG decoders have no High 10 / 4:2:2 / 4:4:4). */
const H264_PIX_FMTS = new Set(['yuv420p', 'yuvj420p']);
/** HEVC Main and Main 10 (HDR10 sources), 4:2:0. */
const HEVC_PIX_FMTS = new Set(['yuv420p', 'yuvj420p', 'yuv420p10le']);
const HEVC_PROFILES = new Set(['Main', 'Main 10', 'Main Still Picture']);

/** Can the TV decode this video stream (codec + bit depth/chroma + profile)? */
export function videoIsDirect(
  info: Pick<ProbeInfo, 'videoCodec' | 'videoProfile' | 'pixFmt'>,
): boolean {
  if (info.videoCodec === 'h264') {
    if (info.pixFmt && !H264_PIX_FMTS.has(info.pixFmt)) return false;
    return !info.videoProfile || !/High (10|4:2:2|4:4:4)/.test(info.videoProfile);
  }
  if (info.videoCodec === 'hevc') {
    if (info.pixFmt && !HEVC_PIX_FMTS.has(info.pixFmt)) return false;
    return !info.videoProfile || HEVC_PROFILES.has(info.videoProfile);
  }
  return false;
}

/**
 * 'direct': 8-bit 4:2:0 H.264 or HEVC Main/Main 10 video with AAC/AC3/EAC3/MP3 audio (or no audio) in MP4/M4V/MOV/MKV;
 * the TV plays /stream. Anything else (or an unreadable probe): 'transcode'.
 */
export function playbackFor(info: ProbeInfo | null | undefined): Playback {
  if (!info?.container || !info.videoCodec) return 'transcode';
  if (!DIRECT_CONTAINERS.has(info.container)) return 'transcode';
  if (!DIRECT_VIDEO.has(info.videoCodec) || !videoIsDirect(info)) return 'transcode';
  if (info.audioCodec && !DIRECT_AUDIO.has(info.audioCodec)) return 'transcode';
  return 'direct';
}
