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

export interface MentionView {
  itemId: string;
  type: ItemType;
  title: string;
  year: number | null;
  creators: string | null;
  resolved: boolean;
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
  | "busy";
