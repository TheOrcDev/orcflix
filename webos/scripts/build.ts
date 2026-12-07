// bun run webos:build: TV build of the client + appinfo/icons -> webos/dist/<id>_<version>_all.ipk
//
//   API_BASE=http://<server-ip>:3001 (required; set it in webos/.env) is where the TV app
//   finds the backend. The package is checked after ares-package (appinfo, icon sizes,
//   relative asset paths), so a bad build fails here and not on the TV.
import './cli';
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  APP_ID,
  appDir,
  ares,
  clientRoot,
  describe,
  distDir,
  run,
  stageDir,
  tvConfig,
} from '../src/ares';
import { checkApp, readIpk } from '../src/ipk';

const { apiBase } = tvConfig();
if (!apiBase) {
  console.error('API_BASE is not set: put API_BASE=http://<server-ip>:3001 in webos/.env');
  process.exit(1);
}
console.log(`OrcFlix TV build, API base ${apiBase}`);

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

// 1. The client, in Vite mode 'webos' (relative paths, classic script), straight into the stage.
const vite = path.join(clientRoot, 'node_modules', '.bin', 'vite');
await run([vite, 'build', '--mode', 'webos', '--outDir', stageDir, '--emptyOutDir'], {
  cwd: clientRoot,
  env: { VITE_API_BASE: apiBase },
});

// 2. appinfo.json, icons and splash next to index.html.
for (const name of await readdir(appDir)) {
  await cp(path.join(appDir, name), path.join(stageDir, name));
}

// 3. ares-package -> dist/<id>_<version>_all.ipk
const cmd = [ares('ares-package'), stageDir, '--outdir', distDir];
console.log(`$ ${describe(cmd)}`);
await run(cmd);

const ipk = (await readdir(distDir)).find(
  (name) => name.startsWith(APP_ID) && name.endsWith('.ipk'),
);
if (!ipk) throw new Error('ares-package made no .ipk');
const ipkPath = path.join(distDir, ipk);

// 4. Check what is inside.
const contents = readIpk(await Bun.file(ipkPath).bytes());
const problems = checkApp(contents, APP_ID);
if (problems.length > 0) {
  console.error(`\n${ipk} is not a working TV app:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
const appFiles = [...contents.files.keys()].filter((f) => f.includes(`/applications/${APP_ID}/`));
console.log(`\n${path.relative(process.cwd(), ipkPath)} (${Bun.file(ipkPath).size} bytes) OK:`);
for (const file of appFiles.sort()) console.log(`  ${file}`);
