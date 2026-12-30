import type { SubtitleTrack } from '@orcflix/shared';
import { describe, expect, it } from 'vitest';
import {
  alignCues,
  defaultTrack,
  isSubtitlesOff,
  LIFTED_LINE,
  liftCues,
  liftsCuesWithCss,
  loadSubtitleChoice,
  MAX_OFF_ITEMS,
  saveSubtitleChoice,
  setSubtitlesOff,
  shiftWebVtt,
  srcLang,
} from './subtitles';

const track = (id: string, lang: string, label: string): SubtitleTrack => ({
  id,
  lang,
  label,
  format: 'srt',
  url: `/api/items/m/subtitles/${id}.vtt`,
});

const en = track('en', 'en', 'English');
const srForced = track('sr-forced', 'sr', 'Serbian (forced)');
const sr = track('sr', 'sr', 'Serbian');

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('subtitle choice', () => {
  it('turns a video’s subtitles on by themselves: its first full track', () => {
    expect(defaultTrack([en, sr], null)).toBe(en);
    expect(defaultTrack([srForced, sr], null)).toBe(sr);
    expect(defaultTrack([srForced], null)).toBe(srForced);
    expect(defaultTrack([], null)).toBeNull();
  });

  it('prefers the remembered language, full rather than forced', () => {
    expect(defaultTrack([en, srForced, sr], 'sr')).toBe(sr);
    expect(defaultTrack([en, srForced], 'sr')).toBe(srForced);
    expect(defaultTrack([en], 'sr')).toBe(en);
  });

  it('stays off in a video the viewer turned Off', () => {
    expect(defaultTrack([en, sr], 'sr', true)).toBeNull();
  });

  it('remembers the language across videos; old global "off" counts as none', () => {
    const storage = memoryStorage();
    expect(loadSubtitleChoice(storage)).toBeNull();
    saveSubtitleChoice('sr', storage);
    expect(loadSubtitleChoice(storage)).toBe('sr');
    storage.setItem('orcflix:subtitles', 'off');
    expect(loadSubtitleChoice(storage)).toBeNull();
  });

  it('remembers Off per video, newest kept when the list is full', () => {
    const storage = memoryStorage();
    expect(isSubtitlesOff('a', storage)).toBe(false);
    setSubtitlesOff('a', true, storage);
    setSubtitlesOff('b', true, storage);
    expect([isSubtitlesOff('a', storage), isSubtitlesOff('b', storage)]).toEqual([true, true]);
    setSubtitlesOff('a', false, storage);
    expect([isSubtitlesOff('a', storage), isSubtitlesOff('b', storage)]).toEqual([false, true]);
    for (let i = 0; i < MAX_OFF_ITEMS; i++) setSubtitlesOff(`x${i}`, true, storage);
    expect(isSubtitlesOff('b', storage)).toBe(false);
    expect(isSubtitlesOff(`x${MAX_OFF_ITEMS - 1}`, storage)).toBe(true);
    storage.setItem('orcflix:subtitles-off', '{broken');
    expect(isSubtitlesOff('b', storage)).toBe(false);
  });

  it('survives blocked storage', () => {
    const blocked = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadSubtitleChoice(blocked)).toBeNull();
    expect(() => saveSubtitleChoice('sr', blocked)).not.toThrow();
  });

  it('leaves srclang out for an unknown language', () => {
    expect(srcLang(sr)).toBe('sr');
    expect(srcLang(track('x', 'und', 'Default'))).toBeUndefined();
  });
});

function loadedTrack(times: [number, number][]) {
  const cues = times.map(([startTime, endTime]) => ({ startTime, endTime }));
  const element = {
    readyState: 2,
    track: { cues },
  } as unknown as HTMLTrackElement;
  const now = () => cues.map((cue) => [cue.startTime, cue.endTime]);
  return { element, now };
}

