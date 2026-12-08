import { mkdir, utimes } from 'node:fs/promises';
import path from 'node:path';
import { run } from '../media/ffmpeg.js';

export interface FakeFile {
  /** Path relative to the library root. */
  rel: string;
  kind: 'video' | 'photo';
  /** lavfi source, e.g. 'testsrc', 'smptebars', 'mandelbrot', or with options 'color=c=red'. */
  pattern: string;
  /** Size of this file (default: the size passed to writeFakeFile, else 1280x720). */
  size?: { width: number; height: number };
  /** Extra filter applied to the pattern (e.g. drawtext for a poster title). */
  vf?: string;
  seconds?: number;
  /** Fade in from black (exercises black-frame skipping). */
  fadeIn?: boolean;
  /** Days before now for the file's mtime (controls "newest first"). */
  ageDays: number;
}

/** A tall movie poster: a gradient with the title on it. */
function poster(title: string, c0: string, c1: string): Pick<FakeFile, 'pattern' | 'size' | 'vf'> {
  const text = title.replace(/[':\\]/g, '');
  return {
    pattern: `gradients=c0=${c0}:c1=${c1}:x0=0:y0=0:x1=400:y1=600`,
    size: { width: 400, height: 600 },
    vf:
      `drawtext=font=Sans:text='${text}':fontcolor=white:fontsize=44:` +
      `x=(w-text_w)/2:y=h*0.72:shadowcolor=black@0.6:shadowx=2:shadowy=2`,
  };
}

/** Short episodes of one series (12 s each, so the next-episode prompt comes quickly). */
function episodes(dir: string, pattern: string, ageDays: number, names: string[]): FakeFile[] {
  return names.map((name) => ({
    rel: `${dir}/${name}`,
    kind: 'video',
    pattern,
    seconds: 12,
    ageDays,
  }));
}

/**
 * The dev library, laid out like the real one: each folder under the root is a category;
 * a movie is a loose file or a folder with one video, its poster image and subtitles.
 */
export const DEV_LIBRARY: FakeFile[] = [
  {
    rel: 'Movies/Big_Orc_Adventure.2024.mp4',
    kind: 'video',
    pattern: 'testsrc',
    seconds: 20,
    fadeIn: true,
    ageDays: 3,
  },
  {
    rel: 'Movies/The.Chieftain.Returns.mkv',
    kind: 'video',
    pattern: 'testsrc2',
    seconds: 15,
    ageDays: 10,
  },
  {
    rel: 'Movies/Night of the Goblins/Night_of_the_Goblins.mov',
    kind: 'video',
    pattern: 'smptehdbars',
    seconds: 12,
    ageDays: 40,
  },
  {
    rel: 'Movies/Night of the Goblins/poster.jpg',
    kind: 'photo',
    ...poster('Night of the Goblins', '0x1b2a49', '0x6a1b9a'),
    ageDays: 40,
  },
  {
    // MPEG-4 Part 2 + MP3 in AVI: not playable on the TV, exercises the transcode path.
    rel: 'Movies/Old_Orc_Tapes.avi',
    kind: 'video',
    pattern: 'testsrc',
    seconds: 15,
    ageDays: 15,
  },
  // A stray image in a movie category: never an item.
  { rel: 'Movies/scale.jpg', kind: 'photo', pattern: 'mandelbrot', ageDays: 50 },
  {
    rel: 'Shows/Orc Life/Orc_Life_S01E01.mp4',
    kind: 'video',
    pattern: 'smptebars',
    seconds: 12,
    ageDays: 5,
  },
  {
    rel: 'Shows/Orc Life/Orc_Life_S01E02.mp4',
    kind: 'video',
    pattern: 'smptebars',
    seconds: 12,
    ageDays: 4,
  },
  {
    rel: 'Cartoons/Pirate Cove/Pirate.Cove.1953.mp4',
    kind: 'video',
    pattern: 'rgbtestsrc',
    seconds: 10,
    ageDays: 1,
  },
  {
    rel: 'Cartoons/Pirate Cove/poster.jpg',
    kind: 'photo',
    ...poster('Pirate Cove', '0x0b6e4f', '0xf2c14e'),
    ageDays: 1,
  },
  {
    rel: 'Cartoons/Bog and Friends/Bog.and.Friends.webm',
    kind: 'video',
    pattern: 'mandelbrot',
    seconds: 8,
    ageDays: 2,
  },
  {
    rel: 'Cartoons/Bog and Friends/cover.png',
    kind: 'photo',
    ...poster('Bog and Friends', '0x7b2d26', '0xf08a4b'),
    ageDays: 2,
  },
  {
    rel: 'Cartoons/Tiny_Trolls.m4v',
    kind: 'video',
    pattern: 'rgbtestsrc',
    seconds: 8,
    ageDays: 20,
  },
  // Series, one per naming style: season folders with S01E01 names, 1x02 names, leading
  // numbers ('001 - Epizoda 1 - Title') and volumes. Each has a tall poster.jpg.
  ...episodes('Cartoons/Iron Tusk', 'smptehdbars', 7, [
    'Season 1/Iron.Tusk.S01E01.The.Beginning.720p.mp4',
    'Season 1/Iron.Tusk.S01E02.The.Princess.mp4',
    'Season 1/Iron.Tusk.S01E03.mp4',
    'Season 2/Iron Tusk - S02E01 - Tusk Returns.mp4',
    'Season 2/Iron Tusk - S02E02 - The Toad Warrior.mp4',
  ]),
  {
    rel: 'Cartoons/Iron Tusk/poster.jpg',
    kind: 'photo',
    ...poster('Iron Tusk', '0x8b0000', '0x1a1a1a'),
    ageDays: 7,
  },
  ...episodes('Cartoons/Orkova Basta', 'testsrc2', 9, [
    '001 - Epizoda 1 - Tajna Baste.mp4',
    '002 - Epizoda 2 - Ork Brko.mp4',
    '003 - Epizoda 3.mp4',
  ]),
  {
    rel: 'Cartoons/Orkova Basta/poster.jpg',
    kind: 'photo',
    ...poster('Orkova Basta', '0xff8c00', '0x1e3a8a'),
    ageDays: 9,
  },
  ...episodes('Cartoons/Ogg and Bog', 'rgbtestsrc', 11, [
    'Ogg and Bog Vol 1.mp4',
    'Ogg and Bog Vol 2.mp4',
  ]),
  {
    rel: 'Cartoons/Ogg and Bog/poster.jpg',
    kind: 'photo',
    ...poster('Ogg and Bog', '0x14532d', '0xa3e635'),
    ageDays: 11,
  },
  ...episodes('Shows/Goblin Kitchen', 'smptebars', 6, [
    'Goblin Kitchen 1x01 Soup.mp4',
    'Goblin Kitchen 1x02 Stew.mp4',
    'Goblin Kitchen 2x01 Feast.mp4',
  ]),
  {
    rel: 'Shows/Goblin Kitchen/poster.jpg',
    kind: 'photo',
    ...poster('Goblin Kitchen', '0x4a044e', '0xf472b6'),
    ageDays: 6,
  },
  {
    rel: 'GoProVideos/GOPR0001.MP4',
    kind: 'video',
    pattern: 'testsrc2',
    seconds: 30,
    fadeIn: true,
    ageDays: 1,
  },
  {
    rel: 'GoProVideos/2024 Hike/GX010042.MP4',
    kind: 'video',
    pattern: 'testsrc',
    seconds: 25,
    ageDays: 60,
  },
  {
    rel: 'GoProVideos/2024 Hike/GX010043.MP4',
    kind: 'video',
    pattern: 'smptebars',
    seconds: 10,
    ageDays: 60,
  },
  { rel: 'GoProVideos/2024 Hike/Summit.jpg', kind: 'photo', pattern: 'mandelbrot', ageDays: 60 },
  // Old phone and camcorder clips (H.263/AMR, MPEG-1/2 + MP2): always transcoded.
  {
    rel: 'Home Videos/Phone_Clip_2006.3gp',
    kind: 'video',
    pattern: 'testsrc2',
    seconds: 8,
    ageDays: 90,
  },
  {
    rel: 'Home Videos/Camcorder_Tape_2003.mpg',
    kind: 'video',
    pattern: 'smptebars',
    seconds: 8,
    ageDays: 120,
  },
  {
    rel: 'Home Videos/Birthday_Party.mpeg',
    kind: 'video',
    pattern: 'testsrc',
    seconds: 8,
    ageDays: 100,
  },
  { rel: 'Photos/Sunset_at_the_Lake.jpg', kind: 'photo', pattern: 'testsrc2', ageDays: 6 },
  { rel: 'Photos/Orc_Portrait.png', kind: 'photo', pattern: 'smptebars', ageDays: 8 },
  { rel: 'Photos/2024/Mountain.Lake.jpeg', kind: 'photo', pattern: 'mandelbrot', ageDays: 30 },
];

function codecArgs(ext: string): string[] {
  switch (ext) {
    case 'webm':
      return [
        '-c:v',
        'libvpx-vp9',
        '-deadline',
        'realtime',
        '-cpu-used',
        '8',
        '-b:v',
        '300k',
        '-c:a',
        'libopus',
      ];
    case 'avi':
      return ['-c:v', 'mpeg4', '-q:v', '8', '-c:a', 'mp3'];
    case '3gp':
      // An old phone clip: H.263 (QCIF, one of its few allowed sizes) with AMR-NB audio.
      return [
        ...['-c:v', 'h263', '-s', '176x144', '-r', '15', '-q:v', '8'],
        ...['-c:a', 'libopencore_amrnb', '-ar', '8000', '-ac', '1', '-b:a', '12.2k'],
      ];
    case 'mpg':
      // A camera/VCD-era MPEG-1 program stream with MP2 audio.
      return ['-c:v', 'mpeg1video', '-q:v', '6', '-c:a', 'mp2', '-b:a', '128k'];
    case 'mpeg':
      // MPEG-2 video with MP2 audio in a DVD-style program stream.
      return ['-c:v', 'mpeg2video', '-q:v', '6', '-c:a', 'mp2', '-b:a', '128k', '-f', 'vob'];
    default:
      return [
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '30',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
      ];
  }
}

export async function writeFakeFile(
  root: string,
  file: FakeFile,
  opts: { ffmpegPath?: string; width?: number; height?: number } = {},
): Promise<string> {
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg';
  const width = file.size?.width ?? opts.width ?? 1280;
  const height = file.size?.height ?? opts.height ?? 720;
  const out = path.join(root, file.rel);
  await mkdir(path.dirname(out), { recursive: true });
  const ext = path.extname(out).slice(1).toLowerCase();
  const base = ['-hide_banner', '-loglevel', 'error', '-y'];
  const sep = file.pattern.includes('=') ? ':' : '=';
  const video = `${file.pattern}${sep}size=${width}x${height}:rate=24`;

  if (file.kind === 'photo') {
    const vf = file.vf ? ['-vf', file.vf] : [];
    const args = [...base, '-f', 'lavfi', '-i', video, '-frames:v', '1', '-update', '1'];
    try {
      await run(ffmpeg, [...args, ...vf, out]);
    } catch (err) {
      if (!vf.length) throw err;
      await run(ffmpeg, [...args, out]); // no drawtext/fonts in this ffmpeg: no title
    }
  } else {
    const seconds = file.seconds ?? 2;
    const vf = file.fadeIn ? ['-vf', `fade=in:st=0:d=${Math.min(3, seconds / 3)}`] : [];
    await run(ffmpeg, [
      ...base,
      '-f',
      'lavfi',
      '-i',
      video,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${seconds}`,
      ...vf,
      ...codecArgs(ext),
      '-t',
      String(seconds),
      out,
    ]);
  }
  const when = new Date(Date.now() - file.ageDays * 86_400_000);
  await utimes(out, when, when);
  return out;
}

export async function writeFakeLibrary(
  root: string,
  files: FakeFile[] = DEV_LIBRARY,
  opts: { ffmpegPath?: string; width?: number; height?: number } = {},
): Promise<string[]> {
  return Promise.all(files.map((f) => writeFakeFile(root, f, opts)));
}

/** A sidecar subtitle for the dev library. */
export interface FakeSubtitle {
  /** Path relative to the library root, next to its video. */
  rel: string;
  encoding: 'utf-8' | 'windows-1250';
  /** CRLF line endings, as many Windows-made SRTs have. */
  crlf?: boolean;
  /** Prefix a UTF-8 BOM. */
  bom?: boolean;
  cues: Array<{ from: number; to: number; text: string }>;
}

export const DEV_SUBTITLES: FakeSubtitle[] = [
  {
    rel: 'Movies/Big_Orc_Adventure.2024.en.srt',
    encoding: 'utf-8',
    bom: true,
    cues: [
      { from: 1, to: 4, text: 'The orcs march at dawn.' },
      { from: 5, to: 9, text: '<i>Somewhere in the mountains...</i>' },
      { from: 10, to: 14, text: 'Is that a goblin?\nNo, just a very small orc.' },
      { from: 15, to: 19, text: '{\\an8}For the clan!' },
    ],
  },
  {
    // Serbian Latin in Windows-1250 with CRLF: how most Serbian SRTs in the wild look.
    rel: 'Movies/Big_Orc_Adventure.2024.sr.srt',
    encoding: 'windows-1250',
    crlf: true,
    cues: [
      { from: 1, to: 4, text: 'Orci kreću u zoru.' },
      { from: 5, to: 9, text: '<i>Negde u planinama...</i>' },
      { from: 10, to: 14, text: 'Da li je to goblin?\nNe, samo jako mali ork. Čuješ li ćup?' },
      { from: 15, to: 19, text: 'Šašavi žuti đavo! ČĆŠŽĐ čćšžđ' },
    ],
  },
];

/** Subtitles of the movie folders (any name: a movie folder's subtitles are all its own). */
export const DEV_FOLDER_SUBTITLES: FakeSubtitle[] = [
  {
    rel: 'Cartoons/Pirate Cove/Pirate Cove.en.srt',
    encoding: 'utf-8',
    cues: [
      { from: 1, to: 4, text: 'First light to the right...' },
      { from: 5, to: 9, text: '...and straight on till morning.' },
    ],
  },
  {
    rel: 'Movies/Night of the Goblins/Night of the Goblins.srt',
    encoding: 'utf-8',
    cues: [{ from: 1, to: 5, text: 'The goblins come out at night.' }],
  },
];

function srtTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec % 1) * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`;
}

/** Encode text as Windows-1250 (TextEncoder only does UTF-8). Unmappable chars -> '?'. */
export function encodeCp1250(text: string): Uint8Array {
  const table = new Map<string, number>();
  const decoded = new TextDecoder('windows-1250').decode(
    Uint8Array.from({ length: 128 }, (_, i) => i + 128),
  );
  [...decoded].forEach((ch, i) => table.set(ch, i + 128));
  return Uint8Array.from([...text], (ch) => {
    const code = ch.charCodeAt(0);
    return code < 128 ? code : (table.get(ch) ?? 0x3f);
  });
}

export function srtText(sub: FakeSubtitle): string {
  const eol = sub.crlf ? '\r\n' : '\n';
  return sub.cues
    .map((c, i) => [String(i + 1), `${srtTime(c.from)} --> ${srtTime(c.to)}`, c.text].join('\n'))
    .join('\n\n')
    .concat('\n')
    .replace(/\n/g, eol);
}

export async function writeFakeSubtitle(root: string, sub: FakeSubtitle): Promise<string> {
  const out = path.join(root, sub.rel);
  const text = srtText(sub);
  const bytes =
    sub.encoding === 'windows-1250'
      ? encodeCp1250(text)
      : new TextEncoder().encode((sub.bom ? '\uFEFF' : '') + text);
  await Bun.write(out, bytes);
  return out;
}
