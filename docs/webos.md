# LG webOS TV app

OrcFlix runs on the TV as a real webOS app (`dev.orcdev.orcflix`), installed from your server over the network with LG's Developer Mode. The app is a `file://` page on the TV that talks to the backend by URL, so the backend must be running whenever the TV app is used.

## On the TV (once)

1. Sign in to an LG account on the TV (Settings > General > Account), or create one at lg.com.
2. Open the LG Content Store on the TV, search for **Developer Mode** and install it.
3. Open the **Developer Mode** app, sign in with the same LG account, turn **Dev Mode Status** on and let the TV restart.
4. Open Developer Mode again and turn **Key Server** on. The app now shows the TV's **IP address** and a 6-character **passphrase**: those are the two values the setup needs.
5. Developer Mode lasts a limited time (the app shows the remaining hours, about 50). Press **Extend** in the app before it runs out, or the TV leaves Developer Mode and removes OrcFlix (installing again after re-enabling brings it back).

The TV and the server must be on the same network; the TV reaches the backend at `http://<server-ip>:3001`.

## On the server

```sh
bun install
bun run start:prod            # backend on 0.0.0.0:3001 (reads server/.env), or the systemd unit below
cp webos/.env.example webos/.env   # then set TV_IP, TV_PASSPHRASE and API_BASE (never commit; gitignored)
bun run webos:setup           # registers the TV with ares as device `orcflix-tv` and fetches its SSH key
bun run webos:install         # builds the .ipk, installs it on the TV and launches OrcFlix
```

- `bun run webos:build`: the TV build only. Vite builds the client in mode `webos` (relative `./assets/` paths, one classic deferred script and one stylesheet, since Chromium refuses module scripts from `file://`; syntax lowered for Chromium 68 / webOS 5+), `webos/app/*` (appinfo, icons, splash) is added and `ares-package` writes `webos/dist/dev.orcdev.orcflix_<version>_all.ipk` (gitignored). The `.ipk` is then opened and checked (appinfo fields, icon sizes, every asset `index.html` references present and relative) and the build fails if anything is off. `API_BASE=http://<host>:<port>` (env or `webos/.env`) points the TV app at your backend, e.g. `API_BASE=http://<server-ip>:3001`. Set it before you build: without it the build uses the default in `webos/src/ares.ts`.
- `bun run webos:setup`: reads `TV_IP` and `TV_PASSPHRASE` from `webos/.env` or the environment, or asks for them (the passphrase is typed hidden). It runs `ares-setup-device` (adds or updates `orcflix-tv`: `prisoner@<TV_IP>:9922`), `ares-novacom --getkey` (the passphrase goes in on stdin, never on a command line or in the output) and `ares-device --system-info` to prove the connection. ares keeps the device list in `~/.webos` and the key in `~/.ssh`, outside the repo. `--dry-run` prints the commands and changes nothing. Run it again when the TV's IP changes or after Developer Mode was re-enabled.
- `bun run webos:install`: `webos:build`, then `ares-install --device orcflix-tv` and `ares-launch`. `--no-build` installs the last `.ipk`; `--dry-run` prints the commands.
- `bun run webos:launch` / `webos:close` / `webos:uninstall`: start, close or remove the app on the TV.
- `bun run webos:inspect`: prints a Web Inspector URL for the running app (open it in Chromium on the server; `bun run webos:inspect --open` opens it): console logs, network, DOM. `ares-log` does not support TVs, so this is the way to see logs.
- `TV_DEVICE` in `webos/.env` renames the ares device (default `orcflix-tv`).
- Remote keys: arrows, OK (Enter) and Back (keyCode 461; `appinfo.json` sets `disableBackHistoryAPI` so Back reaches the app). Back in the content goes to the sidebar; Back in the sidebar (the root screen) calls `PalmSystem.platformBack()` (or `webOS.platformBack()` with webOSTV.js), which hides the app and returns to the TV's previous screen, the webOS default for the root screen; there is no exit prompt, and the app stays suspended so it comes back quickly. In a desktop browser Back in the sidebar does nothing.
- `bun run --cwd webos icons` uses ImageMagick to resize `webos/art/orcflix-icon-512.png` to 80×80 and 130×130 and re-render `webos/art/splash.svg`. The generated PNGs are committed in `webos/app/`. The splash is the first frame of the in-app start screen (`client/src/components/StartScreen.tsx`: the logo's "O" big on `#141414`, which then slides into the ORCFLIX wordmark, ~2.2 s, until the first data is loaded; any key skips it once the data is there), so keep the two in step.
- The start screen can play a short intro sound once as the "O" lands (1.15 s), or immediately with reduced motion. None ships with OrcFlix: put your own clip at `client/src/assets/local/intro.m4a` (or `.mp3`/`.ogg`/`.wav`; the folder is gitignored) and rebuild. Without one the intro is silent. Skipping before the cue cancels it; a cue already playing finishes over the transition. Desktop browsers may silently block it under their sound autoplay policy. Only bundle audio you have the rights to, especially in a build you publish.
- `@webos-tools/cli` runs under Node or Bun. Bun resolves its `fstream` dependency's `mkdirp >=0.5` to mkdirp 3 (npm follows the CLI's shrinkwrap instead), which broke `ares-package`; `patches/fstream@1.0.12.patch` (`patchedDependencies`) adapts it.

