import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MediaItem } from '@orcflix/shared';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { buildApp, type OrcflixApp } from './app.js';
import { loadConfig } from './config.js';
import { parseFrameRate, parseProbe } from './media/probe.js';
import {
  DEV_SUBTITLES,
  encodeCp1250,
  writeFakeLibrary,
  writeFakeSubtitle,
} from './dev/fake-media.js';
import {
  decodeSubtitle,
  assignSidecars,
  convertSubtitle,
  findSidecars,
  isMicroDvd,
  microDvdToVtt,
  legacyEncoding,
  matchSidecar,
  normalizeLanguage,
  srtToVtt,
  subtitleFiles,
  toWebVtt,
} from './media/subtitles.js';

describe('sidecar matching', () => {
  it('matches by base name with an optional language, case-insensitive extension', () => {
    expect(matchSidecar('Movie.mkv', 'Movie.srt')).toMatchObject({
      lang: 'und',
      label: 'Default',
      format: 'srt',
    });
    expect(matchSidecar('Movie.mkv', 'Movie.en.srt')).toMatchObject({
      lang: 'en',
      label: 'English',
    });
    expect(matchSidecar('Movie.mkv', 'Movie.sr.SRT')).toMatchObject({
      lang: 'sr',
      label: 'Serbian',
      format: 'srt',
    });
    expect(matchSidecar('Movie.mkv', 'movie.ENG.VTT')).toMatchObject({
      lang: 'en',
      format: 'vtt',
    });
    expect(matchSidecar('The.Movie.2024.mp4', 'The.Movie.2024.srp.srt')?.lang).toBe('sr');
  });

  it('does not match other videos or other files', () => {
    expect(matchSidecar('Movie.mkv', 'Movie2.srt')).toBeNull();
    expect(matchSidecar('Movie.mkv', 'Other.en.srt')).toBeNull();
    expect(matchSidecar('Movie.mkv', 'Movie.en.txt')).toBeNull();
    expect(matchSidecar('Movie.mkv', 'Movie.mkv')).toBeNull();
    // On its own, an unknown dotted tag is kept raw (assignSidecars resolves clashes).
    expect(matchSidecar('The.mkv', 'The.Movie.srt')).toMatchObject({ lang: 'Movie' });
  });

  it('parses flags and unknown tags', () => {
    expect(matchSidecar('M.mp4', 'M.sr.forced.srt')).toMatchObject({
      lang: 'sr',
      label: 'Serbian (forced)',
    });
    expect(matchSidecar('M.mp4', 'M.en.sdh.srt')?.label).toBe('English (SDH)');
    expect(matchSidecar('M.mp4', 'M.forced.srt')).toMatchObject({
      lang: 'und',
      label: 'Default (forced)',
    });
    expect(matchSidecar('M.mp4', 'M.director.srt')).toMatchObject({
      lang: 'director',
      label: 'director',
    });
    expect(matchSidecar('M.mp4', 'M.sr-Latn.srt')).toMatchObject({
      lang: 'sr',
      label: 'Serbian (Latin)',
    });
  });

  it('gives each sidecar to the most specific video in the folder', () => {
    const map = assignSidecars(
      ['Movie.mkv', 'Movie.Part2.mkv', 'Clip.mp4'],
      ['Movie.en.srt', 'Movie.Part2.srt', 'Movie.Part2.sr.srt', 'Stray.srt'],
    );
    expect(map.get('Movie.mkv')).toEqual(['Movie.en.srt']);
    expect(map.get('Movie.Part2.mkv')).toEqual(['Movie.Part2.srt', 'Movie.Part2.sr.srt']);
    expect(map.has('Clip.mp4')).toBe(false);
  });

  it('lists matches with stable ids, languages before Default', () => {
    const subs = findSidecars('Movie.mkv', [
      'Movie.srt',
      'Movie.sr.srt',
      'Movie.en.srt',
      'Other.srt',
    ]);
    expect(subs.map((s) => s.label)).toEqual(['English', 'Serbian', 'Default']);
    expect(subs[0].id).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(findSidecars('Movie.mkv', ['Movie.en.srt'])[0].id).toBe(subs[0].id);
  });
});

