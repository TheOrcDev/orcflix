<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/orcflix-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/orcflix-logo-light.svg">
  <img alt="OrcFlix" src="docs/assets/orcflix-logo-light.svg" width="360">
</picture>

**Your own Netflix for the TV.** OrcFlix streams your Google Drive (or local) video library to an LG webOS TV, with posters, series, subtitles and Continue Watching, driven entirely by the remote.

<p>
  <a href="https://bun.sh"><img alt="Runtime: Bun" src="https://shieldcn.dev/badge/runtime-Bun.svg?logo=bun&amp;variant=secondary&amp;mode=light"></a>
  <a href="https://hono.dev"><img alt="Server: Hono" src="https://shieldcn.dev/badge/server-Hono.svg?logo=hono&amp;variant=secondary&amp;mode=light"></a>
  <a href="https://react.dev"><img alt="UI: React" src="https://shieldcn.dev/badge/UI-React.svg?logo=react&amp;variant=secondary&amp;mode=light"></a>
  <a href="https://www.typescriptlang.org"><img alt="Language: TypeScript" src="https://shieldcn.dev/badge/language-TypeScript.svg?logo=typescript&amp;variant=secondary&amp;mode=light"></a>
  <a href="https://vite.dev"><img alt="Build: Vite" src="https://shieldcn.dev/badge/build-Vite.svg?logo=vite&amp;variant=secondary&amp;mode=light"></a>
  <br>
  <a href="https://webostv.developer.lge.com"><img alt="TV: LG webOS" src="https://shieldcn.dev/badge/TV-LG%20webOS.svg?logo=lg&amp;variant=secondary&amp;mode=light"></a>
  <a href="docs/google-drive.md"><img alt="Source: Google Drive" src="https://shieldcn.dev/badge/source-Google%20Drive.svg?logo=googledrive&amp;variant=secondary&amp;mode=light"></a>
  <a href="https://ffmpeg.org"><img alt="Video: ffmpeg" src="https://shieldcn.dev/badge/video-ffmpeg.svg?logo=ffmpeg&amp;variant=secondary&amp;mode=light"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://shieldcn.dev/badge/license-MIT.svg?logo=lu:Scale&amp;variant=secondary&amp;mode=light"></a>
</p>

</div>

<p align="center">
  <img alt="OrcFlix home screen: hero, Continue Watching and category rows" src="docs/screenshots/home.webp" width="100%">
</p>

## What it is

OrcFlix turns a folder of videos into a Netflix-style app for the living room. Point it at a Google Drive folder (read-only) or a folder on disk: every subfolder becomes a category, movies get posters and subtitles, series get seasons and a "next episode" button, and photo and video albums are browsable too. A small Bun + Hono server does the scanning, posters, streaming and transcoding; the React client runs in any browser and is packaged as a real LG webOS app for the TV.

## Features

