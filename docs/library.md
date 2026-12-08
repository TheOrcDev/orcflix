# Library layout

OrcFlix shows exactly one root folder: `MEDIA_ROOT` for `MEDIA_SOURCE=local`, the Drive folder named `DRIVE_ROOT_FOLDER_NAME` (e.g. `My Videos`) or `DRIVE_ROOT_FOLDER_ID` for `drive`. You organise the library by moving folders (on Drive or on disk); a rescan (`SCAN_TTL_SEC`, default 10 min, or `POST /api/rescan`) picks the changes up. There is no in-app settings screen or folder picker any more (it was removed; a leftover `DATA_DIR/library.json` is ignored and can be deleted).

```text
<root>/
  notes.mp4                      loose files in the root: not in any category, never listed
  Movies/                        every direct subfolder is a category (sidebar entry)
    Loose Movie.mkv              a loose video: an item, titled from the file name
    Loose Movie.jpg              ...its poster, when named like the video
    Pirate Cove/                 a movie folder: a folder with exactly one video
      Pirate.Cove.1953.mkv         the item, titled "Pirate Cove" (the folder's name)
      poster.jpg                   its poster (see below)
      Pirate Cove.en.srt           its subtitles: every .srt/.vtt/.sub in the folder
    Classics/                    a folder without exactly one video is walked into,
      Lark and the Toad/         so movie folders can be grouped in plain folders
    Moss Knight/                 a series (see Series below): one tile, poster.jpg its poster
      poster.jpg
      Season 1/                    seasons from 'Season N' / 'Sezona N' folders
        Moss.Knight.S01E01.mkv     an episode: "Moss Knight – S1 E1", its own frame grab
        Moss.Knight.S01E01.en.srt    subtitles matched by file name
    Clips/                       other folders with several videos (not a series):
      a.mkv                        each video is an item, titled "Clips – a"
  GoProVideos/                   a media category: every image and video is an item
  Private/                       a folder hidden by an override (never scanned)
```

