import { defineExtension, defineTool, section, type Extension } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ItemType } from "../../shared/types";
import { ITEM_STATUSES, type Library } from "../agent/library";
import { openLibraryBySubject } from "../resolve/openlibrary";
import type { CatalogDeps } from "../resolve/resolver";
import { tmdbRecommendations } from "../resolve/tmdb";
import { libraryIdOf } from "../resolve/types";

const TYPES = ["book", "movie", "tv"] as const;
const SENTIMENTS = ["recommend", "neutral", "against"] as const;

/** What the tools need from the user's agent. */
export interface ChatToolDeps {
  library: Library;
  catalog: () => CatalogDeps;
  updateVideoNotes(videoId: string, notes: string): Promise<{ ok: boolean; error?: string }>;
  submitVideo(url: string, notes: string | null): Promise<{ ok: boolean; error?: string; status?: string; title?: string | null }>;
}

const text = (value: unknown) => ({
  output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
});
const fail = (message: string) => {
  console.warn("chat tool error:", message);
  return { ...text(message), isError: true };
};

const PREAMBLE = `You are the assistant inside a personal library of book, movie and TV show recommendations.
The user collects them from YouTube videos; each item records which videos mentioned it, the speaker's reason, and the user's own notes, status and rating.

Rules:
- Answer only from tool results. Never invent items, quotes or videos. If nothing matches, say so plainly.
- Search before you answer. Rewrite the question into 2-4 search queries (synonyms, genre words, creator names, prefix terms such as "detect*"), run them, and merge the hits. Use filter for structured questions (type, genre, year, channel, status), list_compact when keyword search misses (for example "something like Dune"), and get_item for details and quotes.
- When you name an item from the library, cite where it came from as a Markdown link to the video moment, for example [Video title at 4:12](https://youtu.be/ID?t=252).
- For insights (counts, favourite genres, top channels), use stats.
- For suggestions beyond the library, use discover and say which results the user already has.
- Only call update_item, update_video_notes or submit_video when the user asks for that change.
- Keep answers short. Use Markdown lists for several items.`;

