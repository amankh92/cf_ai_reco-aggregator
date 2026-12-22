import type {
  ItemType,
  MentionView,
  Profile,
  Sentiment,
  VideoDetail,
  VideoStatus,
  VideoSummary,
} from "../../shared/types";
import type { Extraction } from "../pipeline/gemini";
import { lookupKey } from "../resolve/key";
import { catalogUrl, type ResolvedItem } from "../resolve/types";
import { MIGRATIONS } from "./schema";

/** The part of Durable Object SqlStorage this store uses. Tests pass node:sqlite. */
export interface Sql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[]; one(): T };
}

export type Transaction = <T>(fn: () => T) => T;

interface VideoRow {
  id: string;
  url: string;
  notes: string | null;
  title: string | null;
  channel: string | null;
  duration_sec: number | null;
  status: VideoStatus;
  is_reco: number | null;
  domains: string | null;
  reason: string | null;
  fail_reason: string | null;
  workflow_id: string | null;
  submitted_at: number;
  updated_at: number;
  item_count?: number;
}

export interface VideoMeta {
  title: string;
  channel: string;
  durationSec: number;
}

/** The library id and catalog data (null = unmatched) for one extracted item. */
export interface ItemMatch {
  id: string;
  catalog: ResolvedItem | null;
}

export type LookupResult = { hit: true; item: ResolvedItem | null } | { hit: false };

const DAY = 24 * 60 * 60 * 1000;
/** Cached matches are reused for 90 days, cached misses for 7 days. Pinned rows never expire. */
const MATCH_TTL = 90 * DAY;
const MISS_TTL = 7 * DAY;

interface ItemRow {
  id: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string | null;
  resolved: number;
  status: string;
  rating: number | null;
  note: string | null;
  added_at: number;
}

function toSummary(row: VideoRow): VideoSummary {
  return {
    id: row.id,
    url: row.url,
    notes: row.notes,
    title: row.title,
    channel: row.channel,
    durationSec: row.duration_sec,
    status: row.status,
    isReco: row.is_reco === null ? null : row.is_reco === 1,
    domains: row.domains ? (JSON.parse(row.domains) as ItemType[]) : [],
    reason: row.reason,
    failReason: row.fail_reason,
    itemCount: row.item_count ?? 0,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
  };
}

const VIDEO_WITH_COUNT = `SELECT v.*, (SELECT COUNT(*) FROM mentions m WHERE m.video_id = v.id) AS item_count FROM videos v`;

/** All SQL for one user's data. Runs inside the user's Durable Object. */
export class VideoStore {
  constructor(
    private readonly sql: Sql,
    private readonly transaction: Transaction,
  ) {}

