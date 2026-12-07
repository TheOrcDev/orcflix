import { randomBytes } from 'node:crypto';
import { DRIVE_API_URL } from './api.js';
import {
  DRIVE_SCOPE,
  consentUrl,
  exchangeCode,
  pkcePair,
  writeStoredToken,
  type OAuthClient,
} from './auth.js';
import { redact } from './redact.js';

export interface SignInOptions {
  client: OAuthClient;
  /** Where the refresh token is saved (DATA_DIR/drive-token.json, mode 0600). */
  tokenFile: string;
  /** Called once with the consent URL (the CLI prints it; tests "click" it). */
  onConsentUrl: (url: string) => void;
  /** Optional: lines a person pastes (the address bar after consent, if the browser ran elsewhere). */
  pastedUrls?: AsyncIterable<string>;
  timeoutMs?: number;
  authUrl?: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
}

const page = (title: string, text: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
      `<body style="font:20px system-ui;margin:3em"><h1>${title}</h1><p>${text}</p></body>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );

/**
 * OAuth 2.0 loopback flow for an installed ("Desktop app") client, with PKCE and a state
 * check: listen on 127.0.0.1, hand out the consent URL, wait for Google to redirect back
 * with a code (or for the redirected URL to be pasted), trade it for a refresh token and
 * save it with 0600 permissions. Asks for drive.readonly only. Returns the account email.
 */
export async function signIn(opts: SignInOptions): Promise<{ account: string | undefined }> {
  const state = randomBytes(16).toString('base64url');
  const { verifier, challenge } = pkcePair();

  let settle!: (code: string) => void;
  let fail!: (err: Error) => void;
  const gotCode = new Promise<string>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  /** Check a redirect's query; returns the page to show. */
  const accept = (params: URLSearchParams): Response => {
    if (params.get('state') !== state) {
      return page('Wrong sign-in link', 'This page does not belong to this sign-in.', 400);
    }
    const error = params.get('error');
    if (error) {
      fail(new Error(`Google sign-in was not completed (${redact(error)})`));
      return page('Sign-in cancelled', 'OrcFlix was not given access. You can close this tab.');
    }
    const code = params.get('code');
    if (!code) return page('Missing code', 'Google did not send a sign-in code.', 400);
    settle(code);
    return page('OrcFlix can now read your Drive', 'All done. You can close this tab.');
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/') return new Response('not found', { status: 404 });
      return accept(url.searchParams);
    },
  });
  const redirectUri = `http://127.0.0.1:${server.port}/`;
  const timer = setTimeout(
    () => fail(new Error('timed out waiting for the Google sign-in')),
    opts.timeoutMs ?? 15 * 60_000,
  );

  // A browser on another computer cannot reach 127.0.0.1 here: accept the pasted address.
  void (async () => {
    if (!opts.pastedUrls) return;
    for await (const line of opts.pastedUrls) {
      const text = line.trim();
      if (!text) continue;
      try {
        accept(new URL(text).searchParams);
      } catch {
        // not a URL; ignore
      }
    }
  })().catch(() => {});

  try {
    opts.onConsentUrl(
      consentUrl({
        clientId: opts.client.clientId,
        redirectUri,
        state,
        challenge,
        authUrl: opts.authUrl,
      }),
    );
    const code = await gotCode;
    const tokens = await exchangeCode({
      client: opts.client,
      code,
      verifier,
      redirectUri,
      fetchFn: opts.fetchFn,
    });
    const granted = tokens.scope.split(/\s+/);
    if (!granted.includes(DRIVE_SCOPE)) {
      throw new Error('Google did not grant read access to Drive; tick the Drive box and retry');
    }
    // Which account signed in (read-only call), so the operator can check it is the right one.
    let account: string | undefined;
    try {
      const res = await (opts.fetchFn ?? fetch)(
        `${(opts.apiUrl ?? DRIVE_API_URL).replace(/\/+$/, '')}/about?fields=user(emailAddress)`,
        { headers: { authorization: `Bearer ${tokens.accessToken}` } },
      );
      if (res.ok) {
        account = ((await res.json()) as { user?: { emailAddress?: string } }).user?.emailAddress;
      }
    } catch {
      // not essential
    }
    await writeStoredToken(opts.tokenFile, {
      refreshToken: tokens.refreshToken,
      scope: tokens.scope,
      savedAt: new Date().toISOString(),
      account,
    });
    return { account };
  } catch (err) {
    // No `cause`: the original error is unredacted and would be logged with it.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(redact((err as Error).message));
  } finally {
    clearTimeout(timer);
    server.stop(true);
  }
}
