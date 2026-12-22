import { createModels } from "@earendil-works/pi-ai/models";
import { ConversationBusy, createRegistry, Harness } from "@earendil-works/pi-durable";
import { Agent, type AgentContext, type Connection, type WSMessage } from "agents";
import { PiHarness } from "agents/harness/pi";
import { createAI } from "agents/models/pi-ai";
import type {
  ChatClientFrame,
  ChatServerFrame,
  ChatView,
  DataTableInfo,
  JobProgress,
  Profile,
  SqlResponse,
  UserState,
  VideoActionError,
  VideoDetail,
  VideoSummary,
} from "../../shared/types";
import { CHAT_PROVIDER_ID, chatProvider } from "../chat/model";
import { createChatExtension } from "../chat/tools";
import { projectChat, type ViewLike } from "../chat/view";
import type { Extraction } from "../pipeline/gemini";
import { rawItemId } from "../pipeline/normalize";
import type { PipelineParams, PipelineProgress } from "../pipeline/workflow";
import { parseYouTubeId, watchUrl } from "../pipeline/youtube";
import type { CatalogDeps } from "../resolve/resolver";
import type { ResolvedItem } from "../resolve/types";
import { Library } from "./library";
import {
  browseTable,
  checkReadOnly,
  describeTables,
  isDataTable,
  MAX_OFFSET,
  runReadOnly,
  sqlErrorMessage,
  type RawSql,
} from "./sql";
import { VideoStore, type LookupResult, type Sql, type VideoMeta } from "./store";

export type ActionResult<T> = { ok: true; value: T } | { ok: false; error: VideoActionError };

