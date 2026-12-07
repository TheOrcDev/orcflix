-- Per-folder category settings (what server/categories.json holds when there is no database).
-- One row per direct subfolder of the library root, matched by folder name (case-insensitive).
-- Every column but folder_name is optional: NULL means "decide automatically".
CREATE TABLE IF NOT EXISTS category_settings (
  folder_name  text PRIMARY KEY,
  label        text CHECK (label IS NULL OR btrim(label) <> ''),
  icon         text CHECK (icon IS NULL OR btrim(icon) <> ''),
  poster_shape text CHECK (poster_shape IN ('wide', 'tall')),
  -- Sidebar position: categories with an order come first (ascending), then by name.
  sort_order   double precision,
  -- Wins over the automatic movies/media detection.
  kind         text CHECK (kind IN ('movies', 'media')),
  -- Not a category: the folder is never scanned.
  hidden       boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
