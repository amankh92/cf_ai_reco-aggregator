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