describe('alignCues', () => {
  it('moves cues onto a transcode’s clock and back as the start changes', () => {
    const { element, now } = loadedTrack([
      [1, 4],
      [60, 64],
      [130, 135],
    ]);
    alignCues(element, 0);
    expect(now()).toEqual([
      [1, 4],
      [60, 64],
      [130, 135],
    ]);
    alignCues(element, 100);
    expect(now()).toEqual([
      [-1, -1],
      [-1, -1],
      [30, 35],
    ]);
    alignCues(element, 62);
    expect(now()).toEqual([
      [-1, -1],
      [-2, 2],
      [68, 73],
    ]);
    alignCues(element, 0);
    expect(now()).toEqual([
      [1, 4],
      [60, 64],
      [130, 135],
    ]);
  });

  it('parks a cue that ends exactly where the stream starts', () => {
    const { element, now } = loadedTrack([[10, 14]]);
    alignCues(element, 14);
    expect(now()).toEqual([[-1, -1]]);
  });

  it('waits until the track has loaded', () => {
    const { element, now } = loadedTrack([[10, 14]]);
    Object.assign(element, { readyState: 1 });
    alignCues(element, 5);
    expect(now()).toEqual([[10, 14]]);
    Object.assign(element, { readyState: 2 });
    alignCues(element, 5);
    expect(now()).toEqual([[5, 9]]);
  });
});

describe('liftCues', () => {
  const cuesWithLine = () => [
    { line: 'auto' as number | 'auto' },
    { line: 'auto' as number | 'auto' },
  ];

  it('moves every cue above the controls and back', () => {
    const cues = cuesWithLine();
    const element = { readyState: 2, track: { cues } } as unknown as HTMLTrackElement;
    liftCues(element, true);
    expect(cues.map((c) => c.line)).toEqual([LIFTED_LINE, LIFTED_LINE]);
    liftCues(element, false);
    expect(cues.map((c) => c.line)).toEqual(['auto', 'auto']);
  });

  it('waits until the track has loaded', () => {
    const cues = cuesWithLine();
    liftCues({ readyState: 1, track: { cues } } as unknown as HTMLTrackElement, true);
    expect(cues.map((c) => c.line)).toEqual(['auto', 'auto']);
  });

  it('is only needed where the WebKit cue box can’t be moved with CSS', () => {
    const saved = globalThis.CSS;
    try {
      globalThis.CSS = { supports: () => true } as unknown as typeof CSS;
      expect(liftsCuesWithCss()).toBe(true);
      globalThis.CSS = { supports: () => false } as unknown as typeof CSS;
      expect(liftsCuesWithCss()).toBe(false);
      globalThis.CSS = undefined as unknown as typeof CSS;
      expect(liftsCuesWithCss()).toBe(false);
    } finally {
      globalThis.CSS = saved;
    }
  });
});

describe('shiftWebVtt', () => {
  const sample = [
    'WEBVTT',
    '',
    '1',
    '00:00:10.000 --> 00:00:14.000',
    'First line',
    '',
    '2',
    '00:01:58.500 --> 00:02:03.250 align:center',
    'Straddling resume point',
    '',
    '3',
    '00:02:10.000 --> 00:02:15.000',
    'After resume',
    'Second line',
    '',
  ].join('\n');

  it('returns the original VTT unchanged when offset is 0', () => {
    expect(shiftWebVtt(sample, 0)).toBe(sample);
  });

  it('omits cues that ended before offset, clamps straddling cues to 0, and shifts later cues', () => {
    const shifted = shiftWebVtt(sample, 120);
    expect(shifted).not.toContain('First line');
    expect(shifted).toContain(
      '00:00:00.000 --> 00:00:03.250 align:center\nStraddling resume point',
    );
    expect(shifted).toContain('00:00:10.000 --> 00:00:15.000\nAfter resume\nSecond line');
  });

  it('handles MM:SS.mmm timestamps, CRLF endings, and cues ending exactly at offset', () => {
    const crlf =
      'WEBVTT\r\n\r\n00:10.000 --> 00:14.000\r\nExact end\r\n\r\n00:20.000 --> 00:24.500\r\nKept\r\n';
    const shifted = shiftWebVtt(crlf, 14);
    expect(shifted).not.toContain('Exact end');
    expect(shifted).toContain('00:00:06.000 --> 00:00:10.500\nKept');
  });
});
