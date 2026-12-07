import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';
import { redact } from './redact.js';

/** The only scope OrcFlix ever asks for: read-only access to Drive files. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** An installed ("Desktop app") OAuth client. Both values come from server/.env. */
export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** Token endpoint (tests point this at the fake). */
  tokenUrl?: string;
}

/** What `bun run drive:auth` saves in DATA_DIR/drive-token.json (mode 0600). */
export interface StoredToken {
  refreshToken: string;
  scope: string;
  savedAt: string;
  /** The Google account that signed in (shown in logs, not a secret). */
  account?: string;
}

/** Sign-in missing, expired or revoked: someone has to run `bun run drive:auth` again. */
export class DriveAuthError extends Error {
  override name = 'DriveAuthError';
}

export const SIGN_IN_HINT = 'run `bun run drive:auth` in server/ to sign in to Google Drive';

export function tokenFileFor(dataDir: string): string {
  return path.join(dataDir, 'drive-token.json');
}

export async function readStoredToken(file: string): Promise<StoredToken | null> {
  try {
    const raw = (await Bun.file(file).json()) as Partial<StoredToken>;
    return typeof raw.refreshToken === 'string' && raw.refreshToken
      ? {
          refreshToken: raw.refreshToken,
          scope: String(raw.scope ?? ''),
          savedAt: String(raw.savedAt ?? ''),
          account: raw.account,
        }
      : null;
  } catch {
    return null;
  }
}

/** Write the token file readable by this user only (0600), atomically. */
export async function writeStoredToken(file: string, token: StoredToken): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(token, null, 2) + '\n');
  } finally {
    await fh.close();
  }
  await chmod(tmp, 0o600); // in case the tmp file already existed with wider permissions
  await rename(tmp, file);
}

// ------------------------------------------------------------------ PKCE + consent

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function consentUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  authUrl?: string;
}): string {
  const url = new URL(opts.authUrl ?? GOOGLE_AUTH_URL);
  url.search = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    // offline + consent: Google returns a refresh token every time.
    access_type: 'offline',
    prompt: 'consent',
    state: opts.state,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function postToken(
  client: OAuthClient,
  form: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<{ status: number; body: TokenResponse }> {
  const res = await fetchFn(client.tokenUrl ?? GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...form,
    }),
  });
  let body: TokenResponse = {};
  try {
    body = (await res.json()) as TokenResponse;
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

function tokenError(status: number, body: TokenResponse): string {
  return redact(
    `token endpoint answered ${status}: ${body.error ?? 'error'}${
      body.error_description ? ` (${body.error_description})` : ''
    }`,
  );
}

/** Trade the consent step's code for tokens (loopback flow with PKCE). */
export async function exchangeCode(opts: {
  client: OAuthClient;
  code: string;
  verifier: string;
  redirectUri: string;
  fetchFn?: typeof fetch;
}): Promise<{ refreshToken: string; accessToken: string; scope: string }> {
  const { status, body } = await postToken(
    opts.client,
    {
      grant_type: 'authorization_code',
      code: opts.code,
      code_verifier: opts.verifier,
      redirect_uri: opts.redirectUri,
    },
    opts.fetchFn ?? fetch,
  );
  if (status !== 200 || !body.access_token) throw new Error(tokenError(status, body));
  if (!body.refresh_token) {
    throw new Error('Google returned no refresh token; remove OrcFlix access and sign in again');
  }
  return {
    refreshToken: body.refresh_token,
    accessToken: body.access_token,
    scope: body.scope ?? '',
  };
}

// ------------------------------------------------------------------ access tokens

export interface AccessTokenOptions {
  client: OAuthClient;
  /** Reads the current refresh token (re-read on every refresh, so a new sign-in is picked up live). */
  loadRefreshToken: () => Promise<string | null>;
  fetchFn?: typeof fetch;
}

/**
 * Short-lived access tokens from the stored refresh token. Cached until a minute before they
 * expire; concurrent callers share one refresh. Never logs or exposes the tokens.
 */
export class AccessTokens {
  private token: { value: string; expiresAt: number } | null = null;
  private refreshing: Promise<string> | null = null;
  /** Number of refreshes done (tests/diagnostics). */
  refreshes = 0;

  constructor(private readonly opts: AccessTokenOptions) {}

  async get(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  /** Drop a token Drive rejected (401), so the next get() refreshes. */
  invalidate(value: string): void {
    if (this.token?.value === value) this.token = null;
  }

  private async refresh(): Promise<string> {
    const refreshToken = await this.opts.loadRefreshToken();
    if (!refreshToken) throw new DriveAuthError(`not signed in to Google Drive: ${SIGN_IN_HINT}`);
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await Bun.sleep(250 * 2 ** attempt);
      let status: number;
      let body: TokenResponse;
      try {
        ({ status, body } = await postToken(
          this.opts.client,
          { grant_type: 'refresh_token', refresh_token: refreshToken },
          this.opts.fetchFn ?? fetch,
        ));
      } catch (err) {
        lastError = redact((err as Error).message);
        continue; // network error: retry
      }
      if (status === 200 && body.access_token) {
        this.refreshes++;
        const ttlSec = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
        this.token = {
          value: body.access_token,
          expiresAt: Date.now() + Math.max(0, ttlSec - 60) * 1000,
        };
        return body.access_token;
      }
      lastError = tokenError(status, body);
      if (body.error === 'invalid_grant' || body.error === 'unauthorized_client') {
        throw new DriveAuthError(
          `Google Drive sign-in expired or was revoked (${lastError}): ${SIGN_IN_HINT}`,
        );
      }
      if (body.error === 'invalid_client') {
        throw new DriveAuthError(
          `Google rejected the OAuth client (check DRIVE_CLIENT_ID/DRIVE_CLIENT_SECRET): ${lastError}`,
        );
      }
      if (status < 500 && status !== 429) break;
    }
    throw new Error(`could not refresh the Drive access token: ${lastError}`);
  }
}
