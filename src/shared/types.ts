/** Types shared by the Worker and the SPA. No runtime code. */

export type JobStage =
  | "queued"
  | "metadata"
  | "analyzing"
  | "resolving"
  | "saving"
  | "done"
  | "not_reco"
  | "failed";

export interface JobProgress {
  stage: JobStage;
  resolved?: number;
  total?: number;
  message?: string;
  updatedAt: number;
}

/** State synced to every open tab over the agent WebSocket. */
export interface UserState {
  jobs: Record<string, JobProgress>;
}

export interface Profile {
  email: string;
  videos: number;
  items: number;
}

export type ItemType = "book" | "movie" | "tv";
export type Sentiment = "recommend" | "neutral" | "against";
export type VideoStatus = "queued" | "running" | "done" | "not_reco" | "failed";

export interface VideoSummary {
  id: string;
  url: string;
  notes: string | null;
  title: string | null;
  channel: string | null;
  durationSec: number | null;
  status: VideoStatus;
  isReco: boolean | null;
  domains: ItemType[];
  reason: string | null;
  failReason: string | null;
  itemCount: number;
  submittedAt: number;
  updatedAt: number;
}

export type CatalogSource = "tmdb" | "ol" | "gb";

/** One catalog search result. Shown in the fix-match panel. */
export interface CatalogCandidate {
  source: CatalogSource;
  /** Id inside the source: TMDB numeric id, Open Library work id (OL…W), Google Books volume id. */
  sourceId: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string[];
  imageUrl: string | null;
  /** A short description, to help the Gemini pick. */
  hint?: string;
  /** Edition count (Open Library). Breaks ties between near-equal scores. */
  popularity?: number;
}

export interface MentionView {
  itemId: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string | null;
  resolved: boolean;
  imageUrl: string | null;
  /** The catalog page, for a matched item. */
  catalogUrl: string | null;
  timestampSec: number | null;
  rank: number | null;
  sentiment: Sentiment;
  quote: string | null;
}

export interface VideoDetail extends VideoSummary {
  mentions: MentionView[];
}

/** Error codes the API returns for video actions. */
export type VideoActionError =
  | "invalid_url"
  | "notes_too_long"
  | "daily_limit"
  | "not_found"
  | "busy"
  | "invalid_match"
  | "catalog_unavailable"
  /** Clear all data refused: a video is still queued or running. */
  | "runs_active";

// ---- Chat ------------------------------------------------------------------

export interface ChatToolCall {
  id: string;
  name: string;
  /** Short argument summary, e.g. the search query. */
  summary: string;
  status: "running" | "done" | "error";
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  /** Markdown for the assistant, plain text for the user. */
  text: string;
  tools: ChatToolCall[];
  streaming?: boolean;
}

/** The chat as the browser shows it. The server sends a fresh one on each change. */
export interface ChatView {
  messages: ChatMessage[];
  busy: boolean;
  /** Why the last run ended without an answer, if it did. */
  error: string | null;
  /** A retry of the model request is waiting. */
  retrying: boolean;
}

/** Browser → server chat frames over the agent WebSocket. */
export type ChatClientFrame =
  | { type: "chat_send"; id: string; text: string }
  | { type: "chat_stop" }
  | { type: "chat_retry" }
  /** Start a new conversation. The library is not touched. */
  | { type: "chat_clear" };

/** Server → browser chat frames: the chat, or a notice for one tab (limit reached, busy). */
export type ChatServerFrame = { type: "chat"; chat: ChatView } | { type: "chat_notice"; message: string };

/** Data tab: one cell of a query result. Long text arrives shortened. */
export type SqlCell = string | number | null;

export interface SqlResult {
  columns: string[];
  rows: SqlCell[][];
  /** More rows exist than were returned. */
  truncated: boolean;
  /** Row count of the whole table, when browsing one. */
  total?: number;
}

export type SqlError = "empty" | "too_long" | "multiple" | "read_only" | "sql_error" | "unknown_table";

export type SqlResponse = { ok: true; result: SqlResult } | { ok: false; error: SqlError; message: string };

export interface DataTableInfo {
  name: string;
  rows: number;
  columns: { name: string; type: string; pk: boolean }[];
}