describe('language codes', () => {
  it('normalizes 2- and 3-letter codes and names', () => {
    expect(normalizeLanguage('en')).toEqual({ code: 'en', label: 'English' });
    expect(normalizeLanguage('ENG')).toEqual({ code: 'en', label: 'English' });
    expect(normalizeLanguage('srp')).toEqual({ code: 'sr', label: 'Serbian' });
    expect(normalizeLanguage('scc')?.code).toBe('sr');
    expect(normalizeLanguage('hrv')).toEqual({ code: 'hr', label: 'Croatian' });
    expect(normalizeLanguage('ger')?.code).toBe('de');
    expect(normalizeLanguage('Srpski')?.code).toBe('sr');
    expect(normalizeLanguage('xx')).toBeNull();
    expect(normalizeLanguage('director')).toBeNull();
  });
});

describe('SRT -> WebVTT', () => {
  it('adds the header, uses "." millis, CRLF -> LF, strips the BOM', () => {
    const srt =
      '\uFEFF1\r\n00:00:01,000 --> 00:00:04,500\r\nHello\r\n\r\n2\r\n00:01:05,250 --> 00:01:07,000\r\nWorld\r\n';
    expect(srtToVtt(srt)).toBe(
      'WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.500\nHello\n\n2\n00:01:05.250 --> 00:01:07.000\nWorld\n',
    );
  });

  it('fixes short hours/millis, drops coordinates, ASS and <font> tags, keeps <i>', () => {
    const srt =
      '1\n0:00:01,5 --> 0:00:02,25 X1:10 X2:20\n{\\an8}<font color="red"><i>Hi</i></font>\n\n\n\n2\n00:00:03,000 --> 00:00:04,000\nBye\n';
    expect(srtToVtt(srt)).toBe(
      'WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.250\n<i>Hi</i>\n\n2\n00:00:03.000 --> 00:00:04.000\nBye\n',
    );
  });

  it('passes WebVTT through (BOM and CRLF normalized)', () => {
    const vtt = '\uFEFFWEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nHi\r\n';
    expect(toWebVtt(new TextEncoder().encode(vtt), 'vtt')).toBe(
      'WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n',
    );
  });
});

