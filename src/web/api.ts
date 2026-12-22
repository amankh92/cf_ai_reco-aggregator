import type {
  CatalogCandidate,
  DataTableInfo,
  ItemType,
  Profile,
  SqlResponse,
  VideoActionError,
  VideoDetail,
  VideoSummary,
} from "../shared/types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: VideoActionError | "unauthorized" | "too_large" | "unknown",
  ) {
    super(code);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, (body.error as ApiError["code"]) ?? "unknown");
  }
  return (await res.json()) as T;
}

/** Data tab calls: a refused or failed query comes back as a message, not an exception. */
async function sqlCall(path: string, init?: RequestInit): Promise<SqlResponse> {
  const res = await fetch(path, {
    ...init,
    headers: init?.body ? { "content-type": "application/json" } : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.ok) return { ok: true, result: body as never };
  if (typeof body.message === "string" && typeof body.error === "string") {
    return { ok: false, error: body.error as never, message: body.message };
  }
  throw new ApiError(res.status, (body.error as ApiError["code"]) ?? "unknown");
}

export const api = {
  me: () => call<Profile>("/api/me"),
  videos: () => call<VideoSummary[]>("/api/videos"),
  video: (id: string) => call<VideoDetail>(`/api/videos/${encodeURIComponent(id)}`),
  submit: (url: string, notes: string) =>
    call<VideoSummary>("/api/videos", { method: "POST", body: JSON.stringify({ url, notes }) }),
  saveNotes: (id: string, notes: string) =>
    call<VideoSummary>(`/api/videos/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ notes }) }),
  reanalyze: (id: string) =>
    call<VideoSummary>(`/api/videos/${encodeURIComponent(id)}/reanalyze`, { method: "POST" }),
  clearAllData: () => call<{ videos: number; items: number }>("/api/data", { method: "DELETE" }),
  dataTables: () => call<DataTableInfo[]>("/api/data/tables"),
  browseData: (name: string, offset: number) =>
    sqlCall(`/api/data/tables/${encodeURIComponent(name)}?offset=${offset}`),
  runSql: (query: string) => sqlCall("/api/sql", { method: "POST", body: JSON.stringify({ query }) }),
  searchCatalog: (type: ItemType, q: string) =>
    call<CatalogCandidate[]>(`/api/catalog/search?${new URLSearchParams({ type, q })}`),
  resolveItem: (itemId: string, pick: Pick<CatalogCandidate, "source" | "sourceId" | "type"> | null) =>
    call<{ id: string }>(`/api/items/${encodeURIComponent(itemId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(pick ? { source: pick.source, sourceId: pick.sourceId, type: pick.type } : { none: true }),
    }),
};

const MESSAGES: Record<string, string> = {
  invalid_url: "That is not a YouTube video link.",
  notes_too_long: "Notes can be at most 2000 characters.",
  daily_limit: "You reached today's limit of video runs. Try again tomorrow.",
  not_found: "That video is not in your library.",
  busy: "This video is still being analyzed.",
  invalid_match: "That catalog entry cannot be used for this item.",
  catalog_unavailable: "The catalog search is not available right now. Try again later.",
  unauthorized: "Your session ended. Reload the page to sign in.",
  too_large: "That request is too large.",
  runs_active: "A video is still being analyzed. Wait until it finishes, then try again.",
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return MESSAGES[err.code] ?? `Something went wrong (${err.status}).`;
  return "Something went wrong. Check your connection.";
}
