import type { ItemType } from "../../shared/types";
import type { ExtractedItem } from "../pipeline/gemini";
import { PermanentError } from "../pipeline/errors";
import { googleBooksItem, googleBooksVolume, searchGoogleBooks, type Volume } from "./googlebooks";
import { ACCEPT, displayTitle, rank, REVIEW, type Ranked } from "./match";
import { openLibraryDetails, openLibraryWork, searchOpenLibrary } from "./openlibrary";
import type { Picker } from "./pick";
import { searchTmdb, tmdbDetails } from "./tmdb";
import type { Candidate, CatalogSource, ResolvedItem } from "./types";

export interface CatalogDeps {
  tmdbKey?: string;
  googleBooksKey?: string;
  fetchFn?: typeof fetch;
}

export interface ResolveDeps extends CatalogDeps {
  pick: Picker;
}

/** Candidates gathered for one item. Google Books results already hold details. */
interface Gathered {
  ranked: Ranked[];
  volumes: Map<string, Volume>;
}

const best = (r: Ranked[]) => r[0]?.score ?? 0;

async function gather(item: ExtractedItem, deps: CatalogDeps): Promise<Gathered> {
  const ref = { title: item.title, creator: item.creator, yearHint: item.yearHint };
  const volumes = new Map<string, Volume>();
  let candidates: Candidate[] = [];

  if (item.type === "book") {
    candidates = await searchOpenLibrary({ title: item.title, author: item.creator }, deps.fetchFn);
    if (best(rank(ref, candidates)) < ACCEPT) {
      const gb = await googleBooksFallback({ title: item.title, author: item.creator }, deps);
      gb.volumes.forEach((v, k) => volumes.set(k, v));
      candidates = [...candidates, ...gb.candidates];
    }
  } else if (deps.tmdbKey) {
    candidates = await searchTmdb(item.type, item.title, deps.tmdbKey, deps.fetchFn);
    // Gemini may call a series a movie or the reverse. Try the other type on a weak match.
    if (best(rank(ref, candidates)) < REVIEW) {
      const other = item.type === "movie" ? "tv" : "movie";
      candidates = [...candidates, ...(await searchTmdb(other, item.title, deps.tmdbKey, deps.fetchFn))];
    }
  }
  return { ranked: rank(ref, candidates), volumes };
}

/**
 * Google Books is only a fallback. Its errors (often 429 without an API key)
 * give no candidates instead of failing or retrying the step.
 */
async function googleBooksFallback(
  query: Parameters<typeof searchGoogleBooks>[0],
  deps: CatalogDeps,
): Promise<{ candidates: Candidate[]; volumes: Map<string, Volume> }> {
  try {
    return await searchGoogleBooks(query, deps.googleBooksKey, deps.fetchFn);
  } catch (err) {
    console.warn("Google Books fallback failed", err instanceof Error ? err.message : err);
    return { candidates: [], volumes: new Map() };
  }
}

/** Full details for a chosen candidate. */
async function details(c: Candidate, volumes: Map<string, Volume>, deps: CatalogDeps): Promise<ResolvedItem> {
  if (c.source === "tmdb") return tmdbDetails(c.type as Exclude<ItemType, "book">, c.sourceId, deps.tmdbKey!, deps.fetchFn);
  if (c.source === "ol") return openLibraryDetails(c, deps.fetchFn);
  const volume = volumes.get(c.sourceId) ?? (await googleBooksVolume(c.sourceId, deps.googleBooksKey, deps.fetchFn));
  return googleBooksItem(volume);
}

const withTitle = (item: ResolvedItem, extracted?: string): ResolvedItem => ({
  ...item,
  title: displayTitle(item.title, extracted),
});

/**
 * Match one extracted item to a catalog entry.
 * Score ≥ ACCEPT: take it. REVIEW to ACCEPT: Gemini picks one of the top 5 or none.
 * Lower: no match (null). Catalog errors propagate (429/5xx are retryable).
 */
export async function resolveItem(item: ExtractedItem, deps: ResolveDeps): Promise<ResolvedItem | null> {
  const { ranked, volumes } = await gather(item, deps);
  const top = ranked[0];
  if (!top || top.score < REVIEW) return null;

  let chosen: Candidate | null = top.candidate;
  if (top.score < ACCEPT) {
    const options = ranked.slice(0, 5);
    const ref = { title: item.title, creator: item.creator, yearHint: item.yearHint, type: item.type };
    let index: number | null = null;
    try {
      index = await deps.pick(ref, options);
    } catch (err) {
      // A failed pick leaves the item unmatched. The user can fix it later.
      console.warn("Gemini pick failed", err instanceof Error ? err.message : err);
    }
    chosen = index === null ? null : (options[index]?.candidate ?? null);
  }
  return chosen ? withTitle(await details(chosen, volumes, deps), item.title) : null;
}

/** Free-text catalog search for the fix-match action. */
export async function searchCatalog(type: ItemType, q: string, deps: CatalogDeps): Promise<Candidate[]> {
  if (type === "book") {
    const ol = await searchOpenLibrary({ q }, deps.fetchFn);
    if (ol.length >= 3) return ol;
    const gb = await googleBooksFallback({ q }, deps);
    return [...ol, ...gb.candidates];
  }
  if (!deps.tmdbKey) throw new PermanentError("The server has no TMDB key.");
  return searchTmdb(type, q, deps.tmdbKey, deps.fetchFn);
}

export interface CatalogRef {
  source: CatalogSource;
  sourceId: string;
  type: ItemType;
}

const SOURCE_ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Validate a catalog reference from the client. */
export function parseCatalogRef(body: Record<string, unknown>): CatalogRef | null {
  const { source, sourceId, type } = body;
  if (typeof sourceId !== "string" || !SOURCE_ID.test(sourceId)) return null;
  if (source === "tmdb" && (type === "movie" || type === "tv")) return { source, sourceId, type };
  if ((source === "ol" || source === "gb") && type === "book") return { source, sourceId, type };
  return null;
}

/** Details for a catalog entry the user picked. Null when the entry does not exist. */
export async function fetchCatalogItem(ref: CatalogRef, deps: CatalogDeps): Promise<ResolvedItem | null> {
  try {
    if (ref.source === "tmdb") {
      if (!deps.tmdbKey) throw new PermanentError("The server has no TMDB key.");
      return withTitle(await tmdbDetails(ref.type as Exclude<ItemType, "book">, ref.sourceId, deps.tmdbKey, deps.fetchFn));
    }
    if (ref.source === "ol") {
      const c = await openLibraryWork(ref.sourceId, deps.fetchFn);
      return c ? withTitle(await openLibraryDetails(c, deps.fetchFn)) : null;
    }
    return withTitle(googleBooksItem(await googleBooksVolume(ref.sourceId, deps.googleBooksKey, deps.fetchFn)));
  } catch (err) {
    // A 404 from the catalog means the id does not exist.
    if (err instanceof PermanentError && / 404$/.test(err.message)) return null;
    throw err;
  }
}
