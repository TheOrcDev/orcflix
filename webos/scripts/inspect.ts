// bun run webos:inspect: the app's console and network on the TV, through the Web Inspector.
// (ares-log does not support TV devices; the inspector is where console logs show up.)
//
// Prints a http://localhost:<port> URL to open in Chromium on the server; --open opens it.
// Keep it running while inspecting. The app must be running on the TV.
//
//   bun run webos:launch / webos:close   start or close the app on the TV
import './cli';
import { APP_ID, ares, describe, run, tvConfig } from '../src/ares';

const { device } = tvConfig();
const mode = process.argv[2];

const cmd =
  mode === 'launch'
    ? [ares('ares-launch'), '--device', device, APP_ID]
    : mode === 'close'
      ? [ares('ares-launch'), '--device', device, '--close', APP_ID]
      : mode === 'uninstall'
        ? [ares('ares-install'), '--device', device, '--remove', APP_ID]
        : [ares('ares-inspect'), '--device', device, '--app', APP_ID, ...process.argv.slice(2)];
console.log(`$ ${describe(cmd)}`);
await run(cmd);
