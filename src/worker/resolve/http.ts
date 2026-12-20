import { PermanentError } from "../pipeline/errors";

/** Sent to Open Library, as its usage policy asks. No personal data. */
export const USER_AGENT = "reco-aggregator/0.1 (personal demo; Cloudflare Worker)";

/** GET JSON. 429/5xx throw a retryable Error; other non-2xx throw PermanentError. */
export async function getJson<T>(
  url: string | URL,
  init: RequestInit = {},
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const res = await fetchFn(url, init);
  if (res.status === 429 || res.status >= 500) throw new Error(`${new URL(url).hostname} returned ${res.status}`);
  if (!res.ok) throw new PermanentError(`${new URL(url).hostname} returned ${res.status}`);
  return (await res.json()) as T;
}

export const yearOf = (date: string | undefined | null): number | null => {
  const y = Number((date ?? "").slice(0, 4));
  return Number.isInteger(y) && y > 1000 ? y : null;
};
