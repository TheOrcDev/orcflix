// bun run webos:install: build the .ipk, install it on the TV (device `orcflix-tv`) and launch it.
//
//   --no-build  install the last webos/dist/*.ipk as is
//   --dry-run   print the commands and change nothing (builds unless --no-build)
import './cli';
import path from 'node:path';
import { APP_ID, ares, describe, latestIpk, run, tvConfig, webosRoot } from '../src/ares';

const dryRun = process.argv.includes('--dry-run');
const { device } = tvConfig();

if (!process.argv.includes('--no-build')) {
  await run([process.execPath, path.join(webosRoot, 'scripts', 'build.ts')]);
}
const ipk = latestIpk();
if (!ipk) throw new Error('no .ipk in webos/dist; run bun run webos:build');

for (const cmd of [
  [ares('ares-install'), '--device', device, ipk],
  [ares('ares-launch'), '--device', device, APP_ID],
]) {
  console.log(`$ ${describe(cmd)}`);
  if (!dryRun) await run(cmd);
}
console.log(dryRun ? '\nDry run: nothing was installed.' : `\nOrcFlix is running on '${device}'.`);
