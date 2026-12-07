// Sign OrcFlix in to Google Drive once (read-only). Usage, in server/:
//   bun run drive:auth
// Needs DRIVE_CLIENT_ID and DRIVE_CLIENT_SECRET in server/.env (a "Desktop app" OAuth client).
// Prints only the consent URL; saves the refresh token to DATA_DIR/drive-token.json (0600).
import { loadConfig } from '../config.js';
import { tokenFileFor } from './auth.js';
import { signIn } from './sign-in.js';

const config = loadConfig();
const { clientId, clientSecret } = config.drive;
if (!clientId || !clientSecret) {
  console.error('Set DRIVE_CLIENT_ID and DRIVE_CLIENT_SECRET in server/.env first.');
  process.exit(1);
}

async function* stdinLines(): AsyncIterable<string> {
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += String(chunk);
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      yield buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer) yield buffer;
}

const tokenFile = tokenFileFor(config.dataDir);
try {
  const { account } = await signIn({
    client: { clientId, clientSecret },
    tokenFile,
    pastedUrls: stdinLines(),
    onConsentUrl: (url) => {
      console.log('Open this link in a browser on this computer and allow read-only Drive access:');
      console.log('');
      console.log(url);
      console.log('');
      console.log(
        'If the browser is on another computer, paste the address it ends up on here and press Enter.',
      );
    },
  });
  console.log(`Signed in${account ? ` as ${account}` : ''}. Saved to ${tokenFile} (owner-only).`);
  process.exit(0);
} catch (err) {
  console.error(`Sign-in failed: ${(err as Error).message}`);
  process.exit(1);
}