describe('MicroDVD -> WebVTT', () => {
  const sample = '{25}{100}Hello|{y:i}second line\r\n{250}{300}{Y:b}Both|lines\r\n';

  it('is told by content, not by SRT/VTT text', () => {
    expect(isMicroDvd(sample)).toBe(true);
    expect(isMicroDvd('\uFEFF{1}{1}23.976\n{10}{20}Hi\n')).toBe(true);
    expect(isMicroDvd('1\n00:00:01,000 --> 00:00:02,000\n{10}{20}Hi\n')).toBe(false);
    expect(isMicroDvd('just some text\nmore text\n')).toBe(false);
    expect(isMicroDvd('')).toBe(false);
  });

  it('times cues at the video frame rate, | is a line break, {y:i}/{Y:b} map to tags', () => {
    const r = microDvdToVtt(sample, 25);
    expect(r.fps).toEqual({ value: 25, from: 'video' });
    expect(r.cues).toBe(2);
    expect(r.vtt).toBe(
      'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello\n<i>second line</i>\n\n' +
        '00:00:10.000 --> 00:00:12.000\n<b>Both</b>\n<b>lines</b>\n',
    );
  });

  it('falls back to 23.976 without a video rate or header', () => {
    const r = microDvdToVtt('{23976}{47952}One minute in', undefined);
    expect(r.fps).toEqual({ value: 23.976, from: 'default' });
    expect(r.vtt).toContain('00:16:40.000 --> 00:33:20.000\nOne minute in');
    expect(microDvdToVtt('{24}{48}Hi').vtt).toContain('00:00:01.001 --> 00:00:02.002');
  });

  it('uses the {1}{1}<fps> header (not shown as a cue) unless the video rate is known', () => {
    const text = '{1}{1}25.000\n{50}{75}Two seconds\n';
    const fromHeader = microDvdToVtt(text);
    expect(fromHeader.fps).toEqual({ value: 25, from: 'header' });
    expect(fromHeader.cues).toBe(1);
    expect(fromHeader.vtt).toBe('WEBVTT\n\n00:00:02.000 --> 00:00:03.000\nTwo seconds\n');
    expect(microDvdToVtt(text, 50).vtt).toContain('00:00:01.000 --> 00:00:01.500');
  });

  it('drops other control codes, escapes <, italicizes a leading /, fills an open end', () => {
    const r = microDvdToVtt('{0}{}{c:$0000FF}{f:Arial}a < b|/aside\n{48}{72}next', 24);
    expect(r.vtt).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\na &lt; b\n<i>aside</i>\n\n' +
        '00:00:02.000 --> 00:00:03.000\nnext\n',
    );
  });

  it('converts MicroDVD in .srt and .sub files, cp1250 decoded; SRT and VTT unchanged', async () => {
    const bytes = encodeCp1250('{1}{1}25\r\n{25}{50}Šta ćeš?|Đavo!\r\n');
    for (const format of ['srt', 'sub'] as const) {
      const r = await convertSubtitle(bytes, format, { lang: 'sr' });
      expect(r.source).toBe('microdvd');
      expect(r.vtt).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nŠta ćeš?\nĐavo!\n');
    }
    // The video's rate is only looked up for MicroDVD.
    let asked = 0;
    const videoFps = async () => (asked++, 50);
    const srt = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nHi\n');
    expect(await convertSubtitle(srt, 'srt', { videoFps })).toMatchObject({
      cues: 1,
      source: 'srt',
    });
    expect(asked).toBe(0);
    expect((await convertSubtitle(bytes, 'srt', { videoFps })).vtt).toContain('00:00:00.500');
    expect(asked).toBe(1);
  });

  it('counts zero cues for unparseable text and binary VobSub', async () => {
    const junk = await convertSubtitle(new TextEncoder().encode('nothing here\n'), 'srt');
    expect(junk).toMatchObject({ cues: 0, vtt: 'WEBVTT\n' });
    const vob = await convertSubtitle(new Uint8Array([0, 0, 1, 0xba, 0x44, 0, 4]), 'sub');
    expect(vob).toMatchObject({ cues: 0, source: 'binary' });
  });

  it('reads the video frame rate from ffprobe', () => {
    expect(parseFrameRate('24000/1001')).toBe(23.976);
    expect(parseFrameRate('25/1')).toBe(25);
    expect(parseFrameRate('0/0')).toBeUndefined();
    const json = {
      streams: [{ codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '30000/1001' }],
    };
    expect(parseProbe(json, 'a.mkv').fps).toBe(29.97);
  });

  it('lists .sub files as subtitles, except VobSub ones next to an .idx', () => {
    const names = ['Movie.mkv', 'Movie.sr.sub', 'Vob.sub', 'Vob.idx', 'Movie.en.SRT', 'notes.txt'];
    expect(subtitleFiles(names.map((name) => ({ name }))).map((f) => f.name)).toEqual([
      'Movie.sr.sub',
      'Movie.en.SRT',
    ]);
    expect(matchSidecar('Movie.mkv', 'Movie.sr.sub')).toMatchObject({ format: 'sub', lang: 'sr' });
  });
});

describe('encodings', () => {
  const serbian = 'Šašavi žuti đavo, čuješ li ćup? ČĆŠŽĐ';

  it('reads UTF-8 (with or without BOM) and UTF-16 with a BOM', () => {
    expect(decodeSubtitle(new TextEncoder().encode('\uFEFF' + serbian))).toBe(serbian);
    expect(decodeSubtitle(new TextEncoder().encode(serbian))).toBe(serbian);
    const utf16 = new Uint8Array([0xff, 0xfe, ...new Uint8Array(Buffer.from(serbian, 'utf16le'))]);
    expect(decodeSubtitle(utf16)).toBe(serbian);
  });

  it('reads Windows-1250 Serbian, with or without a language hint', () => {
    const bytes = encodeCp1250(serbian);
    expect(decodeSubtitle(bytes, 'sr')).toBe(serbian);
    expect(decodeSubtitle(bytes)).toBe(serbian);
    expect(decodeSubtitle(bytes, 'und')).toBe(serbian);
  });

  it('reads Windows-1252 Western text', () => {
    const french = 'Très bien, garçon. À bientôt! Ça coûte 5€.';
    const bytes = Uint8Array.from(Buffer.from(french, 'latin1'));
    bytes[bytes.length - 2] = 0x80; // '€' in cp1252
    expect(legacyEncoding(bytes)).toBe('windows-1252');
    expect(decodeSubtitle(bytes)).toBe(french);
    expect(decodeSubtitle(bytes, 'fr')).toBe(french);
  });
});

