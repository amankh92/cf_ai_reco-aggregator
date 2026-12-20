import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { NonRetryableError } from "cloudflare:workflows";
import type { JobStage } from "../../shared/types";
import type { UserAgent } from "../agent/user-agent";
import { PermanentError } from "./errors";
import { buildExtractRequest, callGemini, geminiBaseUrl, mergeExtractions, planClips } from "./gemini";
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

/**
 * One run per user and video. Steps: metadata → extract (Gemini decides and
 * lists) → save into the user's UserAgent. Catalog resolution comes in Phase 3.
 */
export class VideoPipeline extends AgentWorkflow<UserAgent, PipelineParams, PipelineProgress> {
  async run(event: AgentWorkflowEvent<PipelineParams>, step: AgentWorkflowStep) {
    const { videoId, notes } = event.payload;
    const env = this.env as Env;
    const maxSeconds = num(env.MAX_VIDEO_SECONDS, 10800);
    const clipSeconds = num(env.CLIP_SECONDS, 2700);
    const secrets = env as Env & { YOUTUBE_API_KEY?: string; GEMINI_API_KEY?: string; AI_GATEWAY_TOKEN?: string };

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
            const baseUrl = await geminiBaseUrl(env.AI, env.AI_GATEWAY_ID);
            const body = buildExtractRequest({ url: watchUrl(videoId), title: meta.title, notes, clip });
            return callGemini(body, {
              baseUrl,
              model: env.VIDEO_MODEL,
              apiKey: secrets.GEMINI_API_KEY,
              gatewayToken: secrets.AI_GATEWAY_TOKEN,
            });
          }),
      );
      parts.push(part);
      if (requests.length > 1) {
        await this.reportProgress({ videoId, stage: "analyzing", message: `Part ${i + 1} of ${requests.length}` });
      }
    }
    const extraction = mergeExtractions(parts);

    await this.reportProgress({ videoId, stage: "saving" });
    const saved = await step.do("save", () =>
      this.agent.saveVideoResults(videoId, this.workflowId, extraction),
    );

    const stage: JobStage = extraction.isReco ? "done" : "not_reco";
    await this.reportProgress({ videoId, stage, total: saved.items });
    return { videoId, isReco: extraction.isReco, items: saved.items };
  }
}
