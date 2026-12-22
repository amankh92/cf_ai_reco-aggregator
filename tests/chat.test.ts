import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { Library } from "../src/worker/agent/library";
import { VideoStore } from "../src/worker/agent/store";
import { CHAT_PROVIDER_ID, geminiModel } from "../src/worker/chat/model";
import { createChatExtension } from "../src/worker/chat/tools";
import { projectChat, toolSummary } from "../src/worker/chat/view";
import type { ExtractedItem } from "../src/worker/pipeline/gemini";
import type { ResolvedItem } from "../src/worker/resolve/types";
import { nodeSql } from "./helpers";

const extracted = (title: string, extra: Partial<ExtractedItem> = {}): ExtractedItem => ({
  type: "book",
  title,
  creator: null,
  yearHint: null,
  timestampSec: 60,
  rank: null,
  sentiment: "recommend",
  quote: null,
  confidence: 0.9,
  ...extra,
});

const book = (id: string, title: string, extra: Partial<ResolvedItem> = {}): ResolvedItem => ({
  id,
  type: "book",
  title,
  year: 2013,
  creators: ["Donna Tartt"],
  genres: ["Grief", "Art"],
  synopsis: "A boy and a painting.",
  imageUrl: null,
  externalIds: {},
  source: "ol",
  ...extra,
});

let library: Library;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  const { sql, tx } = nodeSql(db);
  const store = new VideoStore(sql, tx);
  store.migrate();
  library = new Library(sql);
  store.insertVideo("vid1", "https://youtu.be/vid1", "vacation reads", 1000);
  store.startRun("vid1", "wf1", 1000);
  store.setMetadata("vid1", "wf1", { title: "Top books", channel: "Lea Reads", durationSec: 900 }, 1000);
  const goldfinch = book("ol:G", "The Goldfinch");
  const dune = book("ol:D", "Dune", { year: 1965, creators: ["Frank Herbert"], genres: ["Science fiction"], synopsis: "Spice and sand." });
  store.saveResults(
    "vid1",
    "wf1",
    {
      isReco: true,
      reason: "list",
      domains: ["book"],
      items: [
        extracted("The Goldfinch", { quote: "A moving novel about grief", timestampSec: 68 }),
        extracted("Dune", { quote: "Epic desert politics", timestampSec: 200 }),
        extracted("Obscure zine"),
      ],
    },
    [
      { id: goldfinch.id, catalog: goldfinch },
      { id: dune.id, catalog: dune },
      { id: "raw:zine", catalog: null },
    ],
    1100,
  );
});

describe("Library", () => {
  it("searches titles, quotes and notes with bm25 and snippets", () => {
    expect(library.search("grief").map((h) => h.id)).toEqual(["ol:G"]);
    expect(library.search("vacation").map((h) => h.id).sort()).toEqual(["ol:D", "ol:G", "raw:zine"]);
    expect(library.search("desert*")[0]).toMatchObject({ id: "ol:D", title: "Dune" });
    expect(() => library.search('"unbalanced')).toThrow();
  });

  it("filters by structured fields and channel", () => {
    expect(library.filter({ genre: "science" }).map((r) => r.id)).toEqual(["ol:D"]);
    expect(library.filter({ yearFrom: 2000 }).map((r) => r.id)).toEqual(["ol:G"]);
    expect(library.filter({ channel: "lea" }).length).toBe(3);
    expect(library.filter({ creator: "100%_" })).toEqual([]);
  });

  it("gives details with timestamped links, stats and updates", () => {
    const item = library.getItem("ol:G")!;
    expect(item.mentions[0]).toMatchObject({ video: "Top books", channel: "Lea Reads", link: "https://youtu.be/vid1?t=68" });
    expect(library.stats("type")).toEqual([{ key: "book", count: 3 }]);
    expect(library.stats("genre")[0]).toEqual({ key: "Grief", count: 1 });
    library.updateItem("ol:D", {});
    expect(library.stats("creator").find((r) => r.key === "Donna Tartt")).toEqual({ key: "Donna Tartt", count: 1 });
    expect(library.updateItem("ol:G", { status: "want", rating: 5 })).toBe(true);
    expect(library.getItem("ol:G")).toMatchObject({ status: "want", rating: 5 });
    expect(library.updateItem("nope", { status: "done" })).toBe(false);
    expect([...library.owned(["ol:G", "tmdb:tv:1"])]).toEqual(["ol:G"]);
    expect(library.listCompact("book")).toContain("ol:D · book · Dune · 1965 · Science fiction");
  });
});

describe("chat tools", () => {
  const tools = () => {
    const ext = createChatExtension({
      library,
      catalog: () => ({}),
      updateVideoNotes: async () => ({ ok: true }),
      submitVideo: async () => ({ ok: false, error: "daily_limit" }),
    });
    return Object.fromEntries((ext.tools ?? []).map((t) => [t.name, t]));
  };
  // Tools here use only their args; api and context are not read.
  const run = async (name: string, args: object) => {
    const tool = tools()[name]!;
    const result = (await tool.execute(args as never, {} as never, {} as never)) as {
      output: { text: string }[];
      isError?: boolean;
    };
    return { text: result.output[0]!.text, isError: result.isError ?? false };
  };

  it("offers the designed tool set", () => {
    expect(Object.keys(tools()).sort()).toEqual(
      ["discover", "filter", "get_item", "list_compact", "list_videos", "search", "stats", "submit_video", "update_item", "update_video_notes"].sort(),
    );
    expect(tools().submit_video!.replay).toBe("unsafe");
    expect(tools().search!.replay).toBe("safe");
  });

  it("returns hits, and an error result for bad FTS syntax", async () => {
    expect(JSON.parse((await run("search", { query: "grief" })).text)[0].id).toBe("ol:G");
    expect(await run("search", { query: "zzz" })).toEqual({ text: "No matches.", isError: false });
    expect((await run("search", { query: '"open' })).isError).toBe(true);
  });

  it("reports unmatched items and missing keys in discover", async () => {
    expect((await run("discover", { id: "raw:zine" })).text).toMatch(/unmatched/);
    expect((await run("discover", { id: "missing" })).isError).toBe(true);
  });

  it("passes a submit failure back to the model", async () => {
    expect(await run("submit_video", { url: "https://youtu.be/x" })).toEqual({
      text: "Could not submit: daily_limit.",
      isError: true,
    });
  });
});

