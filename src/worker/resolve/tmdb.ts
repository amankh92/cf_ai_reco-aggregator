import type { ItemType } from "../../shared/types";
import { getJson, yearOf } from "./http";
import type { Candidate, ResolvedItem } from "./types";

const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/w342";

/**
 * TMDB accepts a v4 "API Read Access Token" (Bearer) or a v3 API key (32 hex
 * characters, sent as api_key). Accept both.
 */
function authed(path: string, credential: string, params: Record<string, string> = {}) {
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const init: RequestInit = { headers: { accept: "application/json" } };
  if (/^[0-9a-f]{32}$/i.test(credential)) url.searchParams.set("api_key", credential);
  else init.headers = { accept: "application/json", authorization: `Bearer ${credential}` };
  return { url, init };
}

interface SearchResult {
  results?: {
    id: number;
    title?: string;
    name?: string;
    release_date?: string;
    first_air_date?: string;
    poster_path?: string | null;
    overview?: string;
  }[];
}

export async function searchTmdb(
  type: Exclude<ItemType, "book">,
  query: string,
  credential: string,
  fetchFn: typeof fetch = fetch,
): Promise<Candidate[]> {
  // No year filter: a wrong year hint would hide the right result. The score uses the year.
  const params: Record<string, string> = { query, include_adult: "false", page: "1" };
  const { url, init } = authed(`/search/${type}`, credential, params);
  const body = await getJson<SearchResult>(url, init, fetchFn);
  return (body.results ?? []).slice(0, 5).map((r) => ({
    source: "tmdb" as const,
    sourceId: String(r.id),
    type,
    title: r.title ?? r.name ?? "",
    year: yearOf(type === "movie" ? r.release_date : r.first_air_date),
    creators: [],
    imageUrl: r.poster_path ? `${IMG}${r.poster_path}` : null,
    hint: r.overview?.trim().slice(0, 200) || undefined,
  }));
}

interface Details {
  id: number;
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
  overview?: string;
  poster_path?: string | null;
  genres?: { name: string }[];
  imdb_id?: string | null;
  created_by?: { name: string }[];
  credits?: { crew?: { job?: string; name: string }[] };
  external_ids?: { imdb_id?: string | null };
}

/** Details with director (movie) or creators (TV), genres and IMDb id. */
export async function tmdbDetails(
  type: Exclude<ItemType, "book">,
  id: string,
  credential: string,
  fetchFn: typeof fetch = fetch,
): Promise<ResolvedItem> {
  const append = type === "movie" ? "credits" : "external_ids";
  const { url, init } = authed(`/${type}/${encodeURIComponent(id)}`, credential, { append_to_response: append });
  const d = await getJson<Details>(url, init, fetchFn);
  const creators =
    type === "movie"
      ? (d.credits?.crew ?? []).filter((c) => c.job === "Director").map((c) => c.name)
      : (d.created_by ?? []).map((c) => c.name);
  const imdb = d.imdb_id ?? d.external_ids?.imdb_id ?? null;
  return {
    id: `tmdb:${type}:${d.id}`,
    type,
    title: d.title ?? d.name ?? "",
    year: yearOf(type === "movie" ? d.release_date : d.first_air_date),
    creators: [...new Set(creators)].slice(0, 5),
    genres: (d.genres ?? []).map((g) => g.name).slice(0, 8),
    synopsis: d.overview?.trim() || null,
    imageUrl: d.poster_path ? `${IMG}${d.poster_path}` : null,
    externalIds: { tmdb: String(d.id), ...(imdb ? { imdb } : {}) },
    source: "tmdb",
  };
}

/** TMDB's recommendations for a movie or show. */
export async function tmdbRecommendations(
  type: Exclude<ItemType, "book">,
  id: string,
  credential: string,
  fetchFn: typeof fetch = fetch,
): Promise<Candidate[]> {
  const { url, init } = authed(`/${type}/${encodeURIComponent(id)}/recommendations`, credential, { page: "1" });
  const body = await getJson<SearchResult>(url, init, fetchFn);
  return (body.results ?? []).map((r) => ({
    source: "tmdb" as const,
    sourceId: String(r.id),
    type,
    title: r.title ?? r.name ?? "",
    year: yearOf(type === "movie" ? r.release_date : r.first_air_date),
    creators: [],
    imageUrl: r.poster_path ? `${IMG}${r.poster_path}` : null,
    hint: r.overview?.trim().slice(0, 200) || undefined,
  }));
}
