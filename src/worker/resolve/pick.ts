import type { GeminiConfig } from "../pipeline/gemini";
import { generateJson } from "../pipeline/gemini";
import type { ExtractedRef, Ranked } from "./match";

const PICK_SCHEMA = {
  type: "object",
  properties: {
    choice: { type: "integer" },
    reason: { type: "string" },
  },
  required: ["choice", "reason"],
} as const;

export function buildPickRequest(ref: ExtractedRef & { type: string }, options: Ranked[]): Record<string, unknown> {
  const lines = options.map(({ candidate: c }, i) => {
    const parts = [`${i + 1}. ${c.title}`];
    if (c.year) parts.push(`(${c.year})`);
    if (c.creators.length) parts.push(`by ${c.creators.slice(0, 3).join(", ")}`);
    parts.push(`[${c.type}]`);
    if (c.hint) parts.push(`: ${c.hint}`);
    return parts.join(" ");
  });
  const wanted = [`Title: ${ref.title}`, `Type: ${ref.type}`];
  if (ref.creator) wanted.push(`Creator: ${ref.creator}`);
  if (ref.yearHint) wanted.push(`Year: ${ref.yearHint}`);
  return {
    systemInstruction: {
      parts: [
        {
          text:
            "You match a title from a YouTube recommendation video to a catalog entry. " +
            "Pick the catalog entry that is the same work. Answer choice = its number, or 0 if none of them is the same work. " +
            "Prefer the original work over study guides, summaries, box sets or later editions.",
        },
      ],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: `From the video:\n${wanted.join("\n")}\n\nCatalog entries:\n${lines.join("\n")}` }],
      },
    ],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: PICK_SCHEMA, temperature: 0 },
  };
}

/** Index into `options`, or null for "none of these". */
export function parsePick(raw: unknown, count: number): number | null {
  const choice = (raw as { choice?: unknown } | null)?.choice;
  if (typeof choice !== "number" || !Number.isInteger(choice)) return null;
  return choice >= 1 && choice <= count ? choice - 1 : null;
}

export type Picker = (ref: ExtractedRef & { type: string }, options: Ranked[]) => Promise<number | null>;

export function geminiPicker(config: () => Promise<GeminiConfig>, fetchFn: typeof fetch = fetch): Picker {
  return async (ref, options) => {
    const raw = await generateJson(buildPickRequest(ref, options), await config(), fetchFn);
    return parsePick(raw, options.length);
  };
}
