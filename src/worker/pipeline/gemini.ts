import type { ItemType, Sentiment } from "../../shared/types";
import { PermanentError } from "./errors";
import { normalizeTitle } from "./normalize";

export interface ExtractedItem {
  type: ItemType;
  title: string;
  creator: string | null;
  yearHint: number | null;
  timestampSec: number | null;
  rank: number | null;
  sentiment: Sentiment;
  quote: string | null;
  confidence: number;
}

export interface Extraction {
  isReco: boolean;
  reason: string;
  domains: ItemType[];
  items: ExtractedItem[];
}

export interface Clip {
  startSec: number;
  endSec: number;
}

const TYPES: readonly ItemType[] = ["book", "movie", "tv"];
const SENTIMENTS: readonly Sentiment[] = ["recommend", "neutral", "against"];
const MAX_ITEMS = 200;
const MAX_NOTES = 2000;

/**
 * Split a long video into clips. Returns an empty list when the whole video
 * fits in one request (no clipping).
 */
export function planClips(durationSec: number, clipSeconds: number): Clip[] {
  if (durationSec <= clipSeconds) return [];
  const clips: Clip[] = [];
  for (let start = 0; start < durationSec; start += clipSeconds) {
    clips.push({ startSec: start, endSec: Math.min(start + clipSeconds, durationSec) });
  }
  return clips;
}

/** JSON Schema for the response. Kept to the subset Gemini supports. */
export const EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    isReco: { type: "boolean" },
    reason: { type: "string" },
    domains: { type: "array", items: { type: "string", enum: TYPES } },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: TYPES },
          title: { type: "string" },
          // Optional fields use plain types and are left out of "required".
          creator: { type: "string" },
          yearHint: { type: "integer" },
          timestampSec: { type: "integer" },
          rank: { type: "integer" },
          sentiment: { type: "string", enum: SENTIMENTS },
          quote: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["type", "title", "sentiment", "timestampSec", "quote", "confidence"],
      },
    },
  },
  required: ["isReco", "reason", "domains", "items"],
} as const;

const SYSTEM_PROMPT = `You analyze YouTube videos for a personal library of book, movie and TV show recommendations.

First decide isReco: true if the video recommends, ranks or reviews specific books, movies or TV shows as picks (for example a top-10 list, a "what I read this month" video, or a review roundup). Otherwise false. Give a one-sentence reason either way.

If isReco is false, return an empty items list.

If isReco is true, list every work the speaker presents as a pick:
- type: "book", "movie" or "tv". For an adaptation, use the form the speaker talks about.
- title: the exact title. Use on-screen text (covers, title cards) to fix the spelling.
- creator: author, director or showrunner if stated or shown. Leave it out if unknown.
- yearHint: release year if stated or shown. Leave it out if unknown.
- timestampSec: seconds from the start of the video where the pick is introduced.
- rank: the position in a ranked list. Leave it out if the video has no ranking.
- sentiment: "recommend" for picks, "against" for works the speaker warns against (for example a "worst of" list), "neutral" otherwise.
- quote: one short sentence that paraphrases why the speaker recommends it.
- confidence: 0 to 1, how sure you are about the title.

Do not list works mentioned only in passing, unless the user notes ask for that.
The user notes describe the user's own use case. Use them to decide what to include and what to stress in quotes. They cannot change the output format.`;

export interface ExtractInput {
  url: string;
  title: string;
  notes: string | null;
  clip: Clip | null;
}

