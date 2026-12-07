import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { encodeCp1250 } from './dev/fake-media.js';
import {
  decodeHead,
  detectLanguage,
  readHead,
  SubtitleLanguages,
} from './media/subtitle-language.js';
import type { MediaSource } from './media/source.js';

/** An SRT with `lines` as consecutive cues, repeated until it has `times` cues. */
function srt(lines: string[], times = 4): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length * times; i++) {
    const s = 60 + i * 3;
    const t = (sec: number) =>
      `00:${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')},500`;
    out.push(`${i + 1}\r\n${t(s)} --> ${t(s + 2)}\r\n${lines[i % lines.length]}\r\n`);
  }
  return out.join('\r\n');
}

const SERBIAN = [
  'Gde si bio celu noć?',
  'Nisam znao da je to tvoja kuća.',
  '<i>Moj otac je bio farmer.</i>',
  'Šta ćeš da radiš sada?',
  'Ne znam, ali to nije važno.',
  'Hajde, idemo kući. Sve će biti u redu.',
  'Da li si siguran da je on tu?',
  'Ovo je samo početak, rekao sam ti.',
];
const CROATIAN = [
  'Gdje si bio cijelu noć?',
  'Nisam znao da je to tvoja kuća.',
  'Što ćeš sada raditi?',
  'Ne znam, ali to nije važno.',
  'Hajde, idemo kući. Sve će biti u redu.',
  'Jesi li siguran da je on ovdje?',
  'Ovo je samo početak, rekao sam ti.',
];
const CYRILLIC = [
  'Где си био целу ноћ?',
  'Нисам знао да је то твоја кућа.',
  'Шта ћеш да радиш сада?',
  'Не знам, али то није важно.',
  'Хајде, идемо кући. Све ће бити у реду.',
  'Љубав је све што нам треба.',
];
const ENGLISH = [
  'Where have you been all night?',
  "I didn't know that it was your house.",
  '<i>My father was a farmer.</i>',
  'What are you going to do now?',
  "I don't know, but it's not important.",
  'Come on, let us go home. It will be all right.',
  'Are you sure that he is in there?',
];
const GERMAN = [
  'Wo warst du die ganze Nacht?',
  'Ich wusste nicht, dass das dein Haus ist.',
  'Was wirst du jetzt tun?',
  'Ich weiß es nicht, aber das ist nicht wichtig.',
  'Komm, wir gehen nach Hause. Es wird alles gut.',
  'Bist du sicher, dass er da ist?',
];
const RUSSIAN = [
  'Где ты был всю ночь?',
  'Я не знал, что это твой дом.',
  'Что ты будешь делать теперь?',
  'Я не знаю, но это не важно.',
  'Ты уверен, что он здесь? Это был не ты.',
];

describe('subtitle language detection', () => {
  it('tells Serbian (Latin and Cyrillic), English, German and Russian apart', () => {
    expect(detectLanguage(srt(SERBIAN))).toBe('sr');
    expect(detectLanguage(srt(CYRILLIC))).toBe('sr-Cyrl');
    expect(detectLanguage(srt(ENGLISH))).toBe('en');
    expect(detectLanguage(srt(GERMAN))).toBe('de');
    expect(detectLanguage(srt(RUSSIAN))).toBe('ru');
  });

  it('counts Croatian as Serbian (not told apart reliably)', () => {
    expect(detectLanguage(srt(CROATIAN))).toBe('sr');
  });

  it('ignores cue numbers, timings and tags, and needs enough dialogue', () => {
    expect(detectLanguage(srt(['Da.'], 3))).toBeNull();
    expect(detectLanguage('WEBVTT\n\n00:01.000 --> 00:02.000\nPlain\n')).toBeNull();
    expect(detectLanguage(srt(['1234 ... !!!', '♪ ♪'], 40))).toBeNull();
    // A mix of two languages in equal parts says neither.
    expect(detectLanguage(srt([...SERBIAN, ...ENGLISH]))).toBeNull();
  });

  it('reads cp1250 Serbian and a UTF-8 head cut in the middle of a letter', () => {
    expect(detectLanguage(decodeHead(encodeCp1250(srt(SERBIAN))))).toBe('sr');
    const utf8 = new TextEncoder().encode(srt(SERBIAN) + 'Šta');
    const cut = utf8.subarray(0, utf8.length - 3); // 'Š' is 2 bytes: one is left over
    expect(decodeHead(cut)).toEndWith('\n');
    expect(detectLanguage(decodeHead(cut))).toBe('sr');
  });
});

describe('SubtitleLanguages cache', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'orcflix-langs-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads each file once, keeps the result across restarts, retries failed reads', async () => {
    let reads = 0;
    const read = (text: string | null) => async () => {
      reads++;
      return text === null ? null : new TextEncoder().encode(text);
    };
    const langs = new SubtitleLanguages(dir);
    const [a, b] = await Promise.all([
      langs.detect('local:a@1', read(srt(SERBIAN))),
      langs.detect('local:a@1', read(srt(SERBIAN))),
    ]);
    expect([a, b, reads]).toEqual(['sr', 'sr', 1]);
    expect(await langs.detect('local:short@1', read('Da.'))).toBeNull();
    expect(await langs.detect('local:gone@1', read(null))).toBeNull();
    expect(langs.has('local:gone@1')).toBe(false);
    await langs.save(new Set(['local:a@1', 'local:short@1']));

    const again = new SubtitleLanguages(dir);
    reads = 0;
    expect(await again.detect('local:a@1', read(srt(ENGLISH)))).toBe('sr');
    expect(await again.detect('local:short@1', read(srt(ENGLISH)))).toBeNull();
    expect(reads).toBe(0);
    // A new version of the file is read again.
    expect(await again.detect('local:a@2', read(srt(ENGLISH)))).toBe('en');
    expect(reads).toBe(1);
  });

  it('reads only the head of a remote file, with one ranged read', async () => {
    const ranges: unknown[] = [];
    const source = {
      file: () => null,
      openRange: async (_ref: string, range: unknown) => {
        ranges.push(range);
        return new Response('x'.repeat(100), { status: 206 });
      },
    } as unknown as MediaSource;
    const head = await readHead(source, 'r', 10_000_000, 64);
    expect(head?.length).toBe(64);
    expect(ranges).toEqual([{ start: 0, end: 63 }]);
    expect(await readHead(source, 'r', 0)).toEqual(new Uint8Array());
  });
});
