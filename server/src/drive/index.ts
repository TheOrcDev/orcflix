import type { Config } from '../config.js';
import { DriveApi } from './api.js';
import { AccessTokens, readStoredToken, tokenFileFor } from './auth.js';
import { DriveSource } from './source.js';

/** Endpoints for tests (a fake Drive); production uses Google's. */
export interface DriveEndpoints {
  apiUrl?: string;
  tokenUrl?: string;
  baseDelayMs?: number;
}

/**
 * The DriveSource for MEDIA_SOURCE=drive: OAuth client from DRIVE_CLIENT_ID/SECRET, the
 * refresh token from DATA_DIR/drive-token.json (written by `bun run drive:auth`, re-read
 * on every token refresh so a new sign-in works without a restart).
 */
export function createDriveSource(config: Config, endpoints: DriveEndpoints = {}): DriveSource {
  const { clientId, clientSecret } = config.drive;
  if (!clientId || !clientSecret) {
    throw new Error(
      'MEDIA_SOURCE=drive needs DRIVE_CLIENT_ID and DRIVE_CLIENT_SECRET in server/.env',
    );
  }
  const tokenFile = tokenFileFor(config.dataDir);
  const tokens = new AccessTokens({
    client: { clientId, clientSecret, tokenUrl: endpoints.tokenUrl },
    loadRefreshToken: async () => (await readStoredToken(tokenFile))?.refreshToken ?? null,
  });
  const api = new DriveApi({
    tokens,
    baseUrl: endpoints.apiUrl,
    concurrency: config.drive.apiConcurrency,
    baseDelayMs: endpoints.baseDelayMs,
  });
  return new DriveSource({
    api,
    rootFolderId: config.drive.rootFolderId,
    rootFolderName: config.drive.rootFolderName,
    metaTtlMs: Math.max(60, config.scanTtlSec || 600) * 1000,
  });
}
