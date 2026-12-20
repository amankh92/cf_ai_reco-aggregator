import type { ItemType } from "../../shared/types";
import { normalizeTitle } from "../pipeline/normalize";

/** Last word of the first creator, normalized: "Donna Tartt, X" → "tartt". */
function creatorKey(creator: string | null): string {
  const first = (creator ?? "").split(/,|&| and /)[0] ?? "";
  return normalizeTitle(first).split(" ").filter(Boolean).at(-1) ?? "";
}

/**
 * Lookup cache key: type, normalized title, year hint and the creator's last
 * name. The same inputs always give the same catalog search.
 */
export function lookupKey(item: { type: ItemType; title: string; yearHint: number | null; creator: string | null }) {
  return `${item.type}:${normalizeTitle(item.title)}:${item.yearHint ?? ""}:${creatorKey(item.creator)}`;
}
