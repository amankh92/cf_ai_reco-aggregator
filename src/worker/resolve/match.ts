import { baseTitle, normalizeTitle } from "../pipeline/normalize";
import type { Candidate } from "./types";

/** Jaro-Winkler similarity, 0 to 1. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatch = new Array<boolean>(a.length).fill(false);
  const bMatch = new Array<boolean>(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bMatch[j] || a[i] !== b[j]) continue;
      aMatch[i] = bMatch[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;
  let k = 0;
  let transpositions = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatch[i]) continue;
    while (!bMatch[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }
  const m = matches;
  const jaro = (m / a.length + m / b.length + (m - transpositions / 2) / m) / 3;
  let prefix = 0;
  while (prefix < 4 && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/**
 * Title similarity. Full titles are compared first. When only one side has a
 * subtitle ("Dune" vs "Dune: Part Two"), equal base titles score 0.9, so the
 * year can still decide.
 */
export function titleScore(extracted: string, candidate: string): number {
  const a = uninvert(extracted);
  const b = uninvert(candidate);
  const full = jaroWinkler(normalizeTitle(a), normalizeTitle(b));
  const base = baseTitle(a) === baseTitle(b) ? 0.9 : 0;
  return Math.max(full, base);
}

/** Library catalogs invert articles: "Year of Magical Thinking, The" → "The Year of Magical Thinking". */
export function uninvert(title: string): string {
  const m = /^(.*?),\s*(the|a|an)\s*$/i.exec(title.trim());
  return m ? `${m[2]} ${m[1]}` : title;
}

const lastName = (name: string) => normalizeTitle(name).split(" ").filter(Boolean).at(-1) ?? "";

/** 1 when any last name matches, else 0. Null when either side has no creator. */
export function creatorScore(extracted: string | null, candidate: string[]): number | null {
  if (!extracted || candidate.length === 0) return null;
  const wanted = extracted.split(/,|&| and /).map(lastName).filter(Boolean);
  const have = new Set(candidate.map(lastName));
  return wanted.some((n) => have.has(n)) ? 1 : 0;
}

/** 1 for the same year, less for nearby years. Null when either side has no year. */
export function yearScore(extracted: number | null, candidate: number | null): number | null {
  if (extracted === null || candidate === null) return null;
  const diff = Math.abs(extracted - candidate);
  return diff === 0 ? 1 : diff === 1 ? 0.8 : diff === 2 ? 0.5 : 0;
}

export interface ExtractedRef {
  title: string;
  creator: string | null;
  yearHint: number | null;
}

/**
 * Weighted score: 0.6 title, 0.25 creator, 0.15 year. A signal that is
 * unknown on either side is left out, and the weights of the rest scale up.
 */
export function scoreCandidate(ref: ExtractedRef, c: Candidate): number {
  const parts: [number, number | null][] = [
    [0.6, titleScore(ref.title, c.title)],
    [0.25, creatorScore(ref.creator, c.creators)],
    [0.15, yearScore(ref.yearHint, c.year)],
  ];
  let total = 0;
  let weight = 0;
  for (const [w, s] of parts) {
    if (s === null) continue;
    total += w * s;
    weight += w;
  }
  return weight === 0 ? 0 : total / weight;
}

export const ACCEPT = 0.85;
export const REVIEW = 0.6;

export interface Ranked {
  candidate: Candidate;
  score: number;
}

/**
 * The title to show. Catalog titles can be lowercase or inverted. When the
 * video's title is the same title, keep the video's spelling (it often comes
 * from the cover); otherwise show the catalog title with its article in front.
 */
export function displayTitle(catalogTitle: string, extractedTitle?: string): string {
  const clean = uninvert(catalogTitle).trim();
  if (extractedTitle && normalizeTitle(extractedTitle) === normalizeTitle(clean)) return extractedTitle.trim();
  return clean;
}

/** Scores closer than this count as a tie. */
const TIE = 0.02;

/**
 * Score and sort, best first. Near-equal scores go to the more popular entry
 * (more editions), then to the source's own order. This prefers a main work
 * over a one-edition duplicate.
 */
export function rank(ref: ExtractedRef, candidates: Candidate[]): Ranked[] {
  return candidates
    .map((candidate, i) => ({ candidate, score: scoreCandidate(ref, candidate), i }))
    .sort((a, b) => {
      if (Math.abs(a.score - b.score) >= TIE) return b.score - a.score;
      const pop = (b.candidate.popularity ?? 0) - (a.candidate.popularity ?? 0);
      return pop || a.i - b.i;
    })
    .map(({ candidate, score }) => ({ candidate, score }));
}
