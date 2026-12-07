// bun run --cwd webos icons: regenerate the app icons and splash from art/ (needs
// ImageMagick with librsvg). The PNGs in app/ are committed, so builds do not need it.
import './cli';
import path from 'node:path';
import { appDir, run, webosRoot } from '../src/ares';

const art = (name: string) => path.join(webosRoot, 'art', name);
const out = (name: string) => path.join(appDir, name);
const png = ['-depth', '8', '-strip'];
const icon = art('orcflix-icon-512.png');

await run(['magick', icon, '-resize', '80x80', ...png, out('icon.png')]);
await run(['magick', icon, '-resize', '130x130', ...png, out('largeIcon.png')]);
await run(['magick', art('splash.svg'), '-resize', '1920x1080', ...png, out('splash.png')]);
console.log(
  'icon.png (80x80), largeIcon.png (130x130), splash.png (1920x1080) written to webos/app',
);
