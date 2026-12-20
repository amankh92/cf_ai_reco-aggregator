import type { ItemType } from "../../shared/types";
import { catalogUrl } from "../resolve/types";
import type { Sql } from "./store";

export const ITEM_STATUSES = ["saved", "want", "done", "dropped"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export interface SearchHit {
  id: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string | null;
  status: ItemStatus;
  snippet: string;
}

export interface FilterInput {
  type?: ItemType;
  genre?: string;
  creator?: string;
  yearFrom?: number;
  yearTo?: number;
  status?: ItemStatus;
  channel?: string;
  sentiment?: "recommend" | "neutral" | "against";
  sort?: "recent" | "year" | "title" | "mentions" | "rating";
  limit?: number;
}

export type StatsGroup = "type" | "genre" | "decade" | "channel" | "status" | "sentiment" | "creator";

const clampLimit = (limit: number | undefined, max: number, fallback: number) =>
  Math.max(1, Math.min(max, Math.floor(limit ?? fallback)));

/** LIKE pattern with %, _ and \ escaped. */
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Read and update queries for the chat tools. Fixed, parameterized SQL only:
 * the model never sends SQL. One user's database, so every row is the user's.
 */
export class Library {
  constructor(private readonly sql: Sql) {}

  /** FTS5 search with bm25 rank. Throws on invalid FTS syntax; the tool reports it to the model. */
  search(query: string, opts: { type?: ItemType; status?: ItemStatus; limit?: number } = {}): SearchHit[] {
    const where = ["items_fts MATCH ?"];
    const args: unknown[] = [query];
    if (opts.type) {
      where.push("i.type = ?");
      args.push(opts.type);
    }
    if (opts.status) {
      where.push("i.status = ?");
      args.push(opts.status);
    }
    args.push(clampLimit(opts.limit, 50, 15));
    return this.sql
      .exec<SearchHit>(
        `SELECT i.id, i.type, i.title, i.year, i.creators, i.status,
                snippet(items_fts, -1, '[', ']', '…', 12) AS snippet
         FROM items_fts JOIN items i ON i.id = items_fts.item_id
         WHERE ${where.join(" AND ")}
         ORDER BY bm25(items_fts, 0, 10, 5, 3, 1, 2) LIMIT ?`,
        ...args,
      )
      .toArray();
  }

  filter(f: FilterInput) {
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (clause: string, ...values: unknown[]) => {
      where.push(clause);
      args.push(...values);
    };
    if (f.type) add("i.type = ?", f.type);
    if (f.status) add("i.status = ?", f.status);
    if (f.genre) add("i.genres LIKE ? ESCAPE '\\'", like(f.genre));
    if (f.creator) add("i.creators LIKE ? ESCAPE '\\'", like(f.creator));
    if (f.yearFrom !== undefined) add("i.year >= ?", f.yearFrom);
    if (f.yearTo !== undefined) add("i.year <= ?", f.yearTo);
    if (f.channel) {
      add(
        "EXISTS (SELECT 1 FROM mentions m JOIN videos v ON v.id = m.video_id WHERE m.item_id = i.id AND v.channel LIKE ? ESCAPE '\\')",
        like(f.channel),
      );
    }
    if (f.sentiment) add("EXISTS (SELECT 1 FROM mentions m WHERE m.item_id = i.id AND m.sentiment = ?)", f.sentiment);
    const order = {
      recent: "i.added_at DESC",
      year: "i.year IS NULL, i.year DESC",
      title: "i.title COLLATE NOCASE",
      mentions: "mention_count DESC, i.added_at DESC",
      rating: "i.rating IS NULL, i.rating DESC",
    }[f.sort ?? "recent"];
    args.push(clampLimit(f.limit, 100, 25));
    return this.sql
      .exec<{
        id: string;
        type: ItemType;
        title: string;
        year: number | null;
        creators: string | null;
        genres: string | null;
        status: ItemStatus;
        rating: number | null;
        mention_count: number;
      }>(
        `SELECT i.id, i.type, i.title, i.year, i.creators, i.genres, i.status, i.rating,
                (SELECT COUNT(*) FROM mentions m WHERE m.item_id = i.id) AS mention_count
         FROM items i ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ${order} LIMIT ?`,
        ...args,
      )
      .toArray();
  }

  /** Every item as one short line, for scanning when keyword search misses. */
  listCompact(type?: ItemType): string[] {
    const rows = this.sql
      .exec<{ id: string; type: ItemType; title: string; year: number | null; genres: string | null }>(
        `SELECT id, type, title, year, genres FROM items ${type ? "WHERE type = ?" : ""} ORDER BY type, title COLLATE NOCASE LIMIT 1000`,
        ...(type ? [type] : []),
      )
      .toArray();
    return rows.map((r) =>
      [r.id, r.type, r.title, r.year ?? "", (r.genres ?? "").split(", ").slice(0, 3).join("/")].join(" · "),
    );
  }

  getItem(id: string) {
    const item = this.sql
      .exec<{
        id: string;
        type: ItemType;
        title: string;
        year: number | null;
        creators: string | null;
        genres: string | null;
        synopsis: string | null;
        resolved: number;
        status: ItemStatus;
        rating: number | null;
        note: string | null;
      }>(
        `SELECT id, type, title, year, creators, genres, synopsis, resolved, status, rating, note FROM items WHERE id = ?`,
        id,
      )
      .toArray()[0];
    if (!item) return null;
    const mentions = this.sql
      .exec<{
        video_id: string;
        video_title: string | null;
        channel: string | null;
        timestamp_sec: number | null;
        rank: number | null;
        sentiment: string;
        quote: string | null;
        notes: string | null;
      }>(
        `SELECT m.video_id, v.title AS video_title, v.channel, m.timestamp_sec, m.rank, m.sentiment, m.quote, v.notes
         FROM mentions m JOIN videos v ON v.id = m.video_id WHERE m.item_id = ? ORDER BY v.submitted_at DESC`,
        id,
      )
      .toArray()
      .map((m) => ({
        video: m.video_title ?? m.video_id,
        channel: m.channel,
        link: `https://youtu.be/${m.video_id}${m.timestamp_sec !== null ? `?t=${m.timestamp_sec}` : ""}`,
        rank: m.rank,
        sentiment: m.sentiment,
        quote: m.quote,
        videoNotes: m.notes,
      }));
    return { ...item, resolved: item.resolved === 1, catalogUrl: catalogUrl(item.id), mentions };
  }

  stats(group: StatsGroup): { key: string; count: number }[] {
    if (group === "genre" || group === "creator") {
      // Comma-separated lists: split in code. Hundreds of rows, so this is cheap.
      // Catalogs mix "Fiction" and "fiction": count case-insensitively, show the first spelling.
      const column = group === "genre" ? "genres" : "creators";
      const counts = new Map<string, { key: string; count: number }>();
      for (const row of this.sql.exec<{ v: string | null }>(`SELECT ${column} AS v FROM items`).toArray()) {
        const seen = new Set<string>();
        for (const part of (row.v ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
          const norm = part.toLowerCase();
          if (seen.has(norm)) continue;
          seen.add(norm);
          const entry = counts.get(norm) ?? { key: part, count: 0 };
          entry.count++;
          counts.set(norm, entry);
        }
      }
      return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 30);
    }
    const query = {
      type: `SELECT type AS key, COUNT(*) AS count FROM items GROUP BY type`,
      status: `SELECT status AS key, COUNT(*) AS count FROM items GROUP BY status`,
      decade: `SELECT COALESCE(CAST(year / 10 * 10 AS TEXT) || 's', 'unknown') AS key, COUNT(*) AS count FROM items GROUP BY key`,
      channel: `SELECT COALESCE(v.channel, 'unknown') AS key, COUNT(DISTINCT m.item_id) AS count FROM mentions m JOIN videos v ON v.id = m.video_id GROUP BY key`,
      sentiment: `SELECT sentiment AS key, COUNT(*) AS count FROM mentions GROUP BY sentiment`,
    }[group];
    return this.sql.exec<{ key: string; count: number }>(`${query} ORDER BY count DESC LIMIT 30`).toArray();
  }

  listVideos(status?: string) {
    return this.sql
      .exec<{
        id: string;
        title: string | null;
        channel: string | null;
        status: string;
        notes: string | null;
        reason: string | null;
        item_count: number;
      }>(
        `SELECT v.id, v.title, v.channel, v.status, v.notes, v.reason,
                (SELECT COUNT(*) FROM mentions m WHERE m.video_id = v.id) AS item_count
         FROM videos v ${status ? "WHERE v.status = ?" : ""} ORDER BY v.submitted_at DESC LIMIT 200`,
        ...(status ? [status] : []),
      )
      .toArray();
  }

  /** Set the user's own fields. Returns false when the item does not exist. */
  updateItem(id: string, change: { status?: ItemStatus; rating?: number | null; note?: string | null }): boolean {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (change.status !== undefined) {
      sets.push("status = ?");
      args.push(change.status);
    }
    if (change.rating !== undefined) {
      sets.push("rating = ?");
      args.push(change.rating);
    }
    if (change.note !== undefined) {
      sets.push("note = ?");
      args.push(change.note);
    }
    const exists = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM items WHERE id = ?`, id).one().n > 0;
    if (!exists) return false;
    if (sets.length) this.sql.exec(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...args, id);
    return true;
  }

  /** Which of these catalog ids the user already has. */
  owned(ids: string[]): Set<string> {
    if (ids.length === 0) return new Set();
    const rows = this.sql
      .exec<{ id: string }>(`SELECT id FROM items WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids)
      .toArray();
    return new Set(rows.map((r) => r.id));
  }
}
