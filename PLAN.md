# OrcFlix plan

## What it is

A Netflix-style TV app for your own videos: a folder on Google Drive (read-only) or on disk.
Built for a few hundred GB of mixed content: camera clips (GoPro), movies, cartoons and photos.

## Architecture

### Client

- React + UI SDK (https://ui-sdk.dev). Use behaviors such as `createRovingFocus`, `createVirtualizer`, `createTypeahead`. UI SDK ships an agent skill; use it.
- Packaged as a real LG webOS app (LG TV). Installed through LG Developer Mode + ares-cli (`ares-setup-device`, `ares-install`) over Wi-Fi from the server.
- Must also run in a normal browser for development.
- Talks to the backend through Hono RPC (`hc<AppType>`): request and response types come straight from the server's routes.

### Backend (a Linux box on the LAN: many CPU cores, no GPU needed)

- Bun + Hono: Bun is the runtime, package manager (one `bun.lock` for the workspace) and server test runner (`bun test`); the API is a Hono app served by `Bun.serve`. Its chained routes export `type AppType` for the client.
- Holds the Google Drive auth (OAuth Desktop client, `drive.readonly` only, refresh token in `DATA_DIR`). The TV never signs in to Google.
- Media sources behind one `MediaSource` interface, picked with `MEDIA_SOURCE`: `local` (a folder on disk, for dev) or `drive` (read-only Google Drive).
- Shows exactly one root folder (`DRIVE_ROOT_FOLDER_NAME` on Drive, `MEDIA_ROOT` locally); every direct subfolder is a category, found on each scan. The owner organises the library by moving folders on Drive; there is no in-app folder picker or settings screen (the picker was built and then removed). Loose files in the root belong to no category.
- Category settings are optional, per folder name: `label`, `icon`, `posterShape`, `order`, `kind`, and `hidden` (never scanned: old backups, private folders). They live in Postgres (`category_settings`, `DATABASE_URL`) and are editable at runtime; without a database, the neutral defaults in `server/categories.json` apply.
- Two kinds of category, detected from the folder name and content, or set with `kind`:
  - **movies** (Movies, Shows, Cartoons): a movie is a loose video or a movie folder (one video, its poster image `poster`/`folder`/`cover`/the only image, and its subtitles). A series folder (season folders, episode names, or several videos that are not one movie with extras or parts) is one tile with its own poster; its videos are episodes. Other folders with several videos give one item per video. Images are never items.
  - **media** (GoProVideos, Photos): photos and videos together, browsed as albums (subfolders).
- ffmpeg posters/thumbnails: a movie folder's own poster image when it has one, else a frame grab; photo posters from Drive's thumbnails, on their own queue.
- Streaming with HTTP range requests (seeking): local files via `Bun.file()`, sliced per Range and sent as `206` (sendfile, no Node streams); Drive files by passing the Range to Drive and streaming the answer through.
- ffmpeg reads Drive files through a loopback-only ranged proxy on the backend, so probes and posters fetch only the bytes they need.
- CPU transcode only when the LG TV cannot play the file natively (H.264/HEVC in MP4 plays directly).
- Stores resume positions (continue watching).

## UI (1920x1080)

- **Left sidebar, ALWAYS open:** big ORCFLIX logo, then Home and the movie categories (Movies, Shows, Cartoons, ...), then the media categories (GoPro, Photos, ...) under their own **Media** label: one per subfolder of the root folder. No settings screen. Icons + labels. The current category stays highlighted, even while focus is in the content.
- **Right side:**
  - Hero for the focused item: backdrop, title, Play / Resume.
  - Rows: Continue Watching, one row per category, Recently Added.
  - Opening a movie category shows a full poster grid (~6 per row).
  - Opening a media category shows its albums (subfolders) and its own photos and videos in one grid; Enter opens an album (breadcrumb), a photo (full-screen viewer, Left/Right through the album) or a video (player); Back goes up one album.
- Focused poster scales up with a red outline.
- D-pad: Left from content goes to the sidebar, Right returns to where you were.
- Poster shape: wide 16:9 by default, `tall` 2:3 per category through the category settings. Movies, Shows and Cartoons use tall tiles. Folder images and frame grabs fill tall tiles, with a center crop when needed. Wide category tiles fit folder images whole over a blurred fill. Mixed Home rows use wide tiles and fit portrait art whole. The hero shows portrait art beside the title over a blurred backdrop.

## Subtitles (v1)

- Sidecar files in the movie's folder, matched by filename: `Movie.srt`, `Movie.en.srt`, `Movie.sr.srt`, `.vtt`. In a movie folder every subtitle file belongs to its one video, whatever its name (`Pirate Cove.en.srt`, `English.srt`).
- Backend converts SRT to WebVTT.
- Auto-loaded; language picker in the player; choice remembered.
- Larger, TV-friendly styling (size + shadow).

## Out of v1

- Search.
- LG Content Store publishing.

## Working rules

- Work in small slices. Sub-agents commit and push directly to `main` after each small slice. No PRs.
- Never commit secrets: tokens, keys, OAuth client secrets, `.env` files, Drive credentials. Keep them out of the repo and out of logs.
- Keep `main` working: run `bun run build`, `bun run test` and `bun run lint` before each push.
- Stack rules for every thread are in [AGENTS.md](AGENTS.md).
