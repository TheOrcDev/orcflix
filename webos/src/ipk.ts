// Reads a webOS .ipk (an `ar` archive holding debian-binary, control.tar.gz and
// data.tar.gz) without external tools, and checks that it is a working OrcFlix TV app.

export interface IpkContents {
  /** Members of the ar archive, in order ('debian-binary', 'control.tar.gz', 'data.tar.gz'). */
  members: string[];
  /** Files in data.tar.gz by path, without the leading './'. */
  files: Map<string, Uint8Array>;
}

const decoder = new TextDecoder();
const text = (bytes: Uint8Array) => decoder.decode(bytes);

function arMembers(bytes: Uint8Array<ArrayBuffer>): Map<string, Uint8Array<ArrayBuffer>> {
  if (text(bytes.subarray(0, 8)) !== '!<arch>\n') throw new Error('not an ar archive (.ipk)');
  const members = new Map<string, Uint8Array<ArrayBuffer>>();
  let offset = 8;
  while (offset + 60 <= bytes.length) {
    const header = text(bytes.subarray(offset, offset + 60));
    const name = header.slice(0, 16).trim().replace(/\/$/, '');
    const size = Number.parseInt(header.slice(48, 58).trim(), 10);
    if (!Number.isFinite(size)) throw new Error(`bad ar header at ${offset}`);
    const start = offset + 60;
    members.set(name, bytes.subarray(start, start + size));
    offset = start + size + (size % 2); // members are 2-byte aligned
  }
  return members;
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return text(end >= 0 ? bytes.subarray(0, end) : bytes);
}

function tarFiles(tar: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = Number.parseInt(cString(header.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = cString(header.subarray(345, 500));
    let name = cString(header.subarray(0, 100));
    if (prefix) name = `${prefix}/${name}`;
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (type === 'L') {
      longName = cString(body); // GNU long name for the next entry
    } else if (type === 'x') {
      const path = /\d+ path=([^\n]*)\n/.exec(text(body)); // pax header
      if (path) longName = path[1];
    } else {
      if (longName) name = longName;
      longName = null;
      if (type === '0' || type === '\0') files.set(name.replace(/^\.\//, ''), body);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export function readIpk(bytes: Uint8Array<ArrayBuffer>): IpkContents {
  const members = arMembers(bytes);
  const data = members.get('data.tar.gz');
  if (!data) throw new Error('data.tar.gz missing from the .ipk');
  return { members: [...members.keys()], files: tarFiles(Bun.gunzipSync(data)) };
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 24 || view.getUint32(0) !== 0x89504e47) throw new Error('not a PNG');
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export interface AppInfo {
  id: string;
  version: string;
  type: string;
  main: string;
  title: string;
  icon: string;
  largeIcon: string;
  resolution?: string;
  disableBackHistoryAPI?: boolean;
  splashBackground?: string;
}

/**
 * Problems that would stop the packaged app from installing or loading from file:// on the
 * TV (an empty list means it is fine): appinfo fields, icon sizes, index.html with only
 * relative asset paths and classic scripts, every referenced asset present.
 */
export function checkApp(contents: IpkContents, appId: string): string[] {
  const problems: string[] = [];
  const dir = `usr/palm/applications/${appId}`;
  const file = (name: string) => contents.files.get(`${dir}/${name}`);
  for (const member of ['debian-binary', 'control.tar.gz', 'data.tar.gz']) {
    if (!contents.members.includes(member)) problems.push(`${member} missing from the .ipk`);
  }

  const appinfoBytes = file('appinfo.json');
  if (!appinfoBytes) return [...problems, `${dir}/appinfo.json missing`];
  const info = JSON.parse(text(appinfoBytes)) as AppInfo;
  if (info.id !== appId) problems.push(`appinfo id is ${info.id}, expected ${appId}`);
  if (info.type !== 'web') problems.push(`appinfo type is ${info.type}, expected web`);
  if (info.resolution !== '1920x1080') problems.push('appinfo resolution is not 1920x1080');
  if (info.disableBackHistoryAPI !== true) problems.push('appinfo disableBackHistoryAPI not true');

  const icons: Array<[string | undefined, number]> = [
    [info.icon, 80],
    [info.largeIcon, 130],
  ];
  for (const [name, size] of icons) {
    const bytes = name ? file(name) : undefined;
    if (!bytes) {
      problems.push(`icon ${name} missing`);
      continue;
    }
    const { width, height } = pngSize(bytes);
    if (width !== size || height !== size) {
      problems.push(`${name} is ${width}x${height}, expected ${size}x${size}`);
    }
  }
  if (info.splashBackground && !file(info.splashBackground)) {
    problems.push(`splash ${info.splashBackground} missing`);
  }

  const indexBytes = file(info.main);
  if (!indexBytes) return [...problems, `${info.main} missing`];
  const html = text(indexBytes);
  const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  for (const ref of refs) {
    if (/^(data:|https?:|#)/.test(ref)) continue;
    if (ref.startsWith('/')) {
      problems.push(`${info.main} uses an absolute path (${ref}); file:// needs relative ones`);
    } else if (!file(ref.replace(/^\.\//, ''))) {
      problems.push(`${info.main} references ${ref}, which is not in the package`);
    }
  }
  if (!refs.some((ref) => ref.endsWith('.js'))) problems.push(`${info.main} loads no script`);
  if (/type="module"/.test(html)) {
    problems.push(`${info.main} uses a module script, which Chromium blocks from file://`);
  }
  if (/\bcrossorigin\b/.test(html)) {
    problems.push(`${info.main} uses crossorigin assets, which fail from file://`);
  }
  return problems;
}
