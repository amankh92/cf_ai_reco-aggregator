import type { ItemType } from "../../shared/types";

const LEADING_ARTICLE = /^(the|a|an)\s+/;

/**
 * Normalize a title for dedupe and ids: lowercase, drop accents, punctuation
 * and a leading article. Keeps the subtitle, so "Dune" and "Dune: Part Two"
 * stay different.
 */
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(LEADING_ARTICLE, "");
}

/** Title without the subtitle after ":". For catalog search (Phase 3). */
export function baseTitle(title: string): string {
  return normalizeTitle(title.split(":")[0] ?? title);
}

/** Stable id for an item that is not matched to a catalog yet. */
export async function rawItemId(type: ItemType, title: string): Promise<string> {
  const data = new TextEncoder().encode(`${type}|${normalizeTitle(title)}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  const hex = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  return `raw:${hex}`;
}