const MAX_NOTES = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL = new Set(["done", "not_reco", "failed"]);
/** Finished jobs stay in the synced state this long, so open tabs see the result. */
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_CHAT_MESSAGE = 4000;
/** At most one chat frame per this many ms while an answer streams. */
const CHAT_FRAME_MS = 80;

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
  private readonly library = new Library(this.ctx.storage.sql as unknown as Sql);

  // ---- Chat: Pi harness over this object's SQLite ---------------------------

  /** Through AI Gateway with the binding: the gateway holds the Gemini key. */
  private readonly ai = createAI({ binding: this.env.AI, id: this.env.AI_GATEWAY_ID || "default" });
  /** One registry per object, never module scope (Pi keeps a Harness subscribed to it). */
  private readonly registry = createRegistry();
  readonly harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(chatProvider(this.ai, this.env.CHAT_MODEL));
      return Harness.open(
        storage,
        instrument({ models, registry: this.registry, settings: { afterFailedRun: "withdraw", retry: { maxRetries: 2 } } }),
        context,
      );
    },
    defaults: {
      model: { provider: CHAT_PROVIDER_ID, id: this.env.CHAT_MODEL },
      thinkingLevel: "low",
      maxTurns: 12,
    },
    agentName: "reco-chat",
  });

  private chatWatch: Promise<void> | null = null;
  private chatView: ChatView = { messages: [], busy: false, error: null, retrying: false };
  private chatFrameTimer: ReturnType<typeof setTimeout> | null = null;
  /** While a clear runs (until this time), hold back frames that still show the old conversation. */
  private clearingUntil = 0;

  constructor(ctx: AgentContext, env: Env) {
    super(ctx, env);
    this.registry.install(
      createChatExtension({
        library: this.library,
        catalog: () => this.catalogDeps(),
        updateVideoNotes: async (videoId, notes) => {
          const r = await this.updateVideoNotes(videoId, notes);
          return r.ok ? { ok: true } : { ok: false, error: r.error };
        },
        submitVideo: async (url, notes) => {
          const r = await this.submitVideo(url, notes);
          return r.ok ? { ok: true, status: r.value.status, title: r.value.title } : { ok: false, error: r.error };
        },
      }),
    );
    this.lifecycle.use(this.harness);
  }

  async onStart(): Promise<void> {
    this.store.migrate();
    // A run may resume after an eviction; open tabs need its progress.
    for (const _ of this.getConnections()) {
      void this.ensureChatWatch();
      break;
    }
  }

  /** Only the server changes the synced state. Clients get it read-only. */
  validateStateChange(_next: UserState, source: Connection | "server"): void {
    if (source !== "server") throw new Error("State is read-only for clients.");
  }

  async onConnect(connection: Connection): Promise<void> {
    await this.ensureChatWatch();
    connection.send(JSON.stringify({ type: "chat", chat: this.chatView } satisfies ChatServerFrame));
  }

  async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    if (typeof message !== "string") return;
    let frame: ChatClientFrame;
    try {
      frame = JSON.parse(message) as ChatClientFrame;
    } catch {
      return;
    }
    await this.ensureChatWatch();
    const session = this.harness.session();
    if (frame.type === "chat_send") {
      const text = typeof frame.text === "string" ? frame.text.trim().slice(0, MAX_CHAT_MESSAGE) : "";
      const id = typeof frame.id === "string" && /^[\w-]{8,64}$/.test(frame.id) ? frame.id : null;
      if (!text || !id) return;
      const limit = Number(this.env.DAILY_CHAT_LIMIT) || 60;
      if (this.store.chatTurnsSince(Date.now() - DAY_MS) >= limit) {
        return this.notice(connection, `You reached today's limit of ${limit} chat messages. Try again tomorrow.`);
      }
      const operationId = `chat:${id}`;
      try {
        // The client's id makes a resend after a reconnect one submission.
        // One answer at a time: a queued pile of messages would each cost a full run.
        const receipt = await session.submit(text, { operationId, whenBusy: "reject" });
        if (receipt.accepted) this.store.recordChatTurn(operationId, Date.now());
      } catch (err) {
        if (err instanceof ConversationBusy || (err as Error)?.name === "ConversationBusy") {
          return this.notice(connection, "Wait for the current answer, or press Stop.");
        }
        throw err;
      }
    } else if (frame.type === "chat_stop") {
      await session.abort();
    } else if (frame.type === "chat_retry") {
      if (!(await session.busy())) await session.continue().catch(() => undefined);
    } else if (frame.type === "chat_clear") {
      this.clearingUntil = Date.now() + 5_000;
      // A reset while busy waits for the next boundary, so stop the answer first.
      if (await session.busy()) await session.abort();
      await session.reset();
    }
  }

  /** One watch per object. It ends with the object; the next connect or message starts it again. */
  private ensureChatWatch(): Promise<void> {
    this.chatWatch ??= (async () => {
      try {
        const watch = await this.harness.session().watch({ min: 40 });
        this.publishChat(watch.value as unknown as ViewLike, true);
        watch.start(async (call) => {
          if (call.kind === "value") this.publishChat(call.value as unknown as ViewLike, false);
        });
        void watch.closed.then(() => {
          this.chatWatch = null;
        });
      } catch (err) {
        this.chatWatch = null;
        console.error("chat watch failed", err);
      }
    })();
    return this.chatWatch;
  }

  /** Project pi's view and broadcast it, at most once per CHAT_FRAME_MS while streaming. */
  private publishChat(view: ViewLike, now: boolean): void {
    this.chatView = projectChat(view);
    if (this.clearingUntil) {
      // Skip the "Stopped." frame of an answer cut off by a clear: wait for the empty chat.
      if (this.chatView.messages.length > 0 && Date.now() < this.clearingUntil) return;
      this.clearingUntil = 0;
    }
    if (now || !this.chatView.busy) {
      if (this.chatFrameTimer) clearTimeout(this.chatFrameTimer);
      this.chatFrameTimer = null;
      this.broadcastChat();
      return;
    }
    this.chatFrameTimer ??= setTimeout(() => {
      this.chatFrameTimer = null;
      this.broadcastChat();
    }, CHAT_FRAME_MS);
  }

  private notice(connection: Connection, message: string): void {
    connection.send(JSON.stringify({ type: "chat_notice", message } satisfies ChatServerFrame));
  }

  private broadcastChat(): void {
    this.broadcast(JSON.stringify({ type: "chat", chat: this.chatView } satisfies ChatServerFrame));
  }

  private catalogDeps(): CatalogDeps {
    const secrets = this.env as Env & { TMDB_API_KEY?: string; GOOGLE_BOOKS_API_KEY?: string };
    return { tmdbKey: secrets.TMDB_API_KEY || undefined, googleBooksKey: secrets.GOOGLE_BOOKS_API_KEY || undefined };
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

  // ---- Data tab: read-only SQL on this user's own database ---------------------

  private get rawSql(): RawSql {
    return this.ctx.storage.sql as unknown as RawSql;
  }

  private readonly rollbackTx = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  async dataTables(): Promise<DataTableInfo[]> {
    return describeTables(this.rawSql);
  }

  async browseData(name: unknown, offset: unknown): Promise<SqlResponse> {
    if (!isDataTable(name)) return { ok: false, error: "unknown_table", message: "No such table." };
    const start = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), MAX_OFFSET);
    return { ok: true, result: browseTable(this.rawSql, this.rollbackTx, name, start) };
  }

  async runSql(query: unknown): Promise<SqlResponse> {
    const check = checkReadOnly(query);
    if (!check.ok) return check;
    try {
      return { ok: true, result: runReadOnly(this.rawSql, this.rollbackTx, check.query) };
    } catch (err) {
      return { ok: false, error: "sql_error", message: sqlErrorMessage(err) };
    }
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

  /** Delete the whole library and start a new chat. Refused while a video runs. */
  async clearAllData(): Promise<ActionResult<{ videos: number; items: number }>> {
    if (this.store.hasActiveRuns()) return { ok: false, error: "runs_active" };
    const counts = this.store.clearAll();
    this.setState({ jobs: {} });
    const session = this.harness.session();
    this.clearingUntil = Date.now() + 5_000;
    if (await session.busy()) await session.abort();
    await session.reset();
    return { ok: true, value: counts };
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
