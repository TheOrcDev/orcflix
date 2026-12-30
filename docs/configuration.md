# Configuration

OrcFlix is configured with environment variables. The server reads them from `server/.env` (Bun loads it itself; copy [`server/.env.example`](../server/.env.example)), the webOS scripts from `webos/.env` (copy [`webos/.env.example`](../webos/.env.example)). Both `.env` files are gitignored: never commit them. Relative paths resolve against the `server/` folder.

## Server (`server/.env`)

### Basics

| Variable             | Default                  | What it does                                                                                                                                   |
| -------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`               | `3001`                   | Port the API listens on.                                                                                                                       |
| `HOST`               | `0.0.0.0`                | Address to bind. `bun run start:prod` and the systemd unit force `0.0.0.0` so the TV can reach it.                                             |
| `SERVER_ENGINE`      | `node`                   | `node` serves Hono through Bun's `node:http` (keeps `Content-Length` on streamed Drive bodies, which the LG TV needs); `bun` uses `Bun.serve`. |
| `MEDIA_SOURCE`       | `local`                  | `local` (a folder on disk) or `drive` (Google Drive, read-only).                                                                               |
| `MEDIA_ROOT`         | none                     | The library folder for `MEDIA_SOURCE=local`. The example points it at the generated dev library, `./.data/media`.                              |
| `DATA_DIR`           | `./.data`                | Resume positions, probe cache, posters, caches, the Drive sign-in.                                                                             |
| `DATABASE_URL`       | none                     | Postgres with the category settings, see [library.md](library.md#category-settings). Secret: keep it in `server/.env` only.                    |
| `CATEGORIES_TTL_SEC` | `30`                     | How often the category settings are reloaded from the database.                                                                                |
| `CATEGORIES_FILE`    | `./categories.json`      | Category settings when there is no database (neutral defaults ship in the repo).                                                               |
| `SCAN_TTL_SEC`       | `600`                    | How long a library scan is reused before the next one. `POST /api/rescan` forces one.                                                          |
| `CORS_ORIGINS`       | TV app + Vite dev server | Comma-separated origins allowed to call `/api` cross-origin, e.g. `null,file://,http://localhost:5173,http://<server-ip>:5173`.                |

### ffmpeg

| Variable                | Default   | What it does                                                                              |
| ----------------------- | --------- | ----------------------------------------------------------------------------------------- |
| `FFMPEG_PATH`           | `ffmpeg`  | ffmpeg binary.                                                                            |
| `FFPROBE_PATH`          | `ffprobe` | ffprobe binary.                                                                           |
| `FFMPEG_CONCURRENCY`    | `4`       | Probes and poster renders at once.                                                        |
| `TRANSCODE_CONCURRENCY` | `2`       | Live transcodes/remuxes at once; more requests wait 5 s, then get `503`.                  |
| `RENDITION_MIN_MBIT`    | `20`      | Videos at or above this average bitrate get a 1080p H.264 "TV version". `0` turns it off. |
| `RENDITION_THREADS`     | `12`      | x264 threads for TV versions (run under `nice -n 19`).                                    |

### Google Drive

See [google-drive.md](google-drive.md) for the setup and how the caches work.

| Variable                  | Default        | What it does                                                                                                                                                                                     |
| ------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DRIVE_CLIENT_ID`         | none           | OAuth client id (type "Desktop app"). Required for `drive`.                                                                                                                                      |
| `DRIVE_CLIENT_SECRET`     | none           | Its client secret. Keep it in `server/.env` only.                                                                                                                                                |
| `DRIVE_ROOT_FOLDER_NAME`  | `My Videos`    | Name of the Drive folder that is the library root. Set this (or the id) to your folder.                                                                                                          |
| `DRIVE_ROOT_FOLDER_ID`    | none           | The root folder's id; wins over the name.                                                                                                                                                        |
| `DRIVE_API_CONCURRENCY`   | `4`            | Drive API calls at once while scanning.                                                                                                                                                          |
| `STREAM_CACHE_MB`         | `4096`         | Disk cap for the stream cache (the start and end of every video and the bytes at each resume position). `0` turns it off.                                                                        |
| `MEDIA_CACHE_GB`          | `400`          | Disk cap (GiB) for whole copies of Drive videos, served like local files. `0` turns it off.                                                                                                      |
| `ORCFLIX_CACHE_MAX_BYTES` | `100000000000` | Combined cap in bytes for `media-cache`, `renditions` and `stream-cache` (100 GB). Least recently used files that are not being read or written are evicted. `0` stores nothing in these caches. |
| `MEDIA_CACHE_PREFETCH`    | `0`            | `1` restores copying every Drive video and making every TV version after scans, within the combined cap. By default only videos someone played are copied.                                       |
| `READAHEAD_MIN_MBIT`      | `32`           | Videos at or above this bitrate are read from Drive on two connections. `0` turns it off.                                                                                                        |

## Client (Vite)

| Variable        | Default                   | What it does                                                                                                                       |
| --------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ORCFLIX_API`   | `http://localhost:3001`   | Where the Vite dev server proxies `/api`.                                                                                          |
| `VITE_USE_MOCK` | unset                     | `true` serves a generated mock catalog, no server needed.                                                                          |
| `VITE_API_BASE` | required for the TV build | The backend the TV build talks to (`http://<host>:<port>`, or `/` behind `vite preview`). The webOS build sets it from `API_BASE`. |

## webOS (`webos/.env`)

See [webos.md](webos.md).

| Variable        | Default        | What it does                                                                                    |
| --------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| `TV_IP`         | asked          | The TV's IP address, shown in the Developer Mode app.                                           |
| `TV_PASSPHRASE` | asked (hidden) | The 6-character passphrase from the Developer Mode app. Secret.                                 |
| `TV_DEVICE`     | `orcflix-tv`   | Name of the ares device.                                                                        |
| `API_BASE`      | required       | Where the TV app finds the backend, e.g. `http://<server-ip>:3001`. The build stops without it. |
