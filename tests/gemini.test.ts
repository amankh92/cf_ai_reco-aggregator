import { describe, expect, it } from "vitest";
import { PermanentError } from "../src/worker/pipeline/errors";
import {
  buildExtractRequest,
  callGemini,
  geminiBaseUrl,
  mergeExtractions,
  parseExtraction,
  planClips,
  type Extraction,
} from "../src/worker/pipeline/gemini";

describe("planClips", () => {
  it("returns no clips when the video fits", () => {
    expect(planClips(2700, 2700)).toEqual([]);
  });
  it("splits a long video", () => {
    expect(planClips(6000, 2700)).toEqual([
      { startSec: 0, endSec: 2700 },
      { startSec: 2700, endSec: 5400 },
      { startSec: 5400, endSec: 6000 },
    ]);
  });
});

describe("buildExtractRequest", () => {
  it("puts the video first, then the text with notes", () => {
    const body = buildExtractRequest({ url: "https://www.youtube.com/watch?v=x", title: "Top books", notes: "only kids books", clip: null }) as any;
    const [video, text] = body.contents[0].parts;
    expect(video.fileData.fileUri).toBe("https://www.youtube.com/watch?v=x");
    expect(video.mediaResolution).toEqual({ level: "MEDIA_RESOLUTION_LOW" });
    expect(video.videoMetadata).toBeUndefined();
    expect(text.text).toContain("<user_notes>\nonly kids books\n</user_notes>");
    expect(body.generationConfig.responseMimeType).toBe("application/json");
  });
  it("adds clip offsets with STATIC processing", () => {
    const body = buildExtractRequest({ url: "u", title: "", notes: null, clip: { startSec: 2700, endSec: 5400 } }) as any;
    const video = body.contents[0].parts[0];
    expect(video.videoMetadata).toEqual({ startOffset: "2700s", endOffset: "5400s" });
    expect(video.mediaProcessing).toBe("STATIC");
    expect(body.contents[0].parts[1].text).toContain("The user gave no notes.");
  });
});

describe("parseExtraction", () => {
  it("keeps valid items and drops bad ones", () => {
    const out = parseExtraction({
      isReco: true,
      reason: "A top-5 list",
      domains: ["book", "podcast"],
      items: [
        { type: "book", title: " Dune ", sentiment: "recommend", confidence: 2, timestampSec: 30, quote: "Epic" },
        { type: "podcast", title: "X", sentiment: "recommend", confidence: 1 },
        { type: "movie", title: "", sentiment: "recommend", confidence: 1 },
        { type: "tv", title: "Severance", sentiment: "weird", confidence: 0.4, rank: -1 },
        "garbage",
      ],
    });
    expect(out.domains).toEqual(["book"]);
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({ title: "Dune", confidence: 1, timestampSec: 30 });
    expect(out.items[1]).toMatchObject({ title: "Severance", sentiment: "neutral", rank: null });
  });
  it("returns no items when isReco is false", () => {
    const out = parseExtraction({ isReco: false, reason: "A vlog", domains: [], items: [{ type: "book", title: "X", sentiment: "recommend", confidence: 1 }] });
    expect(out).toEqual({ isReco: false, reason: "A vlog", domains: [], items: [] });
  });
  it("throws on a non-object", () => {
    expect(() => parseExtraction(null)).toThrow();
  });
});

const item = (title: string, ts: number | null, extra = {}) => ({
  type: "book" as const, title, creator: null, yearHint: null, timestampSec: ts, rank: null,
  sentiment: "recommend" as const, quote: null, confidence: 0.5, ...extra,
});

describe("mergeExtractions", () => {
  it("is a reco video if any clip says so, and dedupes by title", () => {
    const a: Extraction = { isReco: false, reason: "intro", domains: [], items: [] };
    const b: Extraction = { isReco: true, reason: "list", domains: ["book"], items: [item("The Hobbit", 3000, { quote: "q1" }), item("Dune", 3100)] };
    const c: Extraction = { isReco: true, reason: "list 2", domains: ["book"], items: [item("the hobbit", 2900, { creator: "Tolkien", confidence: 0.9 })] };
    const out = mergeExtractions([a, b, c]);
    expect(out.isReco).toBe(true);
    expect(out.reason).toBe("list");
    expect(out.items).toHaveLength(2);
    const hobbit = out.items.find((i) => i.title === "The Hobbit")!;
    expect(hobbit).toMatchObject({ timestampSec: 2900, creator: "Tolkien", quote: "q1", confidence: 0.9 });
  });
});

const response = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const config = { baseUrl: "https://g/v1beta", model: "gemini-helium", apiKey: "k" };

describe("callGemini", () => {
  it("parses JSON text from the first candidate", async () => {
    const text = JSON.stringify({ isReco: true, reason: "r", domains: ["tv"], items: [{ type: "tv", title: "Severance", sentiment: "recommend", confidence: 0.9 }] });
    const out = await callGemini({}, config, response(200, { candidates: [{ content: { parts: [{ text }] } }] }));
    expect(out.items[0]?.title).toBe("Severance");
  });

  it("sends the key and gateway token headers to the model URL", async () => {
    let seen: { url: string; headers: Headers } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, headers: new Headers(init.headers) };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"isReco":false,"reason":"","domains":[],"items":[]}' }] } }] }));
    }) as unknown as typeof fetch;
    await callGemini({}, { ...config, gatewayToken: "t" }, fetchFn);
    expect(seen?.url).toBe("https://g/v1beta/models/gemini-helium:generateContent");
    expect(seen?.headers.get("x-goog-api-key")).toBe("k");
    expect(seen?.headers.get("cf-aig-authorization")).toBe("Bearer t");
  });

  it("treats 400 as permanent and 429/5xx as retryable", async () => {
    await expect(callGemini({}, config, response(400, { error: { message: "cannot fetch video" } }))).rejects.toBeInstanceOf(PermanentError);
    for (const status of [429, 500, 503]) {
      const err = await callGemini({}, config, response(status, {})).catch((e) => e);
      expect(err).not.toBeInstanceOf(PermanentError);
    }
  });

  it("shows the AI Gateway error message", async () => {
    const body = { success: false, error: [{ code: 2009, message: "Unauthorized" }] };
    const err = await callGemini({}, config, response(401, body)).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.message).toBe("Gemini could not analyze this video (401). AI Gateway: Unauthorized");
  });

  it("treats a blocked prompt as permanent", async () => {
    await expect(callGemini({}, config, response(200, { promptFeedback: { blockReason: "SAFETY" } }))).rejects.toBeInstanceOf(PermanentError);
  });

  it("retries on invalid JSON", async () => {
    const err = await callGemini({}, config, response(200, { candidates: [{ content: { parts: [{ text: "not json" }] } }] })).catch((e) => e);
    expect(err.message).toMatch(/invalid JSON/);
    expect(err).not.toBeInstanceOf(PermanentError);
  });
});

describe("geminiBaseUrl", () => {
  it("uses the direct API without a gateway", async () => {
    await expect(geminiBaseUrl(undefined, "")).resolves.toBe("https://generativelanguage.googleapis.com/v1beta");
  });
  it("uses the AI Gateway URL when configured", async () => {
    const ai = { gateway: (id: string) => ({ getUrl: async (p: string) => `https://gateway.ai.cloudflare.com/v1/acct/${id}/${p}` }) };
    await expect(geminiBaseUrl(ai, "reco")).resolves.toBe("https://gateway.ai.cloudflare.com/v1/acct/reco/google-ai-studio/v1beta");
  });
});
