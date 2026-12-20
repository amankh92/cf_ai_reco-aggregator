import { Agent } from "agents";
import type {
  JobProgress,
  Profile,
  UserState,
  VideoActionError,
  VideoDetail,
  VideoSummary,
} from "../../shared/types";
import type { Extraction } from "../pipeline/gemini";
import { rawItemId } from "../pipeline/normalize";
import type { PipelineParams, PipelineProgress } from "../pipeline/workflow";
import { parseYouTubeId, watchUrl } from "../pipeline/youtube";
import type { ResolvedItem } from "../resolve/types";
import { VideoStore, type LookupResult, type Sql, type VideoMeta } from "./store";

export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: VideoActionError };

const MAX_NOTES = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL = new Set(["done", "not_reco", "failed"]);
/** Finished jobs stay in the synced state this long, so open tabs see the result. */
const JOB_TTL_MS = 10 * 60 * 1000;

function cleanNotes(notes: unknown): { ok: true; value: string | null } | { ok: false } {
  if (notes === undefined || notes === null) return { ok: true, value: null };
  if (typeof notes !== "string") return { ok: false };
  const trimmed = notes.trim();
  if (trimmed.length > MAX_NOTES) return { ok: false };
  return { ok: true, value: trimmed === "" ? null : trimmed };
}

/**
 * One instance per user. The instance name is the user's normalized email.
 * The Worker derives the name from the verified Access JWT; clients never pick it.
 */
export class UserAgent extends Agent<Env, UserState> {
  initialState: UserState = { jobs: {} };

  private readonly store = new VideoStore(this.ctx.storage.sql as unknown as Sql, (fn) =>
    this.ctx.storage.transactionSync(fn),
  );

  async onStart(): Promise<void> {
    this.store.migrate();
  }

  // ---- RPC from the Worker -------------------------------------------------

  async getProfile(): Promise<Profile> {
    return this.store.profile(this.name);
  }

  async listVideos(): Promise<VideoSummary[]> {
    return this.store.listVideos();
  }

  async getVideoDetail(videoId: string): Promise<VideoDetail | null> {
    return this.store.getVideoDetail(videoId);
  }

  async submitVideo(url: unknown, notes: unknown): Promise<ActionResult<VideoSummary>> {
    const videoId = typeof url === "string" && url.length <= 500 ? parseYouTubeId(url) : null;
    if (!videoId) return { ok: false, error: "invalid_url" };
    const cleaned = cleanNotes(notes);
    if (!cleaned.ok) return { ok: false, error: "notes_too_long" };

    // Same user, same video: return the existing row. Re-analyze is a separate action.
    const existing = this.store.getVideo(videoId);
    if (existing) return { ok: true, value: existing };

    if (!this.underDailyLimit()) return { ok: false, error: "daily_limit" };
    this.store.insertVideo(videoId, watchUrl(videoId), cleaned.value, Date.now());
    await this.startRun(videoId, cleaned.value);
    return { ok: true, value: this.store.getVideo(videoId)! };
  }

  async updateVideoNotes(videoId: string, notes: unknown): Promise<ActionResult<VideoSummary>> {
    const cleaned = cleanNotes(notes);
    if (!cleaned.ok) return { ok: false, error: "notes_too_long" };
    if (!this.store.setNotes(videoId, cleaned.value, Date.now())) return { ok: false, error: "not_found" };
    return { ok: true, value: this.store.getVideo(videoId)! };
  }

  async reanalyzeVideo(videoId: string): Promise<ActionResult<VideoSummary>> {
    const video = this.store.getVideo(videoId);
    if (!video) return { ok: false, error: "not_found" };
    if (video.status === "queued" || video.status === "running") return { ok: false, error: "busy" };
    if (!this.underDailyLimit()) return { ok: false, error: "daily_limit" };
    await this.startRun(videoId, video.notes);
    return { ok: true, value: this.store.getVideo(videoId)! };
  }