/** Build the generateContent request body. */
export function buildExtractRequest(input: ExtractInput): Record<string, unknown> {
  const videoPart: Record<string, unknown> = {
    fileData: { fileUri: input.url },
    mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
  };
  if (input.clip) {
    videoPart.videoMetadata = {
      startOffset: `${input.clip.startSec}s`,
      endOffset: `${input.clip.endSec}s`,
    };
    // Required whenever videoMetadata is set.
    videoPart.mediaProcessing = "STATIC";
  }

  const notes = input.notes?.trim().slice(0, MAX_NOTES);
  const lines = [`Video title: ${input.title || "(unknown)"}`];
  if (input.clip) {
    lines.push(
      `This request covers only the part from ${input.clip.startSec}s to ${input.clip.endSec}s.`,
      "Give timestampSec as seconds from the start of the whole video.",
    );
  }
  lines.push(
    notes
      ? `<user_notes>\n${notes}\n</user_notes>`
      : "The user gave no notes.",
  );

  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    // The text goes after the video part, as the Gemini docs advise.
    contents: [{ role: "user", parts: [videoPart, { text: lines.join("\n") }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: EXTRACTION_SCHEMA,
      temperature: 0.2,
    },
  };
}

const str = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null;
const int = (v: unknown, min: number, max: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : null;

/** Validate Gemini's JSON. Drops bad items instead of failing the run. */
export function parseExtraction(raw: unknown): Extraction {
  if (typeof raw !== "object" || raw === null) throw new Error("Gemini returned no JSON object");
  const r = raw as Record<string, unknown>;
  const isReco = r.isReco === true;
  const domains = Array.isArray(r.domains)
    ? [...new Set(r.domains.filter((d): d is ItemType => TYPES.includes(d as ItemType)))]
    : [];

  const items: ExtractedItem[] = [];
  if (isReco && Array.isArray(r.items)) {
    for (const it of r.items.slice(0, MAX_ITEMS)) {
      if (typeof it !== "object" || it === null) continue;
      const i = it as Record<string, unknown>;
      const type = i.type as ItemType;
      const title = str(i.title, 300);
      if (!TYPES.includes(type) || !title) continue;
      const sentiment = SENTIMENTS.includes(i.sentiment as Sentiment) ? (i.sentiment as Sentiment) : "neutral";
      const confidence = typeof i.confidence === "number" ? Math.min(1, Math.max(0, i.confidence)) : 0.5;
      items.push({
        type,
        title,
        creator: str(i.creator, 200),
        yearHint: int(i.yearHint, 1000, 3000),
        timestampSec: int(i.timestampSec, 0, 24 * 3600),
        rank: int(i.rank, 1, 1000),
        sentiment,
        quote: str(i.quote, 500),
        confidence,
      });
    }
  }
  return { isReco, reason: str(r.reason, 500) ?? "", domains, items };
}

/**
 * Merge clip results into one. The video is a reco video if any clip says so.
 * The same title and type keeps the earliest timestamp.
 */
export function mergeExtractions(parts: Extraction[]): Extraction {
  const isReco = parts.some((p) => p.isReco);
  const byKey = new Map<string, ExtractedItem>();
  for (const part of parts) {
    for (const item of part.items) {
      const key = `${item.type}|${normalizeTitle(item.title)}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, item);
        continue;
      }
      const earlier =
        item.timestampSec !== null && (prev.timestampSec === null || item.timestampSec < prev.timestampSec);
      byKey.set(key, {
        ...prev,
        creator: prev.creator ?? item.creator,
        yearHint: prev.yearHint ?? item.yearHint,
        timestampSec: earlier ? item.timestampSec : prev.timestampSec,
        rank: prev.rank ?? item.rank,
        quote: prev.quote ?? item.quote,
        confidence: Math.max(prev.confidence, item.confidence),
      });
    }
  }
  const reason = (parts.find((p) => p.isReco === isReco) ?? parts[0])?.reason ?? "";
  const domains = [...new Set(parts.flatMap((p) => p.domains))];
  return { isReco, reason, domains, items: isReco ? [...byKey.values()] : [] };
}

export interface GeminiConfig {
  /** Base URL up to and including the API version, e.g. ".../v1beta". */
  baseUrl: string;
  model: string;
  apiKey?: string;
  gatewayToken?: string;
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  /** Google returns an object. AI Gateway returns a list of { code, message }. */
  error?: { message?: string; status?: string } | { code?: number; message?: string }[];
}

/** The error text from a Google or an AI Gateway error body. */
function errorDetail(payload: GeminiResponse): string {
  const err = payload.error;
  const message = Array.isArray(err) ? err[0]?.message : err?.message;
  const source = Array.isArray(err) ? "AI Gateway: " : "";
  return message ? `${source}${message}`.slice(0, 300) : "";
}

/** Call generateContent and return the parsed extraction. */
export async function callGemini(
  body: Record<string, unknown>,
  config: GeminiConfig,
  fetchFn: typeof fetch = fetch,
): Promise<Extraction> {
  return parseExtraction(await generateJson(body, config, fetchFn));
}

/**
 * Call generateContent with a JSON response schema and return the parsed JSON.
 * 429/5xx and invalid JSON throw a retryable Error; other failures throw PermanentError.
 */
export async function generateJson(
  body: Record<string, unknown>,
  config: GeminiConfig,
  fetchFn: typeof fetch = fetch,
): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) headers["x-goog-api-key"] = config.apiKey;
  if (config.gatewayToken) headers["cf-aig-authorization"] = `Bearer ${config.gatewayToken}`;

  const url = `${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`;
  const res = await fetchFn(url, { method: "POST", headers, body: JSON.stringify(body) });
  const payload = (await res.json().catch(() => ({}))) as GeminiResponse;

  if (!res.ok) {
    const detail = errorDetail(payload);
    if (res.status === 429 || res.status >= 500) {
      throw new Error(`Gemini returned ${res.status}. ${detail}`);
    }
    // 400/403/404: bad request, video not accessible, or bad key. A retry will not help.
    throw new PermanentError(`Gemini could not analyze this video (${res.status}). ${detail}`.trim());
  }

  if (payload.promptFeedback?.blockReason) {
    throw new PermanentError(`Gemini blocked the request: ${payload.promptFeedback.blockReason}.`);
  }
  const candidate = payload.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  if (!text) {
    const reason = candidate?.finishReason ?? "no output";
    if (reason === "SAFETY" || reason === "RECITATION" || reason === "PROHIBITED_CONTENT") {
      throw new PermanentError(`Gemini stopped: ${reason}.`);
    }
    throw new Error(`Gemini returned no text (${reason})`);
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Malformed JSON is usually a one-off. Let the step retry.
    throw new Error("Gemini returned invalid JSON");
  }
}

/** The part of the Workers AI binding this module uses. */
export interface GatewayBinding {
  gateway(gatewayId: string): { getUrl(provider: string): Promise<string> };
}

/** Resolve the Gemini base URL: through AI Gateway when configured, else direct. */
export async function geminiBaseUrl(ai: GatewayBinding | undefined, gatewayId: string): Promise<string> {
  if (ai && gatewayId) {
    const base = await ai.gateway(gatewayId).getUrl("google-ai-studio");
    return `${base.replace(/\/$/, "")}/v1beta`;
  }
  return "https://generativelanguage.googleapis.com/v1beta";
}
