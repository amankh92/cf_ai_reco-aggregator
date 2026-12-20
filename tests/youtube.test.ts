import { describe, expect, it } from "vitest";
import { PermanentError } from "../src/worker/pipeline/errors";
import {
  fetchVideoMetadata,
  parseIsoDuration,
  parseYouTubeId,
  rejectionReason,
  type VideoMetadata,
} from "../src/worker/pipeline/youtube";

describe("parseYouTubeId", () => {
  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?si=abc", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/live/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["  https://youtu.be/dQw4w9WgXcQ  ", "dQw4w9WgXcQ"],
  ])("parses %s", (input, id) => {
    expect(parseYouTubeId(input)).toBe(id);
  });

  it.each([
    "not a url",
    "https://example.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/channel/UC123",
    "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
    "javascript:alert(1)",
    "ftp://youtu.be/dQw4w9WgXcQ",
  ])("rejects %s", (input) => {
    expect(parseYouTubeId(input)).toBeNull();
  });
});

describe("parseIsoDuration", () => {
  it("parses common forms", () => {
    expect(parseIsoDuration("PT1H2M3S")).toBe(3723);
    expect(parseIsoDuration("PT15M")).toBe(900);
    expect(parseIsoDuration("PT45S")).toBe(45);
    expect(parseIsoDuration("P1DT1S")).toBe(86401);
  });
  it("rejects bad input", () => {
    expect(parseIsoDuration("")).toBeNull();
    expect(parseIsoDuration("PT")).toBeNull();
    expect(parseIsoDuration("1H")).toBeNull();
  });
});

const meta = (over: Partial<VideoMetadata> = {}): VideoMetadata => ({
  id: "dQw4w9WgXcQ",
  title: "Top 10 books",
  channel: "Reader",
  description: "",
  durationSec: 1200,
  privacy: "public",
  live: "none",
  ...over,
});

describe("rejectionReason", () => {
  it("accepts a public video under the cap", () => {
    expect(rejectionReason(meta(), 10800)).toBeNull();
  });
  it("rejects non-public, live and too-long videos", () => {
    expect(rejectionReason(meta({ privacy: "unlisted" }), 10800)).toMatch(/public/);
    expect(rejectionReason(meta({ live: "live" }), 10800)).toMatch(/Live/);
    expect(rejectionReason(meta({ durationSec: 20000 }), 10800)).toMatch(/longer than 3 hours/);
    expect(rejectionReason(meta({ durationSec: 0 }), 10800)).toMatch(/unknown/);
  });
});

describe("fetchVideoMetadata", () => {
  const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });

  it("maps the API response", async () => {
    const fetchFn = ok({
      items: [
        {
          snippet: { title: "T", channelTitle: "C", description: "D", liveBroadcastContent: "none" },
          contentDetails: { duration: "PT20M" },
          status: { privacyStatus: "public" },
        },
      ],
    }) as unknown as typeof fetch;
    await expect(fetchVideoMetadata("dQw4w9WgXcQ", "key", fetchFn)).resolves.toMatchObject({
      title: "T",
      channel: "C",
      durationSec: 1200,
      privacy: "public",
    });
  });

  it("throws a permanent error when the video is missing", async () => {
    const fetchFn = ok({ items: [] }) as unknown as typeof fetch;
    await expect(fetchVideoMetadata("dQw4w9WgXcQ", "key", fetchFn)).rejects.toBeInstanceOf(PermanentError);
  });

  it("throws a permanent error with no key", async () => {
    await expect(fetchVideoMetadata("dQw4w9WgXcQ", undefined)).rejects.toBeInstanceOf(PermanentError);
  });

  it("throws a retryable error on 5xx", async () => {
    const fetchFn = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const err = await fetchVideoMetadata("dQw4w9WgXcQ", "key", fetchFn).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentError);
  });
});
