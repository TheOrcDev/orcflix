import { existsSync } from 'node:fs';
import path from 'node:path';

/** The webos/ package directory. */
export const webosRoot = path.resolve(import.meta.dir, '..');
export const repoRoot = path.resolve(webosRoot, '..');
export const clientRoot = path.join(repoRoot, 'client');
/** App files that go into the package next to the client build (appinfo, icons, splash). */
export const appDir = path.join(webosRoot, 'app');
/** Gitignored: the staged app (dist/app) and the .ipk (dist/*.ipk). */
export const distDir = path.join(webosRoot, 'dist');
export const stageDir = path.join(distDir, 'app');

export const APP_ID = 'dev.orcdev.orcflix';
export const DEFAULT_DEVICE = 'orcflix-tv';
/** Port of the Developer Mode app's SSH server on the TV. */
export const DEV_MODE_PORT = '9922';

export type Env = Record<string, string | undefined>;

/** TV settings from webos/.env (gitignored; Bun loads it from the cwd) or the environment. */
export interface TvConfig {
  device: string;
  /** TV_IP: the TV's address on the LAN, or undefined (then asked for). */
  ip: string | undefined;
  /** TV_PASSPHRASE: the Developer Mode app's passphrase. Never printed. */
  passphrase: string | undefined;
  /** API_BASE (or VITE_API_BASE): where the TV app finds the backend. Required to build. */
  apiBase: string | undefined;
}

export function tvConfig(env: Env = Bun.env): TvConfig {
  return {
    device: env.TV_DEVICE?.trim() || DEFAULT_DEVICE,
    ip: env.TV_IP?.trim() || undefined,
    passphrase: env.TV_PASSPHRASE?.trim() || undefined,
    apiBase: env.API_BASE?.trim() || env.VITE_API_BASE?.trim() || undefined,
  };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIPv4(value: string): boolean {
  return IPV4.test(value);
}

/** Developer Mode passphrases are 6 letters/digits shown in the app (e.g. A1B2C3). */
export function isPassphrase(value: string): boolean {
  return /^[A-Za-z0-9]{6}$/.test(value);
}

/** The `ares-setup-device --info` value for a TV in Developer Mode (key-based SSH, user prisoner). */
export function deviceInfo(ip: string): string {
  if (!isIPv4(ip)) throw new Error(`TV_IP must be an IPv4 address like 192.0.2.50, got '${ip}'`);
  return JSON.stringify({ host: ip, port: DEV_MODE_PORT, username: 'prisoner', default: true });
}

/** Path of a locally installed ares-* command (never fetched from the registry by name). */
export function ares(command: string): string {
  const bin = path.join(webosRoot, 'node_modules', '.bin', command);
  if (!existsSync(bin)) {
    throw new Error(`${command} not found; run \`bun install\` at the repo root first`);
  }
  return bin;
}

export interface RunOptions {
  cwd?: string;
  env?: Env;
  /** Written to the command's stdin (the passphrase for ares-novacom --getkey). */
  input?: string;
  /** Capture stdout instead of showing it. */
  quiet?: boolean;
}

/** A command line for logs: arguments listed in `secrets` show as ***. */
export function describe(cmd: string[], secrets: string[] = []): string {
  return cmd
    .map((arg) => (secrets.some((s) => s && arg.includes(s)) ? '***' : arg))
    .map((arg) =>
      path.relative(webosRoot, arg).startsWith('node_modules') ? path.basename(arg) : arg,
    )
    .map((arg) => (/[\s'"{}]/.test(arg) ? `'${arg}'` : arg))
    .join(' ');
}

export async function run(cmd: string[], opts: RunOptions = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd ?? webosRoot,
    env: { ...Bun.env, ...opts.env },
    stdin: opts.input !== undefined ? 'pipe' : 'inherit',
    stdout: opts.quiet ? 'pipe' : 'inherit',
    stderr: 'inherit',
  });
  if (opts.input !== undefined && proc.stdin) {
    proc.stdin.write(`${opts.input}\n`);
    await proc.stdin.end();
  }
  const out = opts.quiet && proc.stdout ? await new Response(proc.stdout).text() : '';
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${path.basename(cmd[0])} exited with ${code}`);
  return out;
}

/** Reads one line from the terminal; with `hidden`, nothing is echoed (for the passphrase). */
export async function ask(question: string, hidden = false): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY)
    throw new Error(`${question.trim()} (no terminal to ask on; set it in webos/.env)`);
  process.stdout.write(question);
  stdin.setRawMode(hidden);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const done = (result: string | Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      if (hidden) process.stdout.write('\n');
      if (result instanceof Error) reject(result);
      else resolve(result.trim());
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** Newest .ipk in webos/dist, or undefined. */
export function latestIpk(): string | undefined {
  const glob = new Bun.Glob(`${APP_ID}_*.ipk`);
  const found = [...glob.scanSync({ cwd: distDir, absolute: true })];
  return found.sort((a, b) => Bun.file(b).lastModified - Bun.file(a).lastModified)[0];
}