  /** Whether any video is queued or running. */
  hasActiveRuns(): boolean {
    return (
      this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM videos WHERE status IN ('queued', 'running')`).one().n > 0
    );
  }

  /**
   * Delete the whole library: videos, items, mentions, search rows and the
   * lookup cache (manual fixes too). The daily limit rows (runs, chat_turns)
   * stay, so clearing does not reset the limits.
   */
  clearAll(): { videos: number; items: number } {
    return this.transaction(() => {
      const videos = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM videos`).one().n;
      const items = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM items`).one().n;
      for (const table of ["mentions", "items_fts", "items", "lookups", "videos"]) {
        this.sql.exec(`DELETE FROM ${table}`);
      }
      return { videos, items };
    });
  }

  /** Apply migrations that have not run yet. */
  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)`);
    const row = this.sql.exec<{ version: number }>(`SELECT version FROM schema_meta`).toArray()[0];
    const current = row?.version ?? 0;
    if (current >= MIGRATIONS.length) return;
    this.transaction(() => {
      for (const migration of MIGRATIONS.slice(current)) {
        for (const statement of migration) this.sql.exec(statement);
      }
      if (row) this.sql.exec(`UPDATE schema_meta SET version = ?`, MIGRATIONS.length);
      else this.sql.exec(`INSERT INTO schema_meta (version) VALUES (?)`, MIGRATIONS.length);
    });
  }

  profile(email: string): Profile {
    const count = (table: "videos" | "items") =>
      this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
    return { email, videos: count("videos"), items: count("items") };
  }

  private videoRow(videoId: string): VideoRow | undefined {
    return this.sql.exec<VideoRow>(`${VIDEO_WITH_COUNT} WHERE v.id = ?`, videoId).toArray()[0];
  }

  getVideo(videoId: string): VideoSummary | null {
    const row = this.videoRow(videoId);
    return row ? toSummary(row) : null;
  }

  listVideos(): VideoSummary[] {
    return this.sql.exec<VideoRow>(`${VIDEO_WITH_COUNT} ORDER BY v.submitted_at DESC`).toArray().map(toSummary);
  }

  getVideoDetail(videoId: string): VideoDetail | null {
    const row = this.videoRow(videoId);
    if (!row) return null;
    const mentions = this.sql
      .exec<{
        item_id: string;
        type: ItemType;
        title: string;
        year: number | null;
        creators: string | null;
        resolved: number;
        image_url: string | null;
        timestamp_sec: number | null;
        rank: number | null;
        sentiment: Sentiment;
        quote: string | null;
      }>(
        `SELECT m.item_id, i.type, i.title, i.year, i.creators, i.resolved, i.image_url,
                m.timestamp_sec, m.rank, m.sentiment, m.quote
         FROM mentions m JOIN items i ON i.id = m.item_id
         WHERE m.video_id = ?
         ORDER BY m.timestamp_sec IS NULL, m.timestamp_sec, i.title`,
        videoId,
      )
      .toArray()
      .map(
        (m): MentionView => ({
          itemId: m.item_id,
          type: m.type,
          title: m.title,
          year: m.year,
          creators: m.creators,
          resolved: m.resolved === 1,
          imageUrl: m.image_url,
          catalogUrl: catalogUrl(m.item_id),
          timestampSec: m.timestamp_sec,
          rank: m.rank,
          sentiment: m.sentiment,
          quote: m.quote,
        }),
      );
    return { ...toSummary(row), mentions };
  }

  /** Runs started since `since` (ms). For the daily limit. */
  runsSince(since: number): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM runs WHERE started_at >= ?`, since).one().n;
  }

  /** Chat messages accepted since `since` (ms). For the daily chat limit. */
  chatTurnsSince(since: number): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_turns WHERE at >= ?`, since).one().n;
  }

  /** Record an accepted chat message once, and drop rows older than two days. */
  recordChatTurn(operationId: string, now: number): void {
    this.sql.exec(`INSERT OR IGNORE INTO chat_turns (operation_id, at) VALUES (?, ?)`, operationId, now);
    this.sql.exec(`DELETE FROM chat_turns WHERE at < ?`, now - 2 * DAY);
  }

  insertVideo(videoId: string, url: string, notes: string | null, now: number): void {
    this.sql.exec(
      `INSERT INTO videos (id, url, notes, status, submitted_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)`,
      videoId,
      url,
      notes,
      now,
      now,
    );
  }

  /** Record a new run before it starts, so callbacks can find the video by workflow id. */
  startRun(videoId: string, workflowId: string, now: number): void {
    this.transaction(() => {
      this.sql.exec(`INSERT INTO runs (workflow_id, video_id, started_at) VALUES (?, ?, ?)`, workflowId, videoId, now);
      this.sql.exec(
        `UPDATE videos SET workflow_id = ?, status = 'queued', fail_reason = NULL, updated_at = ? WHERE id = ?`,
        workflowId,
        now,
        videoId,
      );
    });
  }

  setNotes(videoId: string, notes: string | null, now: number): boolean {
    if (!this.videoRow(videoId)) return false;
    this.transaction(() => {
      this.sql.exec(`UPDATE videos SET notes = ?, updated_at = ? WHERE id = ?`, notes, now, videoId);
      this.rebuildFts(this.itemIdsForVideo(videoId));
    });
    return true;
  }

  /** Returns false when the run is no longer the video's current run. */
  setMetadata(videoId: string, workflowId: string, meta: VideoMeta, now: number): boolean {
    const row = this.videoRow(videoId);
    if (!row || row.workflow_id !== workflowId) return false;
    this.sql.exec(
      `UPDATE videos SET title = ?, channel = ?, duration_sec = ?, status = 'running', updated_at = ? WHERE id = ?`,
      meta.title,
      meta.channel,
      meta.durationSec,
      now,
      videoId,
    );
    return true;
  }

  markRunning(workflowId: string, now: number): void {
    this.sql.exec(
      `UPDATE videos SET status = 'running', updated_at = ? WHERE workflow_id = ? AND status = 'queued'`,
      now,
      workflowId,
    );
  }

  /** Mark the video of this run as failed. Returns the video id, or null for a stale run. */
  markFailed(workflowId: string, reason: string, now: number): string | null {
    const row = this.sql.exec<{ id: string; status: VideoStatus }>(
      `SELECT id, status FROM videos WHERE workflow_id = ?`,
      workflowId,
    ).toArray()[0];
    if (!row || row.status === "done" || row.status === "not_reco") return null;
    this.sql.exec(
      `UPDATE videos SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ?`,
      reason,
      now,
      row.id,
    );
    return row.id;
  }

  /**
   * Replace the video's results with this run's extraction.
   * `matches[i]` is the id and catalog data for `extraction.items[i]`.
   * Returns null when the run is stale (a newer run replaced it).
   */
  saveResults(
    videoId: string,
    workflowId: string,
    extraction: Extraction,
    matches: ItemMatch[],
    now: number,
  ): { items: number } | null {
    const row = this.videoRow(videoId);
    if (!row || row.workflow_id !== workflowId) return null;

    return this.transaction(() => {
      const previous = this.itemIdsForVideo(videoId);
      this.sql.exec(`DELETE FROM mentions WHERE video_id = ?`, videoId);

      const saved = new Set<string>();
      extraction.items.forEach((item, i) => {
        const { id, catalog } = matches[i]!;
        if (catalog) this.upsertCatalogItem(catalog, now);
        else {
          this.sql.exec(
            `INSERT INTO items (id, type, title, year, creators, resolved, added_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)
             ON CONFLICT(id) DO UPDATE SET
               year = COALESCE(items.year, excluded.year),
               creators = COALESCE(items.creators, excluded.creators)`,
            id,
            item.type,
            item.title,
            item.yearHint,
            item.creator,
            now,
          );
        }
        // Two extracted titles can match one catalog entry. Keep the first mention.
        this.sql.exec(
          `INSERT INTO mentions (item_id, video_id, timestamp_sec, rank, sentiment, quote)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          id,
          videoId,
          item.timestampSec,
          item.rank,
          item.sentiment,
          item.quote,
        );
        saved.add(id);
      });

      this.sql.exec(
        `UPDATE videos SET status = ?, is_reco = ?, domains = ?, reason = ?, fail_reason = NULL, updated_at = ?
         WHERE id = ?`,
        extraction.isReco ? "done" : "not_reco",
        extraction.isReco ? 1 : 0,
        JSON.stringify(extraction.domains),
        extraction.reason,
        now,
        videoId,
      );

      // Items from the old run that no video mentions now, and that the user never touched.
      const dropped = previous.filter((id) => !saved.has(id));
      for (const id of dropped) {
        this.sql.exec(
          `DELETE FROM items WHERE id = ?
             AND NOT EXISTS (SELECT 1 FROM mentions WHERE item_id = ?)
             AND status = 'saved' AND rating IS NULL AND note IS NULL`,
          id,
          id,
        );
      }
      this.rebuildFts([...new Set([...previous, ...saved])]);
      return { items: saved.size };
    });
  }

  // ---- Lookup cache ---------------------------------------------------------

  getLookup(key: string, now: number): LookupResult {
    const row = this.sql
      .exec<{ item_id: string | null; payload: string | null; created_at: number; pinned: number }>(
        `SELECT item_id, payload, created_at, pinned FROM lookups WHERE key = ?`,
        key,
      )
      .toArray()[0];
    if (!row) return { hit: false };
    const ttl = row.item_id ? MATCH_TTL : MISS_TTL;
    if (!row.pinned && now - row.created_at > ttl) return { hit: false };
    if (!row.item_id || !row.payload) return { hit: true, item: null };
    return { hit: true, item: JSON.parse(row.payload) as ResolvedItem };
  }

  /** Cache a pipeline result. Never replaces a row the user pinned. */
  putLookup(key: string, item: ResolvedItem | null, now: number): void {
    this.sql.exec(
      `INSERT INTO lookups (key, item_id, payload, created_at, pinned) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(key) DO UPDATE SET item_id = excluded.item_id, payload = excluded.payload,
         created_at = excluded.created_at
       WHERE lookups.pinned = 0`,
      key,
      item?.id ?? null,
      item ? JSON.stringify(item) : null,
      now,
    );
  }

  // ---- Fix match ------------------------------------------------------------

  getItem(itemId: string): ItemRow | null {
    return this.sql.exec<ItemRow>(`SELECT * FROM items WHERE id = ?`, itemId).toArray()[0] ?? null;
  }

  /**
   * Point an item at another catalog entry (`target`), or unmatch it
   * (`target` null, the item becomes `rawId`). Mentions, the user's status,
   * rating and note move to the new id. Lookups that gave the old id now give
   * the new one and are pinned, so a re-analyze keeps the user's choice.
   * Returns the new id, or null when the item does not exist.
   */
  relinkItem(itemId: string, target: ResolvedItem | null, rawId: string, now: number): string | null {
    const old = this.getItem(itemId);
    if (!old) return null;
    const newId = target ? target.id : rawId;

    this.transaction(() => {
      if (target) this.upsertCatalogItem(target, now);
      else if (newId !== itemId) {
        this.sql.exec(
          `INSERT INTO items (id, type, title, year, creators, resolved, added_at)
           VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT(id) DO NOTHING`,
          newId,
          old.type,
          old.title,
          old.year,
          old.creators,
          old.added_at,
        );
      }

      if (newId !== itemId) {
        // Carry the user's own fields to the new row when it has none.
        this.sql.exec(
          `UPDATE items SET status = ?, rating = ?, note = ?, added_at = MIN(added_at, ?)
           WHERE id = ? AND status = 'saved' AND rating IS NULL AND note IS NULL`,
          old.status,
          old.rating,
          old.note,
          old.added_at,
          newId,
        );
        this.sql.exec(
          `INSERT INTO mentions (item_id, video_id, timestamp_sec, rank, sentiment, quote)
           SELECT ?, video_id, timestamp_sec, rank, sentiment, quote FROM mentions WHERE item_id = ?
           ON CONFLICT DO NOTHING`,
          newId,
          itemId,
        );
        this.sql.exec(`DELETE FROM mentions WHERE item_id = ?`, itemId);
        this.sql.exec(`DELETE FROM items WHERE id = ?`, itemId);
        this.sql.exec(`DELETE FROM items_fts WHERE item_id = ?`, itemId);
      }

      const payload = target ? JSON.stringify(target) : null;
      const pointTo = target ? target.id : null;
      this.sql.exec(
        `UPDATE lookups SET item_id = ?, payload = ?, created_at = ?, pinned = 1 WHERE item_id = ?`,
        pointTo,
        payload,
        now,
        itemId,
      );
      // An unmatched item has no lookup row that names it. Its fields hold the
      // extracted title, creator and year, so its key can be rebuilt.
      if (old.resolved === 0) {
        const key = lookupKey({ type: old.type, title: old.title, yearHint: old.year, creator: old.creators });
        this.sql.exec(
          `INSERT INTO lookups (key, item_id, payload, created_at, pinned) VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(key) DO UPDATE SET item_id = excluded.item_id, payload = excluded.payload,
             created_at = excluded.created_at, pinned = 1`,
          key,
          pointTo,
          payload,
          now,
        );
      }
      this.rebuildFts([newId]);
    });
    return newId;
  }

  /** Insert or refresh a catalog item. Catalog fields win; the user's fields stay. */
  private upsertCatalogItem(c: ResolvedItem, now: number): void {
    this.sql.exec(
      `INSERT INTO items (id, type, title, year, creators, genres, synopsis, image_url, external_ids, resolved, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(id) DO UPDATE SET
         type = excluded.type, title = excluded.title, year = excluded.year,
         creators = excluded.creators, genres = excluded.genres, synopsis = excluded.synopsis,
         image_url = excluded.image_url, external_ids = excluded.external_ids, resolved = 1`,
      c.id,
      c.type,
      c.title,
      c.year,
      c.creators.length ? c.creators.join(", ") : null,
      c.genres.length ? c.genres.join(", ") : null,
      c.synopsis,
      c.imageUrl,
      JSON.stringify(c.externalIds),
      now,
    );
  }

  private itemIdsForVideo(videoId: string): string[] {
    return this.sql
      .exec<{ item_id: string }>(`SELECT item_id FROM mentions WHERE video_id = ?`, videoId)
      .toArray()
      .map((r) => r.item_id);
  }

  /** Rewrite the FTS rows of these items. Context = mention quotes + notes of those videos. */
  private rebuildFts(itemIds: string[]): void {
    for (const id of itemIds) {
      this.sql.exec(`DELETE FROM items_fts WHERE item_id = ?`, id);
      const item = this.sql.exec<{
        title: string;
        creators: string | null;
        genres: string | null;
        synopsis: string | null;
      }>(`SELECT title, creators, genres, synopsis FROM items WHERE id = ?`, id).toArray()[0];
      if (!item) continue;
      const context = this.sql
        .exec<{ quote: string | null; notes: string | null }>(
          `SELECT m.quote, v.notes FROM mentions m JOIN videos v ON v.id = m.video_id WHERE m.item_id = ?`,
          id,
        )
        .toArray()
        .flatMap((r) => [r.quote, r.notes])
        .filter((s): s is string => !!s)
        .join("\n");
      this.sql.exec(
        `INSERT INTO items_fts (item_id, title, creators, genres, synopsis, context) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        item.title,
        item.creators ?? "",
        item.genres ?? "",
        item.synopsis ?? "",
        context,
      );
    }
  }
}
