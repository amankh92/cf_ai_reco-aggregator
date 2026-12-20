import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { VideoStore, type Sql } from "../src/worker/agent/store";
import type { Extraction, ExtractedItem } from "../src/worker/pipeline/gemini";

/** Adapter: node:sqlite behind the same interface as Durable Object SqlStorage. */
function nodeSql(db: DatabaseSync): { sql: Sql; tx: <T>(fn: () => T) => T } {
  const sql: Sql = {
    exec<T>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH)/i.test(query);
      const rows = (isRead ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), [])) as T[];
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
          return rows[0]!;
        },
      };
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return { sql, tx };
}

const item = (title: string, extra: Partial<ExtractedItem> = {}): ExtractedItem => ({
  type: "book",
  title,
  creator: null,
  yearHint: null,
  timestampSec: 10,
  rank: null,
  sentiment: "recommend",
  quote: `Why ${title}`,
  confidence: 0.9,
  ...extra,
});

const reco = (items: ExtractedItem[]): Extraction => ({ isReco: true, reason: "A list", domains: ["book"], items });

let db: DatabaseSync;
let store: VideoStore;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  const { sql, tx } = nodeSql(db);
  store = new VideoStore(sql, tx);
  store.migrate();
});

const fts = (query: string) =>
  db.prepare(`SELECT item_id FROM items_fts WHERE items_fts MATCH ? ORDER BY item_id`).all(query).map((r) => r.item_id);

describe("migrate", () => {
  it("is idempotent and records the version", () => {
    store.migrate();
    expect(db.prepare("SELECT version FROM schema_meta").get()).toEqual({ version: 2 });
  });
});

describe("video lifecycle", () => {
  it("submits, runs and saves results", () => {
    store.insertVideo("vid1", "https://www.youtube.com/watch?v=vid1", "for my kid", 1000);
    store.startRun("vid1", "wf1", 1000);
    expect(store.runsSince(0)).toBe(1);
    expect(store.getVideo("vid1")).toMatchObject({ status: "queued", notes: "for my kid" });

    expect(store.setMetadata("vid1", "wf1", { title: "Top books", channel: "C", durationSec: 600 }, 1100)).toBe(true);
    expect(store.getVideo("vid1")).toMatchObject({ status: "running", title: "Top books" });

    const saved = store.saveResults("vid1", "wf1", reco([item("Dune"), item("The Hobbit")]), ["raw:a", "raw:b"], 1200);
    expect(saved).toEqual({ items: 2 });

    const detail = store.getVideoDetail("vid1")!;
    expect(detail).toMatchObject({ status: "done", isReco: true, domains: ["book"], itemCount: 2 });
    expect(detail.mentions.map((m) => m.title).sort()).toEqual(["Dune", "The Hobbit"]);
    expect(store.profile("me@example.com")).toEqual({ email: "me@example.com", videos: 1, items: 2 });
  });

  it("ignores a stale run", () => {
    store.insertVideo("vid1", "u", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    store.startRun("vid1", "wf2", 2000);
    expect(store.setMetadata("vid1", "wf1", { title: "x", channel: "y", durationSec: 1 }, 2100)).toBe(false);
    expect(store.saveResults("vid1", "wf1", reco([item("Dune")]), ["raw:a"], 2200)).toBeNull();
    expect(store.markFailed("wf1", "old", 2300)).toBeNull();
    expect(store.getVideo("vid1")?.status).toBe("queued");
  });

  it("saves a not-reco result with no items", () => {
    store.insertVideo("vid1", "u", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    store.saveResults("vid1", "wf1", { isReco: false, reason: "A vlog", domains: [], items: [] }, [], 1100);
    expect(store.getVideo("vid1")).toMatchObject({ status: "not_reco", isReco: false, reason: "A vlog", itemCount: 0 });
  });

  it("marks a run failed, and a new run clears the reason", () => {
    store.insertVideo("vid1", "u", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    expect(store.markFailed("wf1", "Only public videos can be analyzed.", 1100)).toBe("vid1");
    expect(store.getVideo("vid1")).toMatchObject({ status: "failed", failReason: "Only public videos can be analyzed." });
    store.startRun("vid1", "wf2", 1200);
    expect(store.getVideo("vid1")).toMatchObject({ status: "queued", failReason: null });
  });
});

describe("re-analyze", () => {
  it("replaces mentions and drops untouched orphan items, but keeps touched ones", () => {
    store.insertVideo("vid1", "u", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    store.saveResults("vid1", "wf1", reco([item("Dune"), item("Emma"), item("Ulysses")]), ["raw:dune", "raw:emma", "raw:uly"], 1100);
    db.prepare(`UPDATE items SET rating = 5 WHERE id = 'raw:emma'`).run();

    store.startRun("vid1", "wf2", 2000);
    store.saveResults("vid1", "wf2", reco([item("Dune")]), ["raw:dune"], 2100);

    const ids = db.prepare(`SELECT id FROM items ORDER BY id`).all().map((r) => r.id);
    expect(ids).toEqual(["raw:dune", "raw:emma"]);
    expect(store.getVideoDetail("vid1")!.mentions.map((m) => m.itemId)).toEqual(["raw:dune"]);
    expect(fts("ulysses")).toEqual([]);
  });

  it("keeps an item that another video still mentions", () => {
    store.insertVideo("vid1", "u1", null, 1000);
    store.insertVideo("vid2", "u2", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    store.startRun("vid2", "wf2", 1000);
    store.saveResults("vid1", "wf1", reco([item("Dune")]), ["raw:dune"], 1100);
    store.saveResults("vid2", "wf2", reco([item("Dune")]), ["raw:dune"], 1100);

    store.startRun("vid1", "wf3", 2000);
    store.saveResults("vid1", "wf3", reco([]), [], 2100);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM items`).get()).toEqual({ n: 1 });
  });
});

describe("full-text search", () => {
  it("indexes titles, quotes and video notes, and updates on notes change", () => {
    store.insertVideo("vid1", "u", "bedtime stories for my daughter", 1000);
    store.startRun("vid1", "wf1", 1000);
    store.saveResults("vid1", "wf1", reco([item("Matilda", { quote: "A clever girl outwits adults" })]), ["raw:mat"], 1100);

    expect(fts("matilda")).toEqual(["raw:mat"]);
    expect(fts("clever")).toEqual(["raw:mat"]);
    expect(fts("bedtime")).toEqual(["raw:mat"]);

    store.setNotes("vid1", "summer reading list", 1200);
    expect(fts("bedtime")).toEqual([]);
    expect(fts("summer")).toEqual(["raw:mat"]);
  });
});
