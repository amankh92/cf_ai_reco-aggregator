import type { CatalogCandidate, CatalogSource, ItemType } from "../../shared/types";

export type { CatalogSource };
/** One search result from a catalog, before scoring. */
export type Candidate = CatalogCandidate;

/** A matched catalog item with the fields the library stores. */
export interface ResolvedItem {
  /** Library id, e.g. tmdb:movie:603, ol:OL82563W, gb:zyTCAlFPjgYC. */
  id: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string[];
  genres: string[];
  synopsis: string | null;
  imageUrl: string | null;
  externalIds: Record<string, string>;
  source: CatalogSource;
}

/** The library id of a catalog candidate: tmdb:movie:603, ol:OL82563W, gb:abc. */
export function libraryIdOf(c: Pick<Candidate, "source" | "sourceId" | "type">): string {
  return c.source === "tmdb" ? `tmdb:${c.type}:${c.sourceId}` : `${c.source}:${c.sourceId}`;
}

/** The public catalog page for a library id, or null for an unmatched (raw:) item. */
export function catalogUrl(id: string): string | null {
  const [source, a, b] = id.split(":");
  if (source === "tmdb" && b) return `https://www.themoviedb.org/${a}/${b}`;
  if (source === "ol" && a) return `https://openlibrary.org/works/${a}`;
  if (source === "gb" && a) return `https://books.google.com/books?id=${a}`;
  return null;
}