describe("projectChat", () => {
  const user = (id: string | number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: text }] });
  const assistant = (id: string, content: object[]) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content }] });

  it("folds tool steps and the answer into one assistant message", () => {
    const view = projectChat({
      entries: [
        user("e1", "Books about grief?"),
        { id: "e2", kind: "pi.system", model: [] },
        assistant("e3", [{ type: "thinking", thinking: "…" }, { type: "toolCall", id: "c1", name: "search", arguments: { query: "grief" } }]),
        { id: "e4", kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", isError: false }] },
        assistant("e5", [{ type: "toolCall", id: "c2", name: "get_item", arguments: { ids: ["ol:G"] } }]),
        { id: "e6", kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c2", isError: true }] },
        assistant("e7", [{ type: "text", text: "**The Goldfinch**" }]),
      ],
      docs: { "pi.live": {} },
    });
    expect(view).toEqual({
      busy: false,
      error: null,
      retrying: false,
      messages: [
        { id: "e1", role: "user", text: "Books about grief?", tools: [] },
        {
          id: "e3",
          role: "assistant",
          text: "**The Goldfinch**",
          tools: [
            { id: "c1", name: "search", summary: "search: grief", status: "done" },
            { id: "c2", name: "get_item", summary: "get_item: ol:G", status: "error" },
          ],
        },
      ],
    });
  });

  it("shows a streaming answer and running tools while busy", () => {
    const view = projectChat({
      entries: [user("e1", "Hi"), assistant("e2", [{ type: "toolCall", id: "c1", name: "stats", arguments: { group_by: "genre" } }])],
      docs: {
        "pi.live": {
          run: { taskId: "t", inputs: [], turns: 1 },
          tools: [{ callId: "c1", name: "stats", status: "running" }],
          generation: { attempt: 1, message: { content: [{ type: "text", text: "You collect" }] } },
        },
      },
    });
    expect(view.busy).toBe(true);
    expect(view.messages[1]).toMatchObject({ text: "You collect", streaming: true, tools: [{ status: "running" }] });
  });

  it("reports why a run failed, but not 'nothing to answer'", () => {
    const failed = (reason: string, detail?: string) =>
      projectChat({ entries: [user("e1", "Hi")], docs: { "pi.live": { runFailure: { reason, detail } } } }).error;
    expect(failed("model_error", "429 quota")).toBe("The model request failed. 429 quota");
    expect(failed("aborted")).toBe("Stopped.");
    expect(failed("nothing_to_answer")).toBeNull();
  });

  it("starts empty after a reset, without the old conversation's error", () => {
    const failed = { "pi.live": { runFailure: { reason: "aborted", first: 10 } } };
    const cleared = projectChat({ entries: [user(10, "Old"), { id: 12, kind: "pi.reset" }] as never, docs: failed });
    expect(cleared).toEqual({ messages: [], busy: false, error: null, retrying: false });
    // The watch may show only entries after the reset: an empty chat still hides the old error.
    expect(projectChat({ entries: [], docs: failed })).toMatchObject({ messages: [], error: null });
    // A new message after the reset waits for its own run: pending, without the old error.
    const next = projectChat({ entries: [{ id: 12, kind: "pi.reset" }, user(14, "New")] as never, docs: failed });
    expect(next).toMatchObject({ busy: true, error: null });
    expect(next.messages.map((m) => m.text)).toEqual(["New", ""]);
  });

  it("hides a stale failure once a newer message waits for its run", () => {
    const view = projectChat({
      entries: [user(10, "First"), user(14, "Second")] as never,
      docs: { "pi.live": { runFailure: { reason: "model_error", detail: "429", first: 10 } } },
    });
    expect(view).toMatchObject({ busy: true, error: null });
    expect(view.messages.at(-1)).toMatchObject({ role: "assistant", streaming: true });
    const failedOwn = projectChat({
      entries: [user(14, "Second")] as never,
      docs: { "pi.live": { runFailure: { reason: "model_error", detail: "429", first: 14 } } },
    });
    expect(failedOwn).toMatchObject({ busy: false, error: "The model request failed. 429" });
  });

  it("summarizes tool arguments", () => {
    expect(toolSummary("search", { query: "a".repeat(80) })).toBe(`search: ${"a".repeat(57)}…`);
    expect(toolSummary("list_videos", {})).toBe("list_videos");
  });
});

describe("chat model", () => {
  it("builds gemini-helium from the Gemini 3.8 Flash entry with Google's limits", () => {
    const m = geminiModel("gemini-helium");
    expect(m).toMatchObject({
      id: "gemini-helium",
      provider: CHAT_PROVIDER_ID,
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
      contextWindow: 1_048_576,
      maxTokens: 65_536,
    });
  });

  it("keeps a listed model's own entry", () => {
    expect(geminiModel("gemini-4-neon")).toMatchObject({ id: "gemini-4-neon", name: "Gemini 4 Neon", provider: CHAT_PROVIDER_ID });
  });
});
