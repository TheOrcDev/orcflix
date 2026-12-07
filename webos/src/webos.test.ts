import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe as group, expect, it } from 'bun:test';
import {
  APP_ID,
  appDir,
  ares,
  DEFAULT_DEVICE,
  describe,
  deviceInfo,
  isIPv4,
  run,
  tvConfig,
} from './ares';
import { checkApp, pngSize, readIpk } from './ipk';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'orcflix-webos-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A minimal app dir with the real appinfo/icons and the given index.html, packaged by ares. */
async function packageApp(name: string, indexHtml: string): Promise<string> {
  const app = path.join(root, name, 'app');
  const out = path.join(root, name, 'out');
  await mkdir(path.join(app, 'assets'), { recursive: true });
  await mkdir(out, { recursive: true });
  for (const file of await readdir(appDir)) await cp(path.join(appDir, file), path.join(app, file));
  await writeFile(path.join(app, 'index.html'), indexHtml);
  await writeFile(path.join(app, 'assets', 'app.js'), 'document.title = "OrcFlix";');
  await writeFile(path.join(app, 'assets', 'app.css'), 'body{background:#000}');
  await run([ares('ares-package'), app, '--outdir', out], { quiet: true });
  const [ipk] = await readdir(out);
  return path.join(out, ipk);
}

const GOOD_HTML =
  '<!doctype html><html><head><script defer src="./assets/app.js"></script>' +
  '<link rel="stylesheet" href="./assets/app.css"></head><body><div id="root"></div></body></html>';

group('ares-package + .ipk check', () => {
  it('packages the app and finds appinfo, icons and a relative index.html', async () => {
    const ipk = await packageApp('good', GOOD_HTML);
    expect(path.basename(ipk)).toBe(`${APP_ID}_1.0.0_all.ipk`);
    const contents = readIpk(await Bun.file(ipk).bytes());
    expect(contents.members).toEqual(['debian-binary', 'control.tar.gz', 'data.tar.gz']);
    const dir = `usr/palm/applications/${APP_ID}`;
    for (const file of ['appinfo.json', 'icon.png', 'largeIcon.png', 'splash.png', 'index.html']) {
      expect(contents.files.has(`${dir}/${file}`)).toBe(true);
    }
    const info = JSON.parse(new TextDecoder().decode(contents.files.get(`${dir}/appinfo.json`)));
    expect(info).toMatchObject({
      id: APP_ID,
      title: 'OrcFlix',
      type: 'web',
      resolution: '1920x1080',
      disableBackHistoryAPI: true,
      icon: 'icon.png',
      largeIcon: 'largeIcon.png',
    });
    expect(checkApp(contents, APP_ID)).toEqual([]);
  }, 30_000);

  it('rejects absolute asset paths, module scripts and missing assets', async () => {
    const html =
      '<script type="module" crossorigin src="/assets/app.js"></script>' +
      '<link rel="stylesheet" href="./assets/missing.css">';
    const contents = readIpk(await Bun.file(await packageApp('bad', html)).bytes());
    const problems = checkApp(contents, APP_ID).join('\n');
    expect(problems).toContain('absolute path (/assets/app.js)');
    expect(problems).toContain('module script');
    expect(problems).toContain('crossorigin');
    expect(problems).toContain('./assets/missing.css, which is not in the package');
  }, 30_000);

  it('rejects a package for another app id', async () => {
    const contents = readIpk(await Bun.file(await packageApp('other', GOOD_HTML)).bytes());
    expect(checkApp(contents, 'dev.orcdev.other')).toEqual([
      `usr/palm/applications/dev.orcdev.other/appinfo.json missing`,
    ]);
  });

  it('ships icons at 80x80 and 130x130', async () => {
    expect(pngSize(await Bun.file(path.join(appDir, 'icon.png')).bytes())).toEqual({
      width: 80,
      height: 80,
    });
    expect(pngSize(await Bun.file(path.join(appDir, 'largeIcon.png')).bytes())).toEqual({
      width: 130,
      height: 130,
    });
  });

  it('refuses things that are not an .ipk', () => {
    expect(() => readIpk(new TextEncoder().encode('<html>'))).toThrow('not an ar archive');
  });
});

group('TV config', () => {
  it('defaults the device name; no default API base (it must be configured)', () => {
    expect(tvConfig({})).toEqual({
      device: DEFAULT_DEVICE,
      ip: undefined,
      passphrase: undefined,
      apiBase: undefined,
    });
    expect(DEFAULT_DEVICE).toBe('orcflix-tv');
  });

  it('reads TV_IP, TV_PASSPHRASE, TV_DEVICE and API_BASE', () => {
    expect(
      tvConfig({
        TV_IP: ' 192.0.2.50 ',
        TV_PASSPHRASE: 'ABC123',
        TV_DEVICE: 'living-room',
        API_BASE: 'http://10.0.0.2:3001',
      }),
    ).toEqual({
      device: 'living-room',
      ip: '192.0.2.50',
      passphrase: 'ABC123',
      apiBase: 'http://10.0.0.2:3001',
    });
    expect(tvConfig({ VITE_API_BASE: 'http://x:1' }).apiBase).toBe('http://x:1');
  });

  it('builds the ares device info for Developer Mode (prisoner@ip:9922)', () => {
    expect(JSON.parse(deviceInfo('192.0.2.50'))).toEqual({
      host: '192.0.2.50',
      port: '9922',
      username: 'prisoner',
      default: true,
    });
    expect(() => deviceInfo('tv.local')).toThrow('TV_IP');
    expect(isIPv4('192.0.2.256')).toBe(false);
    expect(isIPv4('10.0.0.1')).toBe(true);
  });

  it('never shows the passphrase in a logged command', () => {
    const line = describe([ares('ares-novacom'), '--passphrase', 'ABC123', '-d', 'tv'], ['ABC123']);
    expect(line).toBe('ares-novacom --passphrase *** -d tv');
    expect(line).not.toContain('ABC123');
  });
});