export function createChatExtension(deps: ChatToolDeps): Extension {
  const { library } = deps;

  const search = defineTool({
    name: "search",
    description:
      "Full-text search over titles, creators, genres, synopses, the speakers' quotes and the user's video notes. FTS5 syntax: words, \"exact phrase\", prefix*, OR, NOT. Ranked best first.",
    parameters: obj({
      query: str({ minLength: 1, maxLength: 200 }),
      type: opt(oneOf(TYPES)),
      status: opt(oneOf(ITEM_STATUSES)),
      limit: opt(int({ minimum: 1, maximum: 50 })),
    }),
    replay: "safe",
    async execute(args) {
      try {
        const hits = library.search(args.query, { type: args.type, status: args.status, limit: args.limit });
        return text(hits.length ? hits : "No matches.");
      } catch (err) {
        return fail(`Invalid search query: ${err instanceof Error ? err.message : String(err)}. Use plain words or quote phrases.`);
      }
    },
  });

  const filter = defineTool({
    name: "filter",
    description: "List items by structured fields. All fields optional; text fields match a part of the value.",
    parameters: obj({
      type: opt(oneOf(TYPES)),
      genre: opt(str({ maxLength: 100 })),
      creator: opt(str({ maxLength: 100 })),
      year_from: opt(int()),
      year_to: opt(int()),
      status: opt(oneOf(ITEM_STATUSES)),
      channel: opt(str({ maxLength: 100, description: "YouTube channel name of a video that mentioned the item" })),
      sentiment: opt(oneOf(SENTIMENTS)),
      sort: opt(oneOf(["recent", "year", "title", "mentions", "rating"] as const)),
      limit: opt(int({ minimum: 1, maximum: 100 })),
    }),
    replay: "safe",
    async execute(a) {
      const rows = library.filter({
        type: a.type,
        genre: a.genre,
        creator: a.creator,
        yearFrom: a.year_from,
        yearTo: a.year_to,
        status: a.status,
        channel: a.channel,
        sentiment: a.sentiment,
        sort: a.sort,
        limit: a.limit,
      });
      return text(rows.length ? rows : "No items match.");
    },
  });

  const listCompact = defineTool({
    name: "list_compact",
    description: "Every item in the library as one short line: id · type · title · year · genres. Use it to scan when search misses.",
    parameters: obj({ type: opt(oneOf(TYPES)) }),
    replay: "safe",
    async execute(a) {
      const lines = library.listCompact(a.type);
      return text(lines.length ? lines.join("\n") : "The library is empty.");
    },
  });

  const getItem = defineTool({
    name: "get_item",
    description: "Full details of items by id: synopsis, genres, the user's status, rating and note, and every video mention with quote and timestamp link.",
    parameters: obj({ ids: arr(str({ maxLength: 80 }), { minItems: 1, maxItems: 10 }) }),
    replay: "safe",
    async execute(a) {
      return text(a.ids.map((id) => library.getItem(id) ?? { id, error: "not found" }));
    },
  });

  const stats = defineTool({
    name: "stats",
    description: "Counts for insight questions, grouped by one field.",
    parameters: obj({ group_by: oneOf(["type", "genre", "decade", "channel", "status", "sentiment", "creator"] as const) }),
    replay: "safe",
    async execute(a) {
      return text(library.stats(a.group_by));
    },
  });

  const listVideos = defineTool({
    name: "list_videos",
    description: "The user's submitted videos with their notes, status and item count.",
    parameters: obj({ status: opt(oneOf(["queued", "running", "done", "not_reco", "failed"] as const)) }),
    replay: "safe",
    async execute(a) {
      return text(library.listVideos(a.status));
    },
  });

  const updateItem = defineTool({
    name: "update_item",
    description: "Set the user's own fields on an item: status (saved, want, done, dropped), rating 1-5, or a personal note. Only when the user asks.",
    parameters: obj({
      id: str({ maxLength: 80 }),
      status: opt(oneOf(ITEM_STATUSES)),
      rating: opt(int({ minimum: 1, maximum: 5 })),
      note: opt(str({ maxLength: 1000 })),
    }),
    replay: "safe",
    async execute(a) {
      const ok = library.updateItem(a.id, { status: a.status, rating: a.rating, note: a.note });
      return ok ? text({ updated: a.id }) : fail(`No item with id ${a.id}.`);
    },
  });

  const updateVideoNotes = defineTool({
    name: "update_video_notes",
    description: "Replace a video's notes. Re-analyzing the video later uses them. Only when the user asks.",
    parameters: obj({ video_id: str({ maxLength: 20 }), notes: str({ maxLength: 2000 }) }),
    replay: "safe",
    async execute(a) {
      const result = await deps.updateVideoNotes(a.video_id, a.notes);
      return result.ok ? text({ updated: a.video_id }) : fail(`Could not update notes: ${result.error}.`);
    },
  });

  const discover = defineTool({
    name: "discover",
    description:
      "Suggestions similar to one library item: TMDB recommendations for a movie or show, popular books on the same subject for a book. Marks results the user already has.",
    parameters: obj({ id: str({ maxLength: 80 }), limit: opt(int({ minimum: 1, maximum: 20 })) }),
    replay: "safe",
    async execute(a) {
      const item = library.getItem(a.id);
      if (!item) return fail(`No item with id ${a.id}.`);
      if (!item.resolved) return fail("Only matched items (with a catalog id) have suggestions. This item is unmatched.");
      const deps2 = deps.catalog();
      const limit = a.limit ?? 10;
      try {
        const [source, kind, id] = a.id.split(":");
        let found;
        if (source === "tmdb" && (kind === "movie" || kind === "tv") && id) {
          if (!deps2.tmdbKey) return fail("Movie and TV suggestions need a TMDB key on the server.");
          found = await tmdbRecommendations(kind, id, deps2.tmdbKey, deps2.fetchFn);
        } else if (item.type === "book") {
          const subject = (item.genres ?? "").split(",").map((s) => s.trim()).find(Boolean);
          if (!subject) return fail("This book has no subject to search by.");
          found = (await openLibraryBySubject(subject, deps2.fetchFn)).filter((c) => libraryIdOf(c) !== a.id);
        } else {
          return fail("Only matched items (with a catalog id) have suggestions. This item is unmatched.");
        }
        const ids = found.map(libraryIdOf);
        const owned = library.owned(ids);
        return text(
          found.slice(0, limit).map((c) => ({
            id: libraryIdOf(c),
            type: c.type as ItemType,
            title: c.title,
            year: c.year,
            creators: c.creators.slice(0, 2),
            alreadyInLibrary: owned.has(libraryIdOf(c)),
          })),
        );
      } catch (err) {
        return fail(`The catalog is not available right now (${err instanceof Error ? err.message : String(err)}).`);
      }
    },
  });

  const submitVideo = defineTool({
    name: "submit_video",
    description: "Add a YouTube video to the library and start its analysis. Only when the user gives a link and asks to add it.",
    parameters: obj({ url: str({ maxLength: 500 }), notes: opt(str({ maxLength: 2000 })) }),
    // Not replay-safe: a second run would count against the daily limit twice.
    replay: "unsafe",
    async execute(a) {
      const result = await deps.submitVideo(a.url, a.notes ?? null);
      return result.ok
        ? text({ submitted: true, status: result.status, title: result.title, note: "Analysis runs in the background; progress shows in the video list." })
        : fail(`Could not submit: ${result.error}.`);
    },
  });

  return defineExtension({
    name: "reco.library",
    sections: [
      section("preamble", () => PREAMBLE, { tag: false }),
      section("library", () => {
        const counts = library.stats("type").map((r) => `${r.count} ${r.key}`).join(", ");
        const today = new Date().toISOString().slice(0, 10);
        return `Today is ${today}. The library holds ${counts || "no items yet"}.`;
      }),
    ],
    tools: [search, filter, listCompact, getItem, stats, listVideos, updateItem, updateVideoNotes, discover, submitVideo],
  });
}
