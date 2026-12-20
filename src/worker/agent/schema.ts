/**
 * SQLite schema for one user's UserAgent Durable Object.
 * Each entry is one migration. Never edit a shipped entry: add a new one.
 * Pi keeps its own tables (prefix `pi_`) in the same database.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  // v1
  [
    `CREATE TABLE videos (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      notes TEXT,
      title TEXT,
      channel TEXT,
      duration_sec INTEGER,
      status TEXT NOT NULL,
      is_reco INTEGER,
      domains TEXT,
      reason TEXT,
      fail_reason TEXT,
      workflow_id TEXT,
      submitted_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE items (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      year INTEGER,
      creators TEXT,
      genres TEXT,
      synopsis TEXT,
      image_url TEXT,
      external_ids TEXT,
      resolved INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'saved',
      rating INTEGER,
      note TEXT,
      added_at INTEGER NOT NULL
    )`,
    `CREATE TABLE mentions (
      item_id TEXT NOT NULL REFERENCES items(id),
      video_id TEXT NOT NULL REFERENCES videos(id),
      timestamp_sec INTEGER,
      rank INTEGER,
      sentiment TEXT NOT NULL,
      quote TEXT,
      PRIMARY KEY (item_id, video_id)
    )`,
    `CREATE INDEX mentions_by_video ON mentions(video_id)`,
    // A normal (not contentless) FTS5 table, so rows can be replaced when an
    // item, a mention or a video's notes change. The data per user is small.
    `CREATE VIRTUAL TABLE items_fts USING fts5(
      item_id UNINDEXED,
      title,
      creators,
      genres,
      synopsis,
      context,
      tokenize = 'porter unicode61'
    )`,
    `CREATE TABLE lookups (
      key TEXT PRIMARY KEY,
      item_id TEXT,
      payload TEXT,
      created_at INTEGER NOT NULL
    )`,
  ],
  // v2: one row per pipeline run, for the daily limit. Lookup by workflow id.
  [
    `CREATE TABLE runs (
      workflow_id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL,
      started_at INTEGER NOT NULL
    )`,
    `CREATE INDEX runs_by_time ON runs(started_at)`,
    `CREATE INDEX videos_by_workflow ON videos(workflow_id)`,
  ],
  // v3: lookups the user fixed by hand never expire. Find lookups by item for relinks.
  [
    `ALTER TABLE lookups ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX lookups_by_item ON lookups(item_id)`,
  ],
  // v4: one row per accepted chat message, for the daily chat limit.
  [
    `CREATE TABLE chat_turns (
      operation_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    )`,
    `CREATE INDEX chat_turns_by_time ON chat_turns(at)`,
  ],
];
