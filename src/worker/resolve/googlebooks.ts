import { getJson, yearOf } from "./http";
import type { Candidate, ResolvedItem } from "./types";

const API = "https://www.googleapis.com/books/v1/volumes";

interface Volume {
  id: string;
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publishedDate?: string;
    description?: string;
    categories?: string[];
    imageLinks?: { thumbnail?: string };
    industryIdentifiers?: { type: string; identifier: string }[];
  };
}

const https = (url: string | undefined) => (url ? url.replace(/^http:/, "https:") : null);

/** The API key is optional. Without it, Google Books allows a small anonymous quota. */
export async function searchGoogleBooks(
  query: { title: string; author: string | null } | { q: string },
  apiKey: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<{ candidates: Candidate[]; volumes: Map<string, Volume> }> {
  const url = new URL(API);
  const q = "q" in query ? query.q : `intitle:${query.title}${query.author ? ` inauthor:${query.author}` : ""}`;
  url.searchParams.set("q", q);
  url.searchParams.set("maxResults", "5");
  url.searchParams.set("printType", "books");
  if (apiKey) url.searchParams.set("key", apiKey);
  const body = await getJson<{ items?: Volume[] }>(url, {}, fetchFn);
  const volumes = new Map((body.items ?? []).map((v) => [v.id, v]));
  const candidates = (body.items ?? []).map((v) => ({
    source: "gb" as const,
    sourceId: v.id,
    type: "book" as const,
    title: v.volumeInfo?.title ?? "",
    year: yearOf(v.volumeInfo?.publishedDate),
    creators: v.volumeInfo?.authors ?? [],
    imageUrl: https(v.volumeInfo?.imageLinks?.thumbnail),
  }));
  return { candidates, volumes };
}

/** Google Books search results already hold the details. */
export function googleBooksItem(v: Volume): ResolvedItem {
  const info = v.volumeInfo ?? {};
  const isbn = info.industryIdentifiers?.find((i) => i.type === "ISBN_13")?.identifier;
  return {
    id: `gb:${v.id}`,
    type: "book",
    title: info.title ?? "",
    year: yearOf(info.publishedDate),
    creators: (info.authors ?? []).slice(0, 5),
    genres: (info.categories ?? []).slice(0, 8),
    synopsis: info.description?.trim().slice(0, 2000) || null,
    imageUrl: https(info.imageLinks?.thumbnail),
    externalIds: { gb: v.id, ...(isbn ? { isbn13: isbn } : {}) },
    source: "gb",
  };
}

export type { Volume };

/** One volume by id. For the fix-match action. */
export async function googleBooksVolume(
  volumeId: string,
  apiKey: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<Volume> {
  const url = new URL(`${API}/${encodeURIComponent(volumeId)}`);
  if (apiKey) url.searchParams.set("key", apiKey);
  return getJson<Volume>(url, {}, fetchFn);
}
