import { describe, expect, it, vi } from "vitest";
import type { ExtractedItem } from "../src/worker/pipeline/gemini";
import { lookupKey } from "../src/worker/resolve/key";
import {
  creatorScore,
  displayTitle,
  jaroWinkler,
  rank,
  scoreCandidate,
  titleScore,
  yearScore,
} from "../src/worker/resolve/match";
import { buildPickRequest, parsePick } from "../src/worker/resolve/pick";
import { fetchCatalogItem, parseCatalogRef, resolveItem, searchCatalog } from "../src/worker/resolve/resolver";
import { catalogUrl, type Candidate } from "../src/worker/resolve/types";

const cand = (title: string, extra: Partial<Candidate> = {}): Candidate => ({
  source: "ol",
  sourceId: "OL1W",
  type: "book",
  title,
  year: null,
  creators: [],
  imageUrl: null,
  ...extra,
});

const item = (title: string, extra: Partial<ExtractedItem> = {}): ExtractedItem => ({
  type: "book",
  title,
  creator: null,
  yearHint: null,
  timestampSec: 1,
  rank: null,
  sentiment: "recommend",
  quote: null,
  confidence: 0.9,
  ...extra,
});

/** A fake fetch that answers by URL substring. Records every URL it sees. */
function fakeFetch(routes: [string, unknown, number?][]) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const route = routes.find(([part]) => url.includes(part));
    if (!route) return new Response("not found", { status: 404 });
    void init;
    return new Response(JSON.stringify(route[1]), { status: route[2] ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("scoring", () => {
  it("compares strings", () => {
    expect(jaroWinkler("martha", "marhta")).toBeCloseTo(0.961, 3);
    expect(jaroWinkler("abc", "abc")).toBe(1);
    expect(jaroWinkler("abc", "")).toBe(0);
  });

  it("scores titles, keeping subtitles apart but close", () => {
    expect(titleScore("The Goldfinch", "Goldfinch")).toBe(1);
    expect(titleScore("Dune", "Dune: Part Two")).toBe(0.9);
    expect(titleScore("Martyr!", "Martyr")).toBe(1);
    expect(titleScore("Beartown", "The Hunger Games")).toBeLessThan(0.6);
  });

  it("scores creators by last name and years by distance", () => {
    expect(creatorScore("Donna Tartt", ["Tartt, Donna", "Donna Tartt"])).toBe(1);
    expect(creatorScore("Fredrik Backman", ["Stephen King"])).toBe(0);
    expect(creatorScore(null, ["X"])).toBeNull();
    expect(yearScore(2019, 2019)).toBe(1);
    expect(yearScore(2019, 2020)).toBe(0.8);
    expect(yearScore(2019, 2030)).toBe(0);
    expect(yearScore(null, 2019)).toBeNull();
  });

  it("leaves unknown signals out of the weighted score", () => {
    const ref = { title: "Beartown", creator: null, yearHint: null };
    expect(scoreCandidate(ref, cand("Beartown", { year: 2016 }))).toBe(1);
    const withAuthor = { title: "Beartown", creator: "Fredrik Backman", yearHint: null };
    expect(scoreCandidate(withAuthor, cand("Beartown", { creators: ["Someone Else"] }))).toBeCloseTo(0.6 / 0.85, 5);
  });

  it("reads inverted articles as the same title", () => {
    expect(titleScore("The Year of Magical Thinking", "Year of Magical Thinking, The")).toBe(1);
  });

  it("shows the video's spelling for the same title, else the uninverted catalog title", () => {
    expect(displayTitle("Close to shore", "Close to Shore")).toBe("Close to Shore");
    expect(displayTitle("Year of Magical Thinking, The")).toBe("The Year of Magical Thinking");
    expect(displayTitle("Nineteen Eighty-Four", "1984")).toBe("Nineteen Eighty-Four");
  });

  it("breaks near-ties by popularity", () => {
    const ref = { title: "The Year of Magical Thinking", creator: "Joan Didion", yearHint: null };
    const ranked = rank(ref, [
      cand("the year of magical thinking", { sourceId: "dupe", creators: ["joan didion"], popularity: 1 }),
      cand("Year of Magical Thinking, The", { sourceId: "main", creators: ["Joan Didion"], popularity: 29 }),
    ]);
    expect(ranked.map((r) => r.candidate.sourceId)).toEqual(["main", "dupe"]);
  });

  it("ranks by score, then by the source's order", () => {
    const ref = { title: "Dune", creator: null, yearHint: 2021 };
    const ranked = rank(ref, [cand("Dune", { sourceId: "a", year: 1984 }), cand("Dune", { sourceId: "b", year: 2021 })]);
    expect(ranked.map((r) => r.candidate.sourceId)).toEqual(["b", "a"]);
  });
});

describe("lookup key and links", () => {
  it("builds a stable key from type, title, year and creator", () => {
    expect(lookupKey({ type: "book", title: "The Goldfinch", yearHint: null, creator: "Donna Tartt" })).toBe(
      "book:goldfinch::tartt",
    );
    expect(lookupKey({ type: "movie", title: "Dune: Part Two", yearHint: 2024, creator: null })).toBe(
      "movie:dune part two:2024:",
    );
  });

  it("maps library ids to catalog pages", () => {
    expect(catalogUrl("tmdb:movie:603")).toBe("https://www.themoviedb.org/movie/603");
    expect(catalogUrl("tmdb:tv:1396")).toBe("https://www.themoviedb.org/tv/1396");
    expect(catalogUrl("ol:OL82563W")).toBe("https://openlibrary.org/works/OL82563W");
    expect(catalogUrl("gb:zyTCAlFPjgYC")).toBe("https://books.google.com/books?id=zyTCAlFPjgYC");
    expect(catalogUrl("raw:abc")).toBeNull();
  });

  it("accepts only valid catalog references from the client", () => {
    expect(parseCatalogRef({ source: "tmdb", sourceId: "603", type: "movie" })).toEqual({
      source: "tmdb",
      sourceId: "603",
      type: "movie",
    });
    expect(parseCatalogRef({ source: "tmdb", sourceId: "603", type: "book" })).toBeNull();
    expect(parseCatalogRef({ source: "ol", sourceId: "../../x", type: "book" })).toBeNull();
    expect(parseCatalogRef({ source: "evil", sourceId: "1", type: "book" })).toBeNull();
  });
});

describe("Gemini pick", () => {
  it("lists numbered candidates and parses the choice", () => {
    const options = [{ candidate: cand("Dune", { year: 1965, creators: ["Frank Herbert"] }), score: 0.7 }];
    const body = buildPickRequest({ title: "Dune", creator: null, yearHint: null, type: "book" }, options) as {
      contents: { parts: { text: string }[] }[];
    };
    expect(body.contents[0]!.parts[0]!.text).toContain("1. Dune (1965) by Frank Herbert [book]");
    expect(parsePick({ choice: 1 }, 1)).toBe(0);
    expect(parsePick({ choice: 0 }, 1)).toBeNull();
    expect(parsePick({ choice: 7 }, 1)).toBeNull();
    expect(parsePick("junk", 1)).toBeNull();
  });
});

const olSearch = {
  docs: [
    { key: "/works/OL17930368W", title: "The Goldfinch", author_name: ["Donna Tartt"], first_publish_year: 2013, cover_i: 7 },
  ],
};
const olWork = {
  title: "The Goldfinch",
  authors: [{ author: { key: "/authors/OL1A" } }],
  description: { value: "A boy, a painting, grief." },
  subjects: ["Art", "Grief"],
};

describe("resolveItem", () => {
  const noPick = vi.fn(async () => null);

  it("accepts a strong Open Library match without Google Books or Gemini", async () => {
    const { fn, calls } = fakeFetch([
      ["openlibrary.org/search.json", olSearch],
      ["openlibrary.org/works/OL17930368W.json", olWork],
    ]);
    const found = await resolveItem(item("The Goldfinch", { creator: "Donna Tartt" }), { pick: noPick, fetchFn: fn });
    expect(found).toEqual({
      id: "ol:OL17930368W",
      type: "book",
      title: "The Goldfinch",
      year: 2013,
      creators: ["Donna Tartt"],
      genres: ["Art", "Grief"],
      synopsis: "A boy, a painting, grief.",
      imageUrl: "https://covers.openlibrary.org/b/id/7-M.jpg",
      externalIds: { ol: "OL17930368W" },
      source: "ol",
    });
    expect(calls.some((u) => u.includes("googleapis"))).toBe(false);
    expect(noPick).not.toHaveBeenCalled();
  });

  it("keeps only the work's authors, not edition translators", async () => {
    const search = { docs: [{ key: "/works/OL9W", title: "Under the Jaguar Sun", author_name: ["Italo Calvino", "William Weaver", "Tim Parks"] }] };
    const { fn } = fakeFetch([
      ["openlibrary.org/search.json", search],
      ["openlibrary.org/works/OL9W.json", { title: "Under the Jaguar Sun", authors: [{ author: { key: "/authors/OL2A" } }] }],
    ]);
    const found = await resolveItem(item("Under the Jaguar Sun", { creator: "Italo Calvino" }), { pick: noPick, fetchFn: fn });
    expect(found?.creators).toEqual(["Italo Calvino"]);
  });

  it("falls back to Google Books when Open Library has no good match", async () => {
    const { fn } = fakeFetch([
      ["openlibrary.org/search.json", { docs: [] }],
      [
        "googleapis.com/books/v1/volumes",
        {
          items: [
            {
              id: "gb123",
              volumeInfo: {
                title: "Philosophy of the Home",
                authors: ["Emanuele Coccia"],
                publishedDate: "2024-03-05",
                imageLinks: { thumbnail: "http://books.google.com/x.jpg" },
                industryIdentifiers: [{ type: "ISBN_13", identifier: "9780241" }],
              },
            },
          ],
        },
      ],
    ]);
    const found = await resolveItem(item("Philosophy of the Home", { creator: "Emanuele Coccia" }), {
      pick: noPick,
      fetchFn: fn,
    });
    expect(found).toMatchObject({
      id: "gb:gb123",
      year: 2024,
      imageUrl: "https://books.google.com/x.jpg",
      externalIds: { gb: "gb123", isbn13: "9780241" },
    });
  });

  it("asks Gemini on a middling score and follows its choice", async () => {
    const { fn } = fakeFetch([
      ["openlibrary.org/search.json", { docs: [{ key: "/works/OL5W", title: "Hex", author_name: ["Someone Else"] }] }],
      ["googleapis.com/books", { items: [] }],
      ["openlibrary.org/works/OL5W.json", { title: "Hex" }],
    ]);
    const pick = vi.fn(async () => 0);
    const found = await resolveItem(item("Hex", { creator: "Jenni Fagan" }), { pick, fetchFn: fn });
    expect(pick).toHaveBeenCalledOnce();
    expect(found?.id).toBe("ol:OL5W");

    const none = await resolveItem(item("Hex", { creator: "Jenni Fagan" }), { pick: noPick, fetchFn: fn });
    expect(none).toBeNull();
  });

  it("ignores a Google Books error and keeps the Open Library result", async () => {
    const { fn } = fakeFetch([
      ["openlibrary.org/search.json", { docs: [] }],
      ["googleapis.com/books", { error: { code: 429 } }, 429],
    ]);
    expect(await resolveItem(item("Near to the Wild Heart", { creator: "Clarice Lispector" }), { pick: noPick, fetchFn: fn })).toBeNull();
  });

  it("leaves the item unmatched when the Gemini pick fails", async () => {
    const { fn } = fakeFetch([
      ["openlibrary.org/search.json", { docs: [{ key: "/works/OL5W", title: "Hex", author_name: ["Someone Else"] }] }],
      ["googleapis.com/books", { items: [] }],
    ]);
    const pick = vi.fn(async () => {
      throw new Error("Gemini returned 503");
    });
    expect(await resolveItem(item("Hex", { creator: "Jenni Fagan" }), { pick, fetchFn: fn })).toBeNull();
  });

  it("matches a movie on TMDB with the Bearer token and reads the director", async () => {
    const { fn } = fakeFetch([
      ["/search/movie", { results: [{ id: 603, title: "The Matrix", release_date: "1999-03-30", poster_path: "/m.jpg" }] }],
      [
        "/movie/603",
        {
          id: 603,
          title: "The Matrix",
          release_date: "1999-03-30",
          overview: "A hacker learns the truth.",
          poster_path: "/m.jpg",
          genres: [{ name: "Action" }, { name: "Science Fiction" }],
          imdb_id: "tt0133093",
          credits: { crew: [{ job: "Director", name: "Lana Wachowski" }, { job: "Director", name: "Lilly Wachowski" }, { job: "Writer", name: "X" }] },
        },
      ],
    ]);
    const found = await resolveItem(item("The Matrix", { type: "movie", yearHint: 1999 }), {
      tmdbKey: "eyJhbGciOiJIUzI1NiJ9.token",
      pick: noPick,
      fetchFn: fn,
    });
    expect(found).toEqual({
      id: "tmdb:movie:603",
      type: "movie",
      title: "The Matrix",
      year: 1999,
      creators: ["Lana Wachowski", "Lilly Wachowski"],
      genres: ["Action", "Science Fiction"],
      synopsis: "A hacker learns the truth.",
      imageUrl: "https://image.tmdb.org/t/p/w342/m.jpg",
      externalIds: { tmdb: "603", imdb: "tt0133093" },
      source: "tmdb",
    });
    const init = (fn as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]![1];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer eyJhbGciOiJIUzI1NiJ9.token");
  });

  it("sends a v3 TMDB key as api_key and tries TV when a 'movie' has no match", async () => {
    const { fn, calls } = fakeFetch([
      ["/search/movie", { results: [] }],
      ["/search/tv", { results: [{ id: 1396, name: "Breaking Bad", first_air_date: "2008-01-20" }] }],
      ["/tv/1396", { id: 1396, name: "Breaking Bad", first_air_date: "2008-01-20", created_by: [{ name: "Vince Gilligan" }], external_ids: { imdb_id: "tt0903747" } }],
    ]);
    const found = await resolveItem(item("Breaking Bad", { type: "movie" }), {
      tmdbKey: "0123456789abcdef0123456789abcdef",
      pick: noPick,
      fetchFn: fn,
    });
    expect(found).toMatchObject({ id: "tmdb:tv:1396", type: "tv", creators: ["Vince Gilligan"], externalIds: { imdb: "tt0903747" } });
    expect(calls[0]).toContain("api_key=0123456789abcdef0123456789abcdef");
  });

  it("does not resolve movies without a TMDB key", async () => {
    const { fn, calls } = fakeFetch([]);
    expect(await resolveItem(item("The Matrix", { type: "movie" }), { pick: noPick, fetchFn: fn })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("throws a retryable error on a catalog 5xx", async () => {
    const { fn } = fakeFetch([["openlibrary.org/search.json", {}, 503]]);
    await expect(resolveItem(item("Dune"), { pick: noPick, fetchFn: fn })).rejects.toThrow("openlibrary.org returned 503");
  });
});

describe("fix-match catalog calls", () => {
  it("searches books by free text and fetches an Open Library work by id", async () => {
    const { fn, calls } = fakeFetch([
      ["key%3A%2Fworks%2FOL17930368W", olSearch],
      ["openlibrary.org/search.json", olSearch],
      ["openlibrary.org/works/OL17930368W.json", olWork],
      ["googleapis.com/books", { items: [] }],
    ]);
    const results = await searchCatalog("book", "goldfinch tartt", { fetchFn: fn });
    expect(results.map((r) => r.sourceId)).toEqual(["OL17930368W"]);
    expect(calls[0]).toContain("q=goldfinch+tartt");

    const item = await fetchCatalogItem({ source: "ol", sourceId: "OL17930368W", type: "book" }, { fetchFn: fn });
    expect(item?.id).toBe("ol:OL17930368W");
  });

  it("returns null for a catalog id that does not exist", async () => {
    const { fn } = fakeFetch([]);
    expect(await fetchCatalogItem({ source: "tmdb", sourceId: "999999999", type: "movie" }, { tmdbKey: "t", fetchFn: fn })).toBeNull();
  });
});
