/**
 * Strip anything credential-like from text before it reaches a log or an error message:
 * Google access tokens (ya29.*), refresh tokens (1//*), client secrets (GOCSPX-*), bearer
 * headers, OAuth form/query fields, and the secret path of the loopback ffmpeg proxy.
 */
export function redact(text: string): string {
  return text
    .replace(/\bya29\.[\w.-]+/g, 'ya29.<redacted>')
    .replace(/\b1\/\/[\w.-]+/g, '1//<redacted>')
    .replace(/\bGOCSPX-[\w-]+/g, 'GOCSPX-<redacted>')
    .replace(/(bearer\s+)[^\s"',;]+/gi, '$1<redacted>')
    .replace(
      /\b(access_token|refresh_token|client_secret|id_token|code|code_verifier)(["']?\s*[=:]\s*["']?)[^\s"'&,;}]+/gi,
      '$1$2<redacted>',
    )
    .replace(/(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/)[\w-]{20,}/g, '$1<redacted>');
}

/** An Error whose message has been through redact(). */
export function redactedError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const out = new Error(redact(message));
  if (err instanceof Error) out.name = err.name;
  return out;
}
