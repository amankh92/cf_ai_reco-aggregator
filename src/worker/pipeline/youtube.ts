import { PermanentError } from "./errors";

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

/** Return the 11-character video id, or null if the input is not a YouTube video URL. */
export function parseYouTubeId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!HOSTS.has(url.hostname.toLowerCase())) return null;

  let candidate: string | null | undefined;
  if (url.hostname.toLowerCase().endsWith("youtu.be")) {
    candidate = url.pathname.split("/")[1];
  } else if (url.pathname === "/watch") {
    candidate = url.searchParams.get("v");
  } else {
    const [, kind, id] = url.pathname.split("/");
    if (kind === "shorts" || kind === "live" || kind === "embed" || kind === "v") candidate = id;
  }
  return candidate && ID.test(candidate) ? candidate : null;
}

/** Canonical watch URL. Gemini receives this form. */
export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** Parse an ISO 8601 duration such as "PT1H2M3S" into seconds. */
export function parseIsoDuration(value: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!m || value === "P" || value === "PT") return null;
  const [, d, h, min, s] = m.map((x) => (x ? Number(x) : 0));
  return d! * 86400 + h! * 3600 + min! * 60 + s!;
}

export interface VideoMetadata {
  id: string;
  title: string;
  channel: string;
  description: string;
  durationSec: number;
  privacy: string;
  live: string;
}

interface YouTubeVideosResponse {
  items?: {
    snippet?: { title?: string; channelTitle?: string; description?: string; liveBroadcastContent?: string };
    contentDetails?: { duration?: string };
    status?: { privacyStatus?: string };
  }[];
}

/** Fetch metadata from the YouTube Data API v3. */
export async function fetchVideoMetadata(
  videoId: string,
  apiKey: string | undefined,
  fetchFn: typeof fetch = fetch,
): Promise<VideoMetadata> {
  if (!apiKey) throw new PermanentError("The server has no YouTube API key.");
  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.searchParams.set("part", "snippet,contentDetails,status");
  url.searchParams.set("id", videoId);
  url.searchParams.set("key", apiKey);

  const res = await fetchFn(url);
  if (res.status === 400 || res.status === 403) {
    // Bad key or quota. A retry later may work for quota, so keep it retryable.
    throw new Error(`YouTube API returned ${res.status}`);
  }
  if (!res.ok) throw new Error(`YouTube API returned ${res.status}`);

  const body = (await res.json()) as YouTubeVideosResponse;
  const item = body.items?.[0];
  if (!item) throw new PermanentError("The video does not exist, or it is private.");

  const durationSec = parseIsoDuration(item.contentDetails?.duration ?? "") ?? 0;
  return {
    id: videoId,
    title: item.snippet?.title ?? "",
    channel: item.snippet?.channelTitle ?? "",
    description: item.snippet?.description ?? "",
    durationSec,
    privacy: item.status?.privacyStatus ?? "unknown",
    live: item.snippet?.liveBroadcastContent ?? "none",
  };
}

/** Return a reason the video cannot be analyzed, or null if it can. */
export function rejectionReason(meta: VideoMetadata, maxSeconds: number): string | null {
  if (meta.privacy !== "public") return "Only public videos can be analyzed. This video is not public.";
  if (meta.live === "live" || meta.live === "upcoming") return "Live and upcoming streams cannot be analyzed.";
  if (meta.durationSec <= 0) return "The video length is unknown.";
  if (meta.durationSec > maxSeconds) {
    return `The video is longer than ${Math.round(maxSeconds / 3600)} hours.`;
  }
  return null;
}
