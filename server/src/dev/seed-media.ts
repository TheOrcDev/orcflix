// Generates a small fake media library for development with ffmpeg test patterns.
// Usage: bun run --filter @orcflix/server seed:media   (writes to MEDIA_ROOT, default server/.data/media)
// Bun loads server/.env itself when run from server/ (as `bun run` does).
import { existsSync } from 'node:fs';
import { loadConfig, serverRoot } from '../config.js';
import {
  DEV_FOLDER_SUBTITLES,
  DEV_LIBRARY,
  DEV_SUBTITLES,
  writeFakeLibrary,
  writeFakeSubtitle,
} from './fake-media.js';
import path from 'node:path';

const config = loadConfig();
const root = config.mediaRoot ?? path.join(serverRoot, '.data/media');
const force = process.argv.includes('--force');

const todo = force ? DEV_LIBRARY : DEV_LIBRARY.filter((f) => !existsSync(path.join(root, f.rel)));
console.log(`Writing ${todo.length} of ${DEV_LIBRARY.length} fake files to ${root}`);
const written = await writeFakeLibrary(root, todo, { ffmpegPath: config.ffmpegPath });
for (const file of written) console.log(`  ${path.relative(root, file)}`);
const allSubs = [...DEV_SUBTITLES, ...DEV_FOLDER_SUBTITLES];
const subs = force ? allSubs : allSubs.filter((s) => !existsSync(path.join(root, s.rel)));
for (const sub of subs) console.log(`  ${path.relative(root, await writeFakeSubtitle(root, sub))}`);
console.log(
  todo.length || subs.length ? 'Done. POST /api/rescan or restart the server.' : 'Nothing to do.',
);