describe('GET /api/items/:id/subtitles/:id.vtt', () => {
  let root: string;
  let app: OrcflixApp;
  let movie: MediaItem;
  let other: MediaItem;
  let dubbed: MediaItem;
  let pebble: MediaItem;
  let blank: MediaItem;
  const req = (url: string, init?: RequestInit) => app.app.request(url, init);

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'orcflix-subs-'));
    const media = path.join(root, 'media');
    await writeFakeLibrary(
      media,
      [
        {
          rel: 'Movies/Big_Orc_Adventure.2024.mp4',
          kind: 'video',
          pattern: 'testsrc',
          seconds: 1,
          ageDays: 1,
        },
        { rel: 'Movies/Other.mp4', kind: 'video', pattern: 'testsrc', seconds: 1, ageDays: 2 },
        { rel: 'Movies/Dubbed.mp4', kind: 'video', pattern: 'testsrc', seconds: 1, ageDays: 3 },
        { rel: 'Movies/Pebble.mp4', kind: 'video', pattern: 'testsrc', seconds: 1, ageDays: 4 },
        { rel: 'Movies/Blank.mp4', kind: 'video', pattern: 'testsrc', seconds: 1, ageDays: 5 },
      ],
      { width: 64, height: 36 },
    );
    for (const sub of DEV_SUBTITLES) await writeFakeSubtitle(media, sub);
    await Bun.write(
      path.join(media, 'Movies', 'Big_Orc_Adventure.2024.VTT'),
      'WEBVTT\n\n00:01.000 --> 00:02.000\nPlain\n',
    );
    // No language in the name: detected from the (cp1250 Serbian) text.
    const cues = Array.from(
      { length: 40 },
      (_, i) =>
        `${i + 1}\r\n00:00:${String(i + 10).padStart(2, '0')},000 --> 00:00:${String(i + 10).padStart(2, '0')},900\r\n` +
        ['Šta ćeš da radiš sada?', 'Ne znam, ali to nije važno.', 'Gde si bio, đavole?'][i % 3],
    );
    await Bun.write(path.join(media, 'Movies', 'Dubbed.srt'), encodeCp1250(cues.join('\r\n\r\n')));
    // MicroDVD in a .srt (cp1250, a 25 fps header the 24 fps video overrides) and a .sub,
    // a VobSub pair (not a subtitle) and a .srt with no cues at all.
    await Bun.write(
      path.join(media, 'Movies', 'Pebble.sr.srt'),
      encodeCp1250('{1}{1}25\r\n{48}{96}Gde je Pebble?|{y:i}Ćao!\r\n'),
    );
    await Bun.write(path.join(media, 'Movies', 'Pebble.en.sub'), '{24}{72}Just keep digging\n');
    await Bun.write(path.join(media, 'Movies', 'Pebble.de.sub'), new Uint8Array([0, 0, 1, 0xba]));
    await Bun.write(path.join(media, 'Movies', 'Pebble.de.idx'), '# VobSub index file, v7\n');
    await Bun.write(path.join(media, 'Movies', 'Blank.en.srt'), 'not a subtitle\n');
    app = buildApp(loadConfig({ MEDIA_ROOT: media, DATA_DIR: path.join(root, 'data') }), {
      overrides: {},
    });
    const items = (await (await req('/api/categories/movies/items')).json()) as MediaItem[];
    movie = items.find((i) => i.title.startsWith('Big'))!;
    other = items.find((i) => i.title === 'Other')!;
    dubbed = items.find((i) => i.title === 'Dubbed')!;
    pebble = items.find((i) => i.title === 'Pebble')!;
    blank = items.find((i) => i.title === 'Blank')!;
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists the sidecars on the item (detail and list), none for other videos', async () => {
    const detail = (await (await req(`/api/items/${movie.id}`)).json()) as MediaItem;
    expect(detail.subtitles?.map((s) => [s.lang, s.label, s.format])).toEqual([
      ['en', 'English', 'srt'],
      ['sr', 'Serbian', 'srt'],
      ['und', 'Default', 'vtt'],
    ]);
    for (const s of detail.subtitles!) {
      expect(s.url).toBe(`/api/items/${movie.id}/subtitles/${s.id}.vtt`);
    }
    expect(detail).toEqual(movie);
    expect(other.subtitles).toEqual([]);
  });

  it('serves the cp1250 Serbian SRT as UTF-8 WebVTT', async () => {
    const sr = movie.subtitles!.find((s) => s.lang === 'sr')!;
    const res = await req(sr.url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(res.headers.get('cache-control')).toContain('max-age');
    const text = await res.text();
    expect(text.startsWith('WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nOrci kreću u zoru.')).toBe(
      true,
    );
    expect(text).toContain('Šašavi žuti đavo! ČĆŠŽĐ čćšžđ');
    expect(text).not.toContain('\r');

    const etag = res.headers.get('etag')!;
    const again = await req(sr.url, { headers: { 'if-none-match': etag } });
    expect(again.status).toBe(304);
  });

  it('serves the English SRT (BOM, tags) and the plain VTT', async () => {
    const en = movie.subtitles!.find((s) => s.lang === 'en')!;
    const text = await (await req(en.url)).text();
    expect(text).toContain('<i>Somewhere in the mountains...</i>');
    expect(text).toContain('\nFor the clan!\n');
    expect(text.charCodeAt(0)).toBe('W'.charCodeAt(0));
    const vtt = movie.subtitles!.find((s) => s.format === 'vtt')!;
    expect(await (await req(vtt.url)).text()).toContain('Plain');
  });

  it('404s for unknown ids, wrong extension and another item', async () => {
    const sr = movie.subtitles!.find((s) => s.lang === 'sr')!;
    expect((await req(`/api/items/${movie.id}/subtitles/nope.vtt`)).status).toBe(404);
    expect((await req(`/api/items/${movie.id}/subtitles/${sr.id}.srt`)).status).toBe(404);
    expect((await req(`/api/items/${movie.id}/subtitles/${sr.id}`)).status).toBe(404);
    expect((await req(`/api/items/${other.id}/subtitles/${sr.id}.vtt`)).status).toBe(404);
  });

  it('labels an untagged subtitle with the language of its text, and caches that', async () => {
    expect(dubbed.subtitles?.map((s) => [s.lang, s.label])).toEqual([['sr', 'Serbian']]);
    const text = await (await req(dubbed.subtitles![0].url)).text();
    expect(text).toContain('Šta ćeš da radiš sada?');
    expect(text).toContain('Gde si bio, đavole?');
    const cache = (await Bun.file(path.join(root, 'data', 'subtitle-languages.json')).json()) as {
      langs: Record<string, string | null>;
    };
    expect(Object.values(cache.langs).sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      null, // the one-line plain VTT says too little
      'sr',
    ]);
  });

  it('serves MicroDVD .srt and .sub at the video frame rate; VobSub is not listed', async () => {
    expect(pebble.subtitles?.map((s) => [s.lang, s.format])).toEqual([
      ['en', 'sub'],
      ['sr', 'srt'],
    ]);
    const [en, sr] = pebble.subtitles!;
    expect(await (await req(sr.url)).text()).toBe(
      'WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nGde je Pebble?\n<i>Ćao!</i>\n',
    );
    expect(await (await req(en.url)).text()).toBe(
      'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nJust keep digging\n',
    );
  });

  it('warns once (item and file name, no contents) when a subtitle has no cues', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const url = blank.subtitles![0].url;
      const res = await req(url);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('WEBVTT\n');
      await req(url);
      const ours = warn.mock.calls.filter((c) => String(c[0]).includes('Blank.en.srt'));
      expect(ours).toHaveLength(1);
      expect(String(ours[0][0])).toContain(blank.id);
      expect(String(ours[0][0])).not.toContain('not a subtitle');
    } finally {
      warn.mockRestore();
    }
  });
});
