// bun run webos:setup: register the LG TV with ares as device `orcflix-tv` and fetch its SSH key.
//
// Needs the TV in Developer Mode (Dev Mode Status ON, Key Server ON) and, from webos/.env or
// a prompt: TV_IP and TV_PASSPHRASE (shown in the Developer Mode app). The passphrase is
// never printed and is passed on stdin, not on a command line. ares stores the device in
// ~/.webos and the key in ~/.ssh, outside the repo.
//
//   --dry-run   print the commands (passphrase hidden) and change nothing
import './cli';
import { ares, ask, describe, deviceInfo, isIPv4, isPassphrase, run, tvConfig } from '../src/ares';

const dryRun = process.argv.includes('--dry-run');
const config = tvConfig();

let ip = config.ip;
while (!ip || !isIPv4(ip)) {
  if (ip) console.error(`'${ip}' is not an IPv4 address.`);
  ip = await ask("TV's IP address (Settings > Network on the TV, e.g. 192.0.2.50): ");
}
let passphrase = config.passphrase;
while (!passphrase) {
  passphrase = await ask('Developer Mode passphrase (shown in the Developer Mode app): ', true);
}
if (!isPassphrase(passphrase)) {
  console.warn('Note: Developer Mode passphrases are usually 6 letters/digits; trying anyway.');
}

const exec = async (cmd: string[], input?: string) => {
  console.log(`$ ${describe(cmd, [passphrase])}${input !== undefined ? ' < (passphrase)' : ''}`);
  if (!dryRun) return run(cmd, { input, quiet: false });
  return '';
};

// Add the device, or update its IP if it is already registered.
const list = dryRun ? '' : await run([ares('ares-setup-device'), '--list'], { quiet: true });
const known = list.split('\n').some((line) => line.trim().split(/\s+/)[0] === config.device);
await exec([
  ares('ares-setup-device'),
  known ? '--modify' : '--add',
  config.device,
  '--info',
  deviceInfo(ip),
]);

// The Key Server in the Developer Mode app hands out the SSH key; ares asks for the passphrase.
await exec([ares('ares-novacom'), '--device', config.device, '--getkey'], passphrase);

// Prove the connection works.
await exec([ares('ares-device'), '--device', config.device, '--system-info']);

console.log(
  dryRun
    ? '\nDry run: nothing was changed.'
    : `\nTV registered as '${config.device}'. Next: bun run webos:install`,
);
