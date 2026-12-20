import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";
import type { JobStage } from "../../shared/types";
import type { UserAgent } from "../agent/user-agent";
import { lookupKey } from "../resolve/key";
import { geminiPicker } from "../resolve/pick";
import { resolveItem, type ResolveDeps } from "../resolve/resolver";
import type { ResolvedItem } from "../resolve/types";
import { PermanentError } from "./errors";
import {
  buildExtractRequest,
  callGemini,
  geminiBaseUrl,
  mergeExtractions,
  planClips,
  type ExtractedItem,
  type GeminiConfig,
} from "./gemini";
import { fetchVideoMetadata, rejectionReason, watchUrl } from "./youtube";

export interface PipelineParams {
  videoId: string;
  notes: string | null;
}

export interface PipelineProgress {
  videoId: string;
  stage: JobStage;
  resolved?: number;
  total?: number;
  message?: string;
  [key: string]: unknown;
}

/** Turn a PermanentError into a NonRetryableError so Workflows stops retrying. */
async function permanent<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PermanentError) throw new NonRetryableError(err.message);
    throw err;
  }
}

const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Items resolved at the same time. Keeps Open Library and TMDB well under their rate limits. */
const RESOLVE_CONCURRENCY = 3;

type Secrets = Env & {
  YOUTUBE_API_KEY?: string;
  GEMINI_API_KEY?: string;
  AI_GATEWAY_TOKEN?: string;
  TMDB_API_KEY?: string;
  GOOGLE_BOOKS_API_KEY?: string;
};

/**
 * One run per user and video. Steps: metadata → extract (Gemini decides and
 * lists) → resolve each item against catalogs → save into the user's UserAgent.
 */
export class VideoPipeline extends AgentWorkflow<UserAgent, PipelineParams, PipelineProgress> {
  async run(event: AgentWorkflowEvent<PipelineParams>, step: AgentWorkflowStep) {
    const { videoId, notes } = event.payload;
    const env = this.env as Env;
    const maxSeconds = num(env.MAX_VIDEO_SECONDS, 10800);
    const clipSeconds = num(env.CLIP_SECONDS, 2700);
    const secrets = env as Secrets;
    const gemini = async (): Promise<GeminiConfig> => ({
      baseUrl: await geminiBaseUrl(env.AI, env.AI_GATEWAY_ID),
      model: env.VIDEO_MODEL,
      apiKey: secrets.GEMINI_API_KEY || undefined,
      gatewayToken: secrets.AI_GATEWAY_TOKEN || undefined,
    });

    await this.reportProgress({ videoId, stage: "metadata" });
    const meta = await step.do(
      "metadata",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
      () =>
        permanent(async () => {
          const m = await fetchVideoMetadata(videoId, secrets.YOUTUBE_API_KEY);
          const reason = rejectionReason(m, maxSeconds);
          if (reason) throw new PermanentError(reason);
          // Keep step output small: the description is not needed later.
          return { title: m.title, channel: m.channel, durationSec: m.durationSec };
        }),
    );
    await step.do("save-metadata", () => this.agent.setVideoMetadata(videoId, this.workflowId, meta));

    await this.reportProgress({ videoId, stage: "analyzing" });
    const clips = planClips(meta.durationSec, clipSeconds);
    const requests = clips.length === 0 ? [null] : clips;
    const parts = [];
    for (const [i, clip] of requests.entries()) {
      const part = await step.do(
        `extract-${i}`,
        { retries: { limit: 4, delay: "30 seconds", backoff: "exponential" }, timeout: "15 minutes" },
        () =>
          permanent(async () => {
            const body = buildExtractRequest({ url: watchUrl(videoId), title: meta.title, notes, clip });
            return callGemini(body, await gemini());
          }),
      );
      parts.push(part);
      if (requests.length > 1) {
        await this.reportProgress({ videoId, stage: "analyzing", message: `Part ${i + 1} of ${requests.length}` });
      }
    }
    const extraction = mergeExtractions(parts);

    const deps: ResolveDeps = {
      tmdbKey: secrets.TMDB_API_KEY || undefined,
      googleBooksKey: secrets.GOOGLE_BOOKS_API_KEY || undefined,
      pick: geminiPicker(gemini),
    };
    const total = extraction.items.length;
    const catalog: (ResolvedItem | null)[] = new Array(total).fill(null);
    if (total > 0) await this.reportProgress({ videoId, stage: "resolving", resolved: 0, total });
    for (let start = 0; start < total; start += RESOLVE_CONCURRENCY) {
      const batch = extraction.items.slice(start, start + RESOLVE_CONCURRENCY);
      await Promise.all(
        batch.map(async (item, j) => {
          catalog[start + j] = await this.resolveStep(step, start + j, item, deps);
        }),
      );
      await this.reportProgress({ videoId, stage: "resolving", resolved: start + batch.length, total });
    }

    await this.reportProgress({ videoId, stage: "saving" });
    const saved = await step.do("save", async () => {
      // Return a plain object: the RPC result is a stub with a dispose method.
      const result = await this.agent.saveVideoResults(videoId, this.workflowId, extraction, catalog);
      return { items: result.items };
    });

    const stage: JobStage = extraction.isReco ? "done" : "not_reco";
    await this.reportProgress({ videoId, stage, total: saved.items });
    return { videoId, isReco: extraction.isReco, items: saved.items };
  }

  /**
   * Match one item. The user's lookup cache comes first. A step that still
   * fails after its retries leaves the item unmatched; it never fails the video.
   */
  private async resolveStep(
    step: AgentWorkflowStep,
    index: number,
    item: ExtractedItem,
    deps: ResolveDeps,
  ): Promise<ResolvedItem | null> {
    try {
      return await step.do(
        `resolve-${index}`,
        { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" },
        () =>
          permanent(async () => {
            const key = lookupKey(item);
            const cached = await this.agent.getLookup(key);
            if (cached.hit) return cached.item;
            const found = await resolveItem(item, deps);
            await this.agent.putLookup(key, found);
            return found;
          }),
      );
    } catch (err) {
      console.warn(`resolve-${index} failed for "${item.title}"`, err instanceof Error ? err.message : err);
      return null;
    }
  }
}