- **Categories from folders.** Every subfolder of the library root is a sidebar category. No settings screen: you organise by moving folders. Optional per-folder settings for labels, icons, order and poster shape, editable at runtime in Postgres (or a JSON file without a database).
- **Movies** with posters (from the folder's `poster.jpg`, or a frame grab), clean titles from release names (`The.Goblin.Code.1999.1080p.BluRay.x264` becomes `The Goblin Code`) and sidecar subtitles.
- **TV series** detected from season folders and episode names (`S01E02`, `1x02`, `Episode 3`, numbered files): one tile per series, a series screen with seasons and episodes, **Resume** / **Play next episode**, and an **Up next** countdown at the end of an episode.
- **Photo and video albums** for personal footage: subfolders become albums, with a full-screen photo viewer.
- **Continue Watching**: resume positions saved on the server, shared by every screen; a series shows once with the right episode.
- **D-pad remote navigation**: arrows, OK and Back everywhere, built on [UI SDK](https://ui-sdk.dev) roving focus and virtualized lists, laid out on a 1920x1080 stage that scales to any screen.
- **Subtitles**: `.srt`/`.vtt`/`.sub` next to the video, converted to WebVTT (also MicroDVD, told by content, and legacy Windows-1250/1252 files), with the language detected from the text when the file name doesn't say; your last language is remembered.
- **Plays (almost) anything**: the player checks the TV's real codec support and falls back from the file to a **remux** (copy the video, convert the audio) to a full **transcode** with ffmpeg, remembering what worked.
- **Supported formats**: videos `.mp4`, `.m4v`, `.mov`, `.mkv`, `.webm`, `.avi`, plus old phone and camera clips in `.3gp`/`.3g2` (H.263 + AMR) and `.mpg`/`.mpeg` (MPEG-1/2 + MP2), which always go through the ffmpeg transcode; photos `.jpg`, `.jpeg`, `.png`, `.webp`, `.heic`, `.heif`. The list lives in `server/src/media/kinds.ts`.
- **Built for slow links**: a stream cache keeps the start, end and resume point of every Drive video on disk, an optional media cache keeps whole copies on the server's SSD, high-bitrate clips (e.g. 60 Mbit/s GoPro footage) get 1080p H.264 **TV versions** that fit over Wi-Fi, and files the TV can't play as a plain MP4 (MKV with DTS or AC3, AVI) get one too: their H.264 copied as it is with AAC sound, or encoded.
- **Animated start screen** with the ORCFLIX logo.
- **LG webOS app**: packaged as an `.ipk` and installed over the network with LG's Developer Mode.

## Screenshots

| Category grid (tall posters)                                                       | Series                                                                     |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ![A movie category as a grid of tall posters](docs/screenshots/category-grid.webp) | ![A series screen with seasons and episodes](docs/screenshots/series.webp) |
| **Player**                                                                         | **Home**                                                                   |
| ![The player with its controls](docs/screenshots/player.webp)                      | ![Home with Continue Watching](docs/screenshots/home.webp)                 |

Screenshots show the generated sample library (`seed:media`), made of ffmpeg test patterns.

## Architecture

```mermaid
flowchart LR
  subgraph Sources
    D[(Google Drive<br/>read-only)]
    L[(Local folder)]
  end
  subgraph Server["server/ (Bun + Hono)"]
    S[Scanner<br/>categories, movies, series]
    P[Posters, probes,<br/>transcodes: ffmpeg]
    C[(DATA_DIR<br/>progress, posters,<br/>stream and media cache)]
  end
  subgraph Clients
    B[Browser<br/>Vite + React]
    T[LG webOS TV app<br/>packaged .ipk]
  end
  D --> S
  L --> S
  S --> P
  P --> C
  S -- "Hono RPC (/api)" --> B
  S -- "Hono RPC (/api)" --> T
```

| Package             | What it is                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`server/`](server) | Hono on Bun. Scans the library, renders posters with ffmpeg, streams with HTTP ranges, remuxes and transcodes when needed, stores resume positions. Its chained routes export `AppType`. |
| [`client/`](client) | Vite + React + [UI SDK](https://ui-sdk.dev). The TV interface, typed API calls through [Hono RPC](https://hono.dev/docs/guides/rpc) (`hc<AppType>`). Runs in a browser for development.  |
| [`webos/`](webos)   | LG webOS packaging: `appinfo.json`, icons, splash, and scripts that build, install and inspect the app with `ares-cli`.                                                                  |
| [`shared/`](shared) | `@orcflix/shared`: the API contract types used by both sides (types only).                                                                                                               |

Read more: [architecture](docs/architecture.md), [library layout](docs/library.md), [Google Drive](docs/google-drive.md), [LG webOS app](docs/webos.md), [configuration](docs/configuration.md).

## Getting started

### Prerequisites

- [Bun](https://bun.sh) 1.4 or newer (package manager, server runtime and test runner).
- [ffmpeg](https://ffmpeg.org) and ffprobe on the `PATH`.
- For the TV app: an LG webOS TV with Developer Mode, on the same network as the server.

### Run it with sample media

```sh
bun install
cp server/.env.example server/.env                 # optional; never commit it
bun run --filter @orcflix/server seed:media        # small fake library in server/.data/media
bun run dev                                        # client on http://localhost:5173, server on :3001
```

Open http://localhost:5173 and drive it with the arrow keys, Enter and Escape/Backspace (Back). To try the interface without a server: `VITE_USE_MOCK=true bun run --filter @orcflix/client dev`.

### Your own library

- **Local folder:** set `MEDIA_ROOT=/path/to/My Videos` in `server/.env`. Every subfolder becomes a category; see [library layout](docs/library.md) for how folders turn into movies, series and albums.
- **Google Drive:** create an OAuth client of type "Desktop app" in a Google Cloud project with the Drive API enabled, then set `MEDIA_SOURCE=drive`, `DRIVE_CLIENT_ID`, `DRIVE_CLIENT_SECRET` and `DRIVE_ROOT_FOLDER_NAME` (or `DRIVE_ROOT_FOLDER_ID`) in `server/.env`, and sign in once with `cd server && bun run drive:auth`. OrcFlix only asks for the `drive.readonly` scope and never changes anything in Drive; the refresh token stays in `DATA_DIR`. Details in [docs/google-drive.md](docs/google-drive.md).

### On the TV

1. Turn on Developer Mode on the TV (LG's **Developer Mode** app) and note its IP and passphrase.
2. Run the backend where the TV can reach it: `bun run start:prod` (or the systemd user unit in [`deploy/systemd/`](deploy/systemd/orcflix-server.service)).
3. `cp webos/.env.example webos/.env`, set `TV_IP`, `TV_PASSPHRASE` and `API_BASE=http://<server-ip>:3001`.
4. `bun run webos:setup`, then `bun run webos:install` builds the `.ipk`, installs it and launches OrcFlix.

The full walkthrough, including the systemd unit, is in [docs/webos.md](docs/webos.md).

## Configuration

All settings are environment variables in `server/.env` and `webos/.env`. The most used:

| Variable                                          | Default            | What it does                                                    |
| ------------------------------------------------- | ------------------ | --------------------------------------------------------------- |
| `PORT` / `HOST`                                   | `3001` / `0.0.0.0` | Where the API listens.                                          |
| `MEDIA_SOURCE`                                    | `local`            | `local` or `drive`.                                             |
| `MEDIA_ROOT`                                      | none               | Library folder for `local`.                                     |
| `DATA_DIR`                                        | `./.data`          | Progress, posters, caches, Drive sign-in.                       |
| `DRIVE_CLIENT_ID` / `DRIVE_CLIENT_SECRET`         | none               | Google OAuth "Desktop app" client.                              |
| `DRIVE_ROOT_FOLDER_NAME` / `DRIVE_ROOT_FOLDER_ID` | `My Videos`        | The Drive folder that is the library root.                      |
| `DATABASE_URL`                                    | none               | Postgres for the category settings (else `categories.json`).    |
| `STREAM_CACHE_MB`                                 | `4096`             | Stream cache cap (`0` = off).                                   |
| `MEDIA_CACHE_GB`                                  | `400`              | Whole-copy media cache cap (`0` = off).                         |
| `ORCFLIX_CACHE_MAX_BYTES`                         | `100000000000`     | Combined cap of all video caches, in bytes (LRU eviction).      |
| `MEDIA_CACHE_PREFETCH`                            | `0`                | `1` = copy every Drive video, not only videos someone played.   |
| `RENDITION_MIN_MBIT`                              | `20`               | Bitrate from which videos get a 1080p TV version (`0` = off).   |
| `READAHEAD_MIN_MBIT`                              | `32`               | Bitrate from which Drive reads use two connections (`0` = off). |
| `API_BASE`                                        | none (required)    | The backend URL compiled into the TV app.                       |

Every variable, with ffmpeg, CORS and webOS settings: [docs/configuration.md](docs/configuration.md).

## Scripts

Run from the repo root:

| Script                                                     | What it does                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `bun run dev`                                              | Server (`bun --watch`) and Vite client together.                                     |
| `bun run dev:client`                                       | Only Vite; its `/api` proxy goes to `ORCFLIX_API` (default `http://localhost:3001`). |
| `bun run build`                                            | Type-check, emit the server's API types, build the client and its TV build.          |
| `bun run test`                                             | `bun test` in `server/`, Vitest in `client/`, tests in `webos/`.                     |
| `bun run lint` / `bun run format`                          | ESLint + Prettier check / fix.                                                       |
| `bun run start:prod`                                       | The API for the TV on `0.0.0.0:3001`, no watcher.                                    |
| `bun run --filter @orcflix/server seed:media`              | Write the sample library (`--force` rewrites it).                                    |
| `bun run --filter @orcflix/server db:migrate` / `db:seed`  | Create the category settings table / upsert `server/categories.local.json` into it.  |
| `bun run webos:build`                                      | Build and check the TV `.ipk`.                                                       |
| `bun run webos:setup` / `webos:install`                    | Register the TV with ares / build, install and launch.                               |
| `bun run webos:launch` / `webos:close` / `webos:uninstall` | Control the app on the TV.                                                           |
| `bun run webos:inspect`                                    | Web Inspector URL for the app running on the TV.                                     |

## Tests

```sh
bun run test
```

Server tests build a real fake library with ffmpeg in a temp dir and run every route through `app.request(...)`; Google Drive is replaced by a fake Drive (`server/src/dev/fake-drive.ts`), so no test talks to Google. The category database is an in-memory fake, and `DATABASE_URL` is dropped for tests. Client tests run in Vitest with jsdom, including remote-key navigation.

## Project structure

```text
client/            React + UI SDK app (browser and TV build)
  src/api/         Hono RPC client (hc<AppType>)
  src/screens/     Home, category grid, media albums, series
  src/player/      Player, playback plan, subtitles, Up next
  src/platform/    Stage scaling, webOS detection, API base
server/            Bun + Hono API
  src/routes/      Media routes
  src/media/       Scanner, series, posters, transcodes, caches
  src/drive/       Read-only Google Drive source and sign-in
  src/dev/         seed:media and the fake Drive used in tests
  categories.json  Neutral default category settings (no database)
  db/migrations/   Postgres schema for the category settings
shared/            API contract types
webos/             LG webOS packaging and ares scripts
deploy/systemd/    systemd units: backend, TV preview, port-80 redirect
docs/              Detailed docs, logo and screenshots
```

## Contributing

Bun only (no npm/yarn/pnpm lockfiles), Hono routes stay chained so `AppType` keeps inferring, and `bun run build`, `bun run test` and `bun run lint` pass before every push. The working rules are in [AGENTS.md](AGENTS.md) and the product plan in [PLAN.md](PLAN.md). Never commit secrets: tokens, OAuth client secrets, `.env` files.

## License

[MIT](LICENSE) © TheOrcDev
