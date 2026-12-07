import { rename } from 'node:fs/promises';
import path from 'node:path';
import type { MediaSource } from './source.js';
import { decodeSubtitle } from './subtitles.js';

/**
 * Language detection for subtitle files whose name has no language tag ('Movie.srt'):
 * the script (Cyrillic letters that only one language uses) or, for Latin text, the
 * language whose most common words show up most. Serbian, Croatian and Bosnian are not
 * told apart reliably by this, so all three come out as Serbian ('sr').
 */

/** Bytes read from the start of a subtitle file: hundreds of lines of dialogue. */
export const DETECT_BYTES = 64 * 1024;

/** Most frequent short words per language (lowercase). Shared words count for each. */
const COMMON_WORDS: Record<string, string> = {
  en: "the you and to is it that what of in this me not have be are was for my your know on we he don't can all just with i'm it's no do",
  sr: 'je da se ne i u to sam na što šta sta su ti me mi li ga kako nije ali za od ovo sve će ću ce cu bi bio tako samo zašto zasto gde gdje ovde ovdje imam hajde jesi smo ste nisam možda mozda',
  de: 'ich und die der nicht das ist du es sie zu ein was wir mir mich den sind hast habe',
  fr: 'je de la le et les pas vous est que un une il ce tu qui suis mais pour',
  es: 'que de no la el es y en lo un por qué me se los esto está estás',
  it: 'che di non il la è e un per mi ti sono ho cosa ma questo',
  pt: 'que não de o a e é um você eu se para com isso está',
  nl: 'de het een en ik je niet is dat van wat zijn hij',
  pl: 'nie to się że jest co na ja tak mnie jak ale czy',
  hu: 'a az nem és hogy egy is ez van mi meg már csak',
  ro: 'și nu că este ce în pe la eu un să mai',
};

const WORDS = new Map<string, Set<string>>(
  Object.entries(COMMON_WORDS).map(([lang, words]) => [lang, new Set(words.split(' '))]),
);

/** Cyrillic letters only one language uses (Serbian: ђ ј љ њ ћ џ). */
const CYRILLIC_MARKS: Array<[RegExp, string]> = [
  [/[ђјљњћџЂЈЉЊЋЏ]/g, 'sr-Cyrl'],
  [/[ѓќѕЃЌЅ]/g, 'mk'],
  [/[ыэЫЭ]/g, 'ru'],
  [/[іїєІЇЄґҐ]/g, 'uk'],
];

/** The dialogue only: no WEBVTT header, cue numbers, timings or tags. */
function dialogue(text: string): string {
  return text
    .replace(/^\uFEFF?WEBVTT[^\n]*/, '')
    .replace(/^.*-->.*$/gm, '')
    .replace(/^\s*\d+\s*$/gm, '')
    .replace(/<[^>]*>|\{[^}]*\}/g, ' ');
}

/** 'sr', 'sr-Cyrl', 'en', ... or null when the text doesn't say clearly enough. */
export function detectLanguage(text: string): string | null {
  const body = dialogue(text);
  const cyrillic = body.match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
  const latin = body.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (cyrillic > latin) {
    let best: string | null = null;
    let bestCount = 0;
    for (const [re, lang] of CYRILLIC_MARKS) {
      const count = body.match(re)?.length ?? 0;
      if (count > bestCount) [best, bestCount] = [lang, count];
    }
    if (best) return bestCount >= 5 ? best : null;
    // No marks at all: Bulgarian (ъ is common there and rare elsewhere).
    return (body.match(/[ъЪ]/g)?.length ?? 0) >= 5 ? 'bg' : null;
  }
  const words = body.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (words.length < 50) return null;
  const scores = new Map<string, number>();
  for (const word of words) {
    for (const [lang, set] of WORDS) {
      if (set.has(word)) scores.set(lang, (scores.get(lang) ?? 0) + 1);
    }
  }
  const [first, second] = [...scores].sort((a, b) => b[1] - a[1]);
  if (!first) return null;
  const [lang, hits] = first;
  // Enough of the text is common words of one language, clearly more than of any other.
  if (hits < 20 || hits < words.length * 0.08) return null;
  if (second && hits < second[1] * 1.5) return null;
  return lang;
}

/** Bytes -> text for detection; a UTF-8 character cut off at the end is dropped. */
export function decodeHead(bytes: Uint8Array): string {
  for (let cut = 0; cut <= 3 && cut < bytes.length; cut++) {
    const head = bytes.subarray(0, bytes.length - cut);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(head);
    } catch {
      // try without the last byte(s), else fall back below
    }
  }
  return decodeSubtitle(bytes);
}

/** The first `n` bytes of a file, local or remote (one ranged read); null if unreadable. */
export async function readHead(
  source: MediaSource,
  ref: string,
  sizeBytes: number,
  n = DETECT_BYTES,
): Promise<Uint8Array | null> {
  const end = Math.min(n, sizeBytes) - 1;
  if (end < 0) return new Uint8Array();
  const blob = source.file(ref);
  if (blob) return new Uint8Array(await blob.slice(0, end + 1).arrayBuffer());
  const res = await source.openRange?.(ref, { start: 0, end }, AbortSignal.timeout(30_000));
  if (!res) return null;
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.subarray(0, end + 1);
}

/** Version of the detector: cached results from an older one are detected again. */
const DETECT_VERSION = 1;

/**
 * Detected languages by `<source>:<ref>@<version>` (null = no clear language), persisted in
 * DATA_DIR/subtitle-languages.json so each file is read once. Read failures aren't cached.
 */
export class SubtitleLanguages {
  private readonly cache = new Map<string, string | null>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private loaded: Promise<void> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private readonly file: string;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    dataDir: string,
    private readonly concurrency = 4,
  ) {
    this.file = path.join(dataDir, 'subtitle-languages.json');
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = (await Bun.file(this.file).json()) as { v?: number; langs?: unknown };
        if (raw.v !== DETECT_VERSION || !raw.langs || typeof raw.langs !== 'object') return;
        for (const [k, v] of Object.entries(raw.langs)) {
          if (v === null || typeof v === 'string') this.cache.set(k, v);
        }
      } catch {
        // no cache yet
      }
    })();
    return this.loaded;
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  cached(key: string): string | null | undefined {
    return this.cache.get(key);
  }

  /** The file's language, from the cache or by reading its head once. */
  async detect(key: string, read: () => Promise<Uint8Array | null>): Promise<string | null> {
    await this.load();
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    let job = this.pending.get(key);
    if (!job) {
      job = this.limited(async () => {
        const bytes = await read();
        if (!bytes) return null; // unreadable now: try again on the next scan
        const lang = detectLanguage(decodeHead(bytes));
        this.cache.set(key, lang);
        return lang;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, job);
    }
    return job;
  }

  /** Forget files that are gone or changed, then write the cache. */
  save(keep?: Set<string>): Promise<void> {
    if (keep) for (const k of this.cache.keys()) if (!keep.has(k)) this.cache.delete(k);
    this.saving = this.saving
      .then(async () => {
        const tmp = `${this.file}.${process.pid}.tmp`;
        await Bun.write(
          tmp,
          JSON.stringify({ v: DETECT_VERSION, langs: Object.fromEntries(this.cache) }),
        );
        await rename(tmp, this.file);
      })
      .catch((err) => console.error('saving subtitle languages failed', err));
    return this.saving;
  }

  private async limited<T>(job: () => Promise<T>): Promise<T> {
    while (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await job();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}