  /**
   * Fix match: point the item at `target`, or unmatch it when `target` is null.
   * The Worker fetched `target` from the catalog; this only stores it.
   */
  async relinkItem(itemId: string, target: ResolvedItem | null): Promise<ActionResult<{ id: string }>> {
    const item = this.store.getItem(itemId);
    if (!item) return { ok: false, error: "not_found" };
    if (target && target.type !== item.type && (target.type === "book") !== (item.type === "book")) {
      // A movie can become a TV show, but a book cannot become either.
      return { ok: false, error: "invalid_match" };
    }
    const rawId = await rawItemId(item.type, item.title);
    const id = this.store.relinkItem(itemId, target, rawId, Date.now());
    return id ? { ok: true, value: { id } } : { ok: false, error: "not_found" };
  }

  // ---- RPC from VideoPipeline ----------------------------------------------

  async getLookup(key: string): Promise<LookupResult> {
    return this.store.getLookup(key, Date.now());
  }

  async putLookup(key: string, item: ResolvedItem | null): Promise<void> {
    this.store.putLookup(key, item, Date.now());
  }

  async setVideoMetadata(videoId: string, workflowId: string, meta: VideoMeta): Promise<void> {
    this.store.setMetadata(videoId, workflowId, meta, Date.now());
  }

  /** `catalog[i]` is the match for `extraction.items[i]`, or null when unmatched. */
  async saveVideoResults(
    videoId: string,
    workflowId: string,
    extraction: Extraction,
    catalog: (ResolvedItem | null)[] = [],
  ): Promise<{ items: number }> {
    const matches = await Promise.all(
      extraction.items.map(async (item, i) => {
        const match = catalog[i] ?? null;
        return { id: match ? match.id : await rawItemId(item.type, item.title), catalog: match };
      }),
    );
    return this.store.saveResults(videoId, workflowId, extraction, matches, Date.now()) ?? { items: 0 };
  }

  // ---- Workflow callbacks --------------------------------------------------

  async onWorkflowProgress(_workflowName: string, workflowId: string, progress: unknown): Promise<void> {
    const p = progress as PipelineProgress;
    if (!p?.videoId) return;
    if (p.stage === "metadata") this.store.markRunning(workflowId, Date.now());
    this.setJob(p.videoId, { stage: p.stage, resolved: p.resolved, total: p.total, message: p.message });
  }

  async onWorkflowError(_workflowName: string, workflowId: string, error: string): Promise<void> {
    // Drop the error class prefix that Workflows adds, e.g. "NonRetryableError: ".
    const reason = (String(error || "").replace(/^\w*Error:\s*/, "") || "The pipeline failed.").slice(0, 300);
    const videoId = this.store.markFailed(workflowId, reason, Date.now());
    if (videoId) this.setJob(videoId, { stage: "failed", message: reason });
  }

  // ---- Internals -----------------------------------------------------------

  private underDailyLimit(): boolean {
    const limit = Number(this.env.DAILY_RUN_LIMIT) || 20;
    return this.store.runsSince(Date.now() - DAY_MS) < limit;
  }

  private async startRun(videoId: string, notes: string | null): Promise<void> {
    // Record the run id first, so callbacks that arrive early find the video.
    const workflowId = crypto.randomUUID();
    this.store.startRun(videoId, workflowId, Date.now());
    this.setJob(videoId, { stage: "queued" });
    const params: PipelineParams = { videoId, notes };
    try {
      await this.runWorkflow("VIDEO_PIPELINE", params, { id: workflowId, metadata: { videoId } });
    } catch (err) {
      const reason = "The pipeline could not start. Try again.";
      this.store.markFailed(workflowId, reason, Date.now());
      this.setJob(videoId, { stage: "failed", message: reason });
      console.error("runWorkflow failed", err);
    }
  }

  private setJob(videoId: string, job: Omit<JobProgress, "updatedAt">): void {
    const now = Date.now();
    const jobs: UserState["jobs"] = {};
    for (const [id, j] of Object.entries(this.state.jobs)) {
      if (!(TERMINAL.has(j.stage) && now - j.updatedAt > JOB_TTL_MS)) jobs[id] = j;
    }
    jobs[videoId] = { ...job, updatedAt: now };
    this.setState({ jobs });
  }
}