## Running the backend for the TV

`bun run start:prod` (root or `server/`) runs the API without the watcher, with `NODE_ENV=production` and `HOST=0.0.0.0` so the TV can reach it on port 3001 (`PORT` from `server/.env`). The TV package contains its own UI. In production a systemd **user** unit owns port 3001.

```sh
mkdir -p ~/.config/systemd/user
cp deploy/systemd/orcflix-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now orcflix-server
journalctl --user -u orcflix-server -f        # logs
loginctl show-user "$USER" -p Linger            # check that it starts at boot and survives logout
```

If linger is disabled, use `sudo -n loginctl enable-linger "$USER"`. With UFW, allow the TV with `sudo -n ufw allow from <your-lan>/24 to any port 3001 proto tcp comment orcflix-tv-lan`.

The unit runs `bun src/index.ts` in `~/orcflix/server` (adjust `WorkingDirectory` if your checkout lives elsewhere; Bun from `~/.bun/bin` or mise's shims) on `0.0.0.0:3001` and restarts on failure. On the server, start the browser UI with `ORCFLIX_API=http://127.0.0.1:3001 bun run dev:client` and open `http://<server-ip>:5173/`. Other computers and the TV then share the same Drive catalog, caches and resume positions through one backend. The backend keeps resume and cache state in memory, so give each backend process its own `DATA_DIR` if you need to run an additional one.

After pulling updates to the main checkout, run `systemctl --user restart orcflix-server` to load the new server code. If the unit file changed, copy it again and run `systemctl --user daemon-reload` before restarting.

## TV browser on port 80 (survives reboots)

The TV can also open OrcFlix in its web browser at `http://<server-ip>/`, without the packaged app. That path uses three pieces, and all of them must start at boot:

1. The TV build, built for a same-origin API: `bun run build` at the root writes it (the client's `build:tv`, `VITE_API_BASE=/ vite build --mode webos`, into `client/dist-webos`) next to `client/dist`, so the two never drift apart; `bun run --cwd client build:tv` rebuilds only it. (The packaged app, `bun run webos:build`, stages its own build elsewhere.) A stale `dist-webos` keeps serving old player code to the TV's browser.
2. `vite preview --mode webos` serving it on `0.0.0.0:<port>`, run by the systemd **user** template unit `orcflix-tv-preview@<port>`. It proxies `/api` to `127.0.0.1:3001` and restores `Content-Length` from `X-Content-Length` (`client/api-proxy.ts`). It starts after `orcflix-server`, restarts on failure and runs with `--bypass-lock`, so you can run more than one port (for example 5173 and 5174).
3. Port 80 on the LAN interface redirected to 5173 with one iptables `nat PREROUTING` rule. The **system** oneshot unit `orcflix-port80` adds it at boot and removes it on stop. It does not use `iptables.service`, `iptables-save` or `netfilter-persistent`, which restore a whole saved ruleset and would clobber Docker's NAT rules.

```sh
cp deploy/systemd/orcflix-tv-preview@.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now orcflix-tv-preview@5173 orcflix-tv-preview@5174

# Set LAN_IF in the unit to the LAN interface from `ip -4 addr` first.
sudo install -m 644 deploy/systemd/orcflix-port80.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now orcflix-port80
```

Check without rebooting:

```sh
systemctl --user is-enabled orcflix-tv-preview@5173 orcflix-tv-preview@5174
systemctl --user stop orcflix-tv-preview@5173 && systemctl --user start orcflix-tv-preview@5173
curl -sI http://127.0.0.1:5173/ && curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5173/api/categories
sudo systemctl stop orcflix-port80 && sudo systemctl start orcflix-port80   # removes, then re-adds the rule
sudo iptables -t nat -S PREROUTING | grep 'dport 80'
curl -sI http://<server-ip>/                                               # from another computer on the LAN
```

The user units need linger (`loginctl show-user "$USER" -p Linger` must say `yes`). After rebuilding `client/dist-webos`, the previews serve the new files without a restart. If the unit file changes, copy it again and run `systemctl --user daemon-reload`, then restart the units.
