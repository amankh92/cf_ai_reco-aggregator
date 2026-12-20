import { getJson, USER_AGENT } from "./http";
import type { Candidate, ResolvedItem } from "./types";

const API = "https://openlibrary.org";
const cover = (id: number | undefined) => (id ? `https://covers.openlibrary.org/b/id/${id}-M.jpg` : null);
const init: RequestInit = { headers: { accept: "application/json", "user-agent": USER_AGENT } };

interface SearchDoc {
  key: string; // "/works/OL82563W"
  title?: string;
  author_name?: string[];
  first_publish_year?: number;
  cover_i?: number;
  edition_count?: number;
}

/** Search by title and author, or by free text (`{ q }`) for the fix-match search. */
export async function searchOpenLibrary(
  query: { title: string; author: string | null } | { q: string },
  fetchFn: typeof fetch = fetch,
): Promise<Candidate[]> {
  const url = new URL(`${API}/search.json`);
  if ("q" in query) url.searchParams.set("q", query.q);
  else {
    url.searchParams.set("title", query.title);
    if (query.author) url.searchParams.set("author", query.author);
  }
  url.searchParams.set("limit", "5");
  url.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,edition_count");
  const body = await getJson<{ docs?: SearchDoc[] }>(url, init, fetchFn);
  return (body.docs ?? []).map((d) => ({
    source: "ol" as const,
    sourceId: d.key.replace("/works/", ""),
    type: "book" as const,
    title: d.title ?? "",
    year: d.first_publish_year ?? null,
    creators: d.author_name ?? [],
    imageUrl: cover(d.cover_i),
    popularity: d.edition_count ?? 0,
  }));
}

interface Work {
  title?: string;
  authors?: unknown[];
  description?: string | { value?: string };
  subjects?: string[];
  covers?: number[];
}

/** Work details: description and subjects. Fields from the search result fill the rest. */
export async function openLibraryDetails(c: Candidate, fetchFn: typeof fetch = fetch): Promise<ResolvedItem> {
  const work = await getJson<Work>(`${API}/works/${encodeURIComponent(c.sourceId)}.json`, init, fetchFn);
  const description = typeof work.description === "string" ? work.description : work.description?.value;
  // Search results list translators and narrators of editions too. The work
  // record lists only its authors, so keep that many names (they come first).
  const authorCount = Math.max(1, work.authors?.length ?? 1);
  return {
    id: `ol:${c.sourceId}`,
    type: "book",
    title: work.title ?? c.title,
    year: c.year,
    creators: c.creators.slice(0, Math.min(authorCount, 5)),
    genres: (work.subjects ?? []).slice(0, 8),
    synopsis: description?.trim().slice(0, 2000) || null,
    imageUrl: c.imageUrl ?? cover(work.covers?.[0]),
    externalIds: { ol: c.sourceId },
    source: "ol",
  };
}

/** One work as a candidate, by work id (OL…W). For the fix-match action. */
export async function openLibraryWork(workId: string, fetchFn: typeof fetch = fetch): Promise<Candidate | null> {
  const found = await searchOpenLibrary({ q: `key:/works/${workId}` }, fetchFn);
  return found.find((c) => c.sourceId === workId) ?? null;
}

/** Popular works that share a subject, most editions first. */
export async function openLibraryBySubject(subject: string, fetchFn: typeof fetch = fetch): Promise<Candidate[]> {
  const url = new URL(`${API}/search.json`);
  url.searchParams.set("subject", subject);
  url.searchParams.set("sort", "editions");
  url.searchParams.set("limit", "15");
  url.searchParams.set("fields", "key,title,author_name,first_publish_year,cover_i,edition_count");
  const body = await getJson<{ docs?: SearchDoc[] }>(url, init, fetchFn);
  return (body.docs ?? []).map((d) => ({
    source: "ol" as const,
    sourceId: d.key.replace("/works/", ""),
    type: "book" as const,
    title: d.title ?? "",
    year: d.first_publish_year ?? null,
    creators: d.author_name ?? [],
    imageUrl: cover(d.cover_i),
    popularity: d.edition_count ?? 0,
  }));
}