- **Category ids** are slugs of the folder name (`Movies` -> `movies`, `Family Photos` -> `family-photos`, accents dropped), made unique with `-2`, `-3` in name order (`home` is the client's, so a folder `Home` is `home-2`). Ids do not depend on the overrides.
- **Order:** folders with an `order` override first (ascending), then the rest by name, case-insensitive.
- **Movie item order:** the server sorts movie categories A to Z by clean display title (including leading articles), using case-insensitive Serbian Latin collation and natural numbers, then by year (earliest first, unknown last) and id before paging.
- **Kinds:** a category is `movies` (films, shows, cartoons) or `media` (photos and personal clips). Decided per category: the `kind` override; else the folder name when it says (`movies`/`films`/`filmovi`/`cartoons`/`crtani`/`shows`/`series`/`serije`/`tv` -> movies; `photos`/`pictures`/`images`/`slike`/`gopro…`/`camera`/`videos`/`clips` -> media); else the content: no videos -> media; more than 3 images per video (movie-folder posters not counted) -> media; otherwise movies when at least half of the videos look like movies (alone in their folder, or with subtitles, or 40+ minutes long, or in a folder with season folders or episode names) and are not known to be under 10 minutes, else media.
- **Movie categories:** images are never items. A movie folder's poster is `poster.*`, else `folder.*`, else `cover.*`, else an image named like the video, else the folder's only image (`.jpg`/`.jpeg`/`.png`/`.webp`, names case-insensitive, `jpg` before `png` before `webp`); with several other images and none of those names, or none at all, a frame of the video is used. Its subtitles are all subtitle files in the folder: names matching the video parse as usual, others take the language from their trailing tags (`Pirate Cove.sr.forced.srt` -> Serbian (forced)) or from the whole name (`English.srt`), else `Default`.
- **Clean titles:** in movie categories the title is the movie folder's name (else the file's) without release junk (`server/src/media/title.ts`, `cleanTitle`): extension, dots/underscores, `[...]` groups, `(...)` groups of junk, and everything from the first resolution/source/codec/audio/language/release-group tag or the last plausible year (1900..next year, only with a title in front of it) on: `Grumble Brrip 2024` -> `Grumble`, `The.Goblin.Code.1999.1080p.BluRay.x264-GROUP` -> `The Goblin Code`, `1905.2019.720p.HDRip` -> `1905`, `Sky Hunter 2049 (2017) HEVC 10bit` -> `Sky Hunter 2049`. The year goes to `MediaItem.year`, never the title. All-lowercase names (and all-caps release names) get title case; anything else keeps its case. If nothing is left, the name with dots/underscores as spaces is used. Media categories keep file names as they are (only the extension and dots/underscores go).
- **Series** (movie categories only, `server/src/media/series.ts`): a folder below the category folder is a series when (1) it has a season folder with videos (`Season 1`, `Sezona 2`, `S3`, `Season 1 (2001)`, `Volume 1`), or (2) a video in it is named with a season (`S01E02`, `1x02`) or with a leading number and an episode word (`001 - Epizoda 1 - ...`; one such video is enough, so a series whose upload has just started is already one), or two are numbered as episodes or volumes (`Episode 3`, `Epizoda 3`, `E03`, `Vol 2`), or (3) it holds three or more videos side by side that are numbered in sequence (`001 - ...`, `02. ...`), or that are not one movie with extras or parts: none named as an extra (trailer, sample, featurette, making of, behind the scenes, deleted scenes, interview, bonus), not every one a part (`CD1`, `Part 2`, `Disc 1`, `1of2`, up to 4 files), not every one known to run 70+ minutes (a film collection) and not one 40+ minute video with others under a third of its length (a film with unnamed extras). Two plain videos (a film and its trailer, a film in two parts) stay separate items, a folder named like extras (`Extras`, `Featurettes`) is never a series by rule 3, and loose videos in the category folder are always movies. Every video under a series folder is an episode. Seasons: the season folder, else the `S02E01`/`2x01` in the name; videos with neither in a series that has seasons go to **Specials** (as does a `Specials` folder), other subfolders become groups named after them, after the seasons; a series without seasons has one group, **Episodes**. Episodes are ordered by number (`S01E10` after `S01E02`), then by name. Only what is there is listed: empty season folders get no season, missing numbers and seasons are not filled in, and episodes that turn up in a later scan slot in with their own (file) ids, so positions saved meanwhile stay. Labels: `S1 E2 · The Princess` (series with seasons), `E1 · Mila` (without), `S1 E2` / `Episode 136` when the name has no title, `Volume 3`, else the cleaned name; the series name, `Epizoda N` and release junk (`cleanTitle`) are dropped from the title. An episode's `title` is `<series> – <label>` (`Moss Knight – S1 E2 · The Princess`), and `item.episode` carries `seriesId`, `seriesTitle`, `season`, `seasonLabel`, `number`, `episodeTitle` and `label`. Multi-video folders that are not a series keep the old titles, using the nearest folder that is not a season folder (`Show – Clip`). The series' title and year come from its folder name like a movie's; its id is `sha256("<source>:series:<folder ref>")` (Drive: the folder id, so it survives moves), while episodes keep their file's item id, so resume positions survive. Its poster is the series folder's `poster.*`/`folder.*`/`cover.*`, an image named like the folder, or its only image, made like a movie folder's poster under the same versioned URL scheme (`/api/items/<seriesId>/poster?shape=<category shape>&v=<format>.<hash>`); without one, a frame of its first episode. Episodes get 16:9 frame grabs (`shape=wide`) whatever the category's shape.
- **Media categories:** every image and video, at any depth, is an item (titles from file names, frame-grab posters, sidecar subtitles by file name). Their subfolders are **albums** (trips, days): `GET /api/categories/:id/album?album=<albumId>` (`Album`: `name`, `breadcrumb` from the top, `albums` with `itemCount` and a `coverUrl`, and the folder's own `items`; no `album` = the top, id `''`). Albums and items are sorted by name, numbers as numbers (`Day 2` before `Day 10`, camera files in shooting order); `/api/categories/:id/items` stays the flat list (newest first) for the Home rows. Movie categories answer the album route with one level: every item, no albums.
- **Photo posters** render on their own small queue (2 at a time), so scrolling a big album never holds up movie posters or probes. On Drive they are made from Drive's own thumbnail (`thumbnailLink` from the listing, fetched read-only at 800 px; only `*.googleusercontent.com` is ever called), not the full photo; without a thumbnail the photo is read through the loopback proxy. Nothing is rendered at scan time: a poster is made the first time the grid shows it.
- **Posters** go through the usual `GET /api/items/:id/poster` for the poster grid, the rows and the hero alike. A folder image is read through the source (local file, or a read-only ranged Drive download through the loopback proxy). It fills a tall 2:3 tile with a center crop when needed. In a wide 16:9 category the whole image fits over a blurred fill. Frame grabs fill either shape with a center crop, including when a folder image is unreadable. Use the item's `posterUrl` (`/api/items/:id/poster?shape=<shape>&v=<format>.<hash>`): `v` is a constant format number (`POSTER_FORMAT` in `server/src/media/posters.ts`, bumped to re-render every poster after a renderer change) plus a hash of the poster's source: a folder image's ref and version (Drive file id + `md5Checksum`, local path + mtime + size) and its fit, else the video's ref and version plus the frame-grab settings (photos: the photo's). So `v` changes when a poster image is added, replaced or removed, or the video changes, and stays the same across rescans and restarts otherwise. Posters are cached in `DATA_DIR/posters/<itemId>-<shape>-<v>.jpg`; writing a new version deletes the item's older files. Cache headers: a good poster under its current `v` is `public, max-age=31536000, immutable`; any other `v` (an old URL) gets the current poster with `no-cache` and an `ETag`; a failure (`500`) and a stand-in are `no-store`. Stand-ins are a frame grab used because the folder image is unreadable, a grab made before the duration is known, or a grab that is still black/flat after trying 10%, 25% and 50% of the video: they are served but not kept, and rendered again after 10 minutes or a rescan (as are failures). Items and series tiles carry `posterShape`, the shape of the image at `posterUrl` (the category's; `wide` for episodes; left out by older servers, where clients use the category's). Every Home row sizes each tile by it, so Continue Watching and Recently Added can mix shapes: a row with a tall poster is a tall row's height (264 px) and its wide tiles grow to that height at 16:9 (469 px), so frames line up top and bottom and nothing is cropped or letterboxed; a row of wide tiles only stays 180 px. The hero uses the item's shape, with a blurred backdrop and a separate portrait image beside the title for tall categories.
- **Item ids** stay `sha256("<source>:<ref>")` of the video, independent of the category and the folder title: on Drive the ref is the file id, so moving a movie folder to another category keeps its id and resume position. Locally the ref is the path under `MEDIA_ROOT`, so a moved file is a new item there.
- **Safety:** local scans never follow symlinks (to files or folders, inside or outside the root), refs are resolved inside `MEDIA_ROOT` only and category folders must be plain direct children of it. On Drive, finding the root by name is the only query not scoped to it; everything else lists `'<id>' in parents` for the root or a folder found under it, and only the root's own subfolders can be scanned.

## Category settings

Optional, keyed by folder name (exact, else case-insensitive). Every field is optional. They come from one of two places:

- **Postgres** (`DATABASE_URL` set): the `category_settings` table, one row per folder (`folder_name`, `label`, `icon`, `poster_shape`, `sort_order`, `kind`, `hidden`). Any Postgres works; the server talks to it with `@neondatabase/serverless` over HTTPS ([Neon](https://neon.tech)), so a free Neon database is the easy choice.
- **`server/categories.json`** (no `DATABASE_URL`): neutral defaults that ship with the repo (Movies, Shows, Cartoons, GoProVideos, Home Videos, Photos). `CATEGORIES_FILE` points at another file. A missing file means no settings; a broken one stops the server with an error; unknown keys are ignored with a warning.

The file format (also what `db:seed` reads):

```json
{
  "Movies": { "icon": "film", "order": 1, "posterShape": "tall" },
  "Cartoons": { "label": "Kids", "icon": "smile", "order": 3, "posterShape": "tall" },
  "GoProVideos": { "label": "GoPro", "icon": "camera", "order": 4 },
  "Private": { "hidden": true }
}
```

- `label`: sidebar name (default: the folder name).
- `icon`: `film`, `tv`, `smile`, `heart`, `camera`, `image`, `folder` (default: guessed from the name, else `film` for movies and `folder` for media).
- `posterShape`: `wide` (16:9, default) or `tall` (2:3).
- `order`: a number; ordered folders come first.
- `kind`: `movies` or `media`, instead of the detection above.
- `hidden: true`: not a category, and the folder is never scanned (old backups, documents, private folders).

### Using the database

```sh
# server/.env: DATABASE_URL=postgresql://...  (a secret: never commit it)
bun run --filter @orcflix/server db:migrate   # creates the table (server/db/migrations, schema only)
cp server/categories.json server/categories.local.json   # then make it yours (gitignored)
bun run --filter @orcflix/server db:seed      # upserts categories.local.json into the table
```

`db:seed` only inserts or replaces the folders in the file; rows for other folders stay. After that, edit rows directly (SQL editor, `psql`):

```sql
UPDATE category_settings SET label = 'Kids' WHERE folder_name = 'Cartoons';
```

- **Runtime changes:** the server reloads the table every `CATEGORIES_TTL_SEC` (default 30 s, on the next API request after that, in the background) and right away on `POST /api/rescan`. When something changed it rescans the library, so a new label, order or hidden folder shows up without a restart or rebuild (the previous scan is served meanwhile).
- **No database, or it is down:** without `DATABASE_URL` the defaults file is used. If the database cannot be reached the server logs one warning and keeps going: with the defaults before the first good answer, with the last settings it read after that. It retries every `CATEGORIES_TTL_SEC`.
- `GET /api/categories` is the same in every case.
