import { DatabaseSync } from "node:sqlite";
import { nodeSql } from "./helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { VideoStore, type ItemMatch } from "../src/worker/agent/store";
import type { ResolvedItem } from "../src/worker/resolve/types";
import type { Extraction, ExtractedItem } from "../src/worker/pipeline/gemini";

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

const raws = (...ids: string[]): ItemMatch[] => ids.map((id) => ({ id, catalog: null }));

const dune: ResolvedItem = {
  id: "ol:OL893415W",
  type: "book",
  title: "Dune",
  year: 1965,
  creators: ["Frank Herbert"],
  genres: ["Science fiction"],
  synopsis: "A desert planet and a spice.",
  imageUrl: "https://covers.openlibrary.org/b/id/1-M.jpg",
  externalIds: { ol: "OL893415W" },
  source: "ol",
};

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
    expect(db.prepare("SELECT version FROM schema_meta").get()).toEqual({ version: 4 });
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

    const saved = store.saveResults("vid1", "wf1", reco([item("Dune"), item("The Hobbit")]), raws("raw:a", "raw:b"), 1200);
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
    expect(store.saveResults("vid1", "wf1", reco([item("Dune")]), raws("raw:a"), 2200)).toBeNull();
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
    store.saveResults("vid1", "wf1", reco([item("Dune"), item("Emma"), item("Ulysses")]), raws("raw:dune", "raw:emma", "raw:uly"), 1100);
    db.prepare(`UPDATE items SET rating = 5 WHERE id = 'raw:emma'`).run();

    store.startRun("vid1", "wf2", 2000);
    store.saveResults("vid1", "wf2", reco([item("Dune")]), raws("raw:dune"), 2100);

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
    store.saveResults("vid1", "wf1", reco([item("Dune")]), raws("raw:dune"), 1100);
    store.saveResults("vid2", "wf2", reco([item("Dune")]), raws("raw:dune"), 1100);

    store.startRun("vid1", "wf3", 2000);
    store.saveResults("vid1", "wf3", reco([]), [], 2100);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM items`).get()).toEqual({ n: 1 });
  });
});

describe("full-text search", () => {
  it("indexes titles, quotes and video notes, and updates on notes change", () => {
    store.insertVideo("vid1", "u", "bedtime stories for my daughter", 1000);
    store.startRun("vid1", "wf1", 1000);
    store.saveResults("vid1", "wf1", reco([item("Matilda", { quote: "A clever girl outwits adults" })]), raws("raw:mat"), 1100);

    expect(fts("matilda")).toEqual(["raw:mat"]);
    expect(fts("clever")).toEqual(["raw:mat"]);
    expect(fts("bedtime")).toEqual(["raw:mat"]);

    store.setNotes("vid1", "summer reading list", 1200);
    expect(fts("bedtime")).toEqual([]);
    expect(fts("summer")).toEqual(["raw:mat"]);
  });
});

describe("catalog matches", () => {
  const run = (videoId: string, wf: string, items: ExtractedItem[], matches: ItemMatch[]) => {
    store.startRun(videoId, wf, 1000);
    return store.saveResults(videoId, wf, reco(items), matches, 1100);
  };

  it("stores catalog fields and shows the poster and catalog link", () => {
    store.insertVideo("vid1", "u", null, 1000);
    run("vid1", "wf1", [item("dune", { creator: "Herbert" }), item("Obscure zine")], [
      { id: dune.id, catalog: dune },
      { id: "raw:zine", catalog: null },
    ]);
    const [first, second] = store.getVideoDetail("vid1")!.mentions;
    expect(first).toMatchObject({
      itemId: "ol:OL893415W",
      title: "Dune",
      year: 1965,
      creators: "Frank Herbert",
      resolved: true,
      imageUrl: dune.imageUrl,
      catalogUrl: "https://openlibrary.org/works/OL893415W",
    });
    expect(second).toMatchObject({ itemId: "raw:zine", resolved: false, imageUrl: null, catalogUrl: null });
    expect(fts("spice")).toEqual(["ol:OL893415W"]);
  });

  it("keeps one mention when two titles match the same entry", () => {
    store.insertVideo("vid1", "u", null, 1000);
    const saved = run("vid1", "wf1", [item("Dune", { timestampSec: 5 }), item("Dune (novel)", { timestampSec: 90 })], [
      { id: dune.id, catalog: dune },
      { id: dune.id, catalog: dune },
    ]);
    expect(saved).toEqual({ items: 1 });
    expect(store.getVideoDetail("vid1")!.mentions).toMatchObject([{ itemId: dune.id, timestampSec: 5 }]);
  });
});

describe("clear all", () => {
  it("deletes the library and keeps the daily limit rows", () => {
    store.insertVideo("vid1", "https://www.youtube.com/watch?v=vid1", null, 1000);
    store.startRun("vid1", "wf1", 1000);
    expect(store.hasActiveRuns()).toBe(true);
    store.setMetadata("vid1", "wf1", { title: "Top books", channel: "C", durationSec: 600 }, 1100);
    store.saveResults("vid1", "wf1", reco([item("Dune"), item("Emma")]), raws("raw:a", "raw:b"), 1200);
    store.putLookup("book:zine::", null, 0);
    store.recordChatTurn("chat:a", 1000);
    expect(store.hasActiveRuns()).toBe(false);

    expect(store.clearAll()).toEqual({ videos: 1, items: 2 });
    expect(store.listVideos()).toEqual([]);
    expect(store.profile("me@example.com")).toMatchObject({ videos: 0, items: 0 });
    expect(store.getLookup("book:zine::", 0)).toEqual({ hit: false });
    expect(store.runsSince(0)).toBe(1);
    expect(store.chatTurnsSince(0)).toBe(1);
  });
});

describe("chat turns", () => {
  it("counts accepted messages once and prunes old rows", () => {
    store.recordChatTurn("chat:a", 1000);
    store.recordChatTurn("chat:a", 1000);
    store.recordChatTurn("chat:b", 2000);
    expect(store.chatTurnsSince(0)).toBe(2);
    expect(store.chatTurnsSince(1500)).toBe(1);
    store.recordChatTurn("chat:c", 3 * 24 * 60 * 60 * 1000);
    expect(store.chatTurnsSince(0)).toBe(1);
  });
});

describe("lookup cache", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("returns hits and misses until they expire", () => {
    expect(store.getLookup("book:dune::herbert", 0)).toEqual({ hit: false });
    store.putLookup("book:dune::herbert", dune, 0);
    store.putLookup("book:zine::", null, 0);
    expect(store.getLookup("book:dune::herbert", 30 * DAY)).toEqual({ hit: true, item: dune });
    expect(store.getLookup("book:zine::", 3 * DAY)).toEqual({ hit: true, item: null });
    expect(store.getLookup("book:zine::", 8 * DAY)).toEqual({ hit: false });
    expect(store.getLookup("book:dune::herbert", 91 * DAY)).toEqual({ hit: false });
  });
});

describe("fix match", () => {
  const hobbit: ResolvedItem = { ...dune, id: "ol:OL262758W", title: "The Hobbit", year: 1937, creators: ["J.R.R. Tolkien"], synopsis: "A burglar and a dragon.", externalIds: { ol: "OL262758W" } };

  beforeEach(() => {
    store.insertVideo("vid1", "u", "for my nephew", 1000);
    store.startRun("vid1", "wf1", 1000);
    store.saveResults("vid1", "wf1", reco([item("Dune", { creator: "Frank Herbert" }), item("Hobit")]), [
      { id: dune.id, catalog: dune },
      { id: "raw:hobit", catalog: null },
    ], 1100);
    store.putLookup("book:dune::herbert", dune, 1100);
  });

  it("matches an unmatched item, moves mentions and user fields, and pins the lookup", () => {
    db.prepare(`UPDATE items SET status = 'want', rating = 4 WHERE id = 'raw:hobit'`).run();
    expect(store.relinkItem("raw:hobit", hobbit, "raw:unused", 2000)).toBe(hobbit.id);

    expect(store.getItem("raw:hobit")).toBeNull();
    expect(store.getItem(hobbit.id)).toMatchObject({ title: "The Hobbit", resolved: 1, status: "want", rating: 4 });
    expect(store.getVideoDetail("vid1")!.mentions.map((m) => m.itemId).sort()).toEqual([dune.id, hobbit.id].sort());
    expect(fts("dragon")).toEqual([hobbit.id]);
    expect(fts("nephew").sort()).toEqual([dune.id, hobbit.id].sort());

    // The key of the extracted title now gives the user's pick, and it never expires.
    expect(store.getLookup("book:hobit::", 10_000 * 24 * 60 * 60 * 1000)).toEqual({ hit: true, item: hobbit });
    // A later pipeline run cannot overwrite a pinned row.
    store.putLookup("book:hobit::", null, 3000);
    expect(store.getLookup("book:hobit::", 3000)).toEqual({ hit: true, item: hobbit });
  });

  it("replaces a wrong match and repoints its lookups", () => {
    expect(store.relinkItem(dune.id, hobbit, "raw:unused", 2000)).toBe(hobbit.id);
    expect(store.getItem(dune.id)).toBeNull();
    expect(store.getLookup("book:dune::herbert", 2000)).toEqual({ hit: true, item: hobbit });
  });

  it("unmatches an item into a raw item and caches 'no match'", () => {
    expect(store.relinkItem(dune.id, null, "raw:dune", 2000)).toBe("raw:dune");
    expect(store.getItem("raw:dune")).toMatchObject({ title: "Dune", resolved: 0 });
    expect(store.getVideoDetail("vid1")!.mentions.find((m) => m.itemId === "raw:dune")).toMatchObject({ resolved: false });
    expect(store.getLookup("book:dune::herbert", 2000)).toEqual({ hit: true, item: null });
  });

  it("returns null for an unknown item", () => {
    expect(store.relinkItem("raw:none", hobbit, "raw:x", 2000)).toBeNull();
  });
});
