#!/usr/bin/env node
// Write PROMPTS.md: the user's prompts from Claude Code session transcripts, in time order.
//
// Usage: node scripts/export-prompts.mjs <transcript folder> > PROMPTS.md
// The folder is Claude Code's project folder, for example ~/.claude/projects/<project>.
//
// It keeps what the user typed, answers to the assistant's multiple-choice questions,
// interruptions, pasted text and image markers. It drops tool results, system
// reminders and conversation summaries. It refuses to write text that looks like a
// secret (API keys, tokens, JWTs) or contains an email address.
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("Usage: node scripts/export-prompts.mjs <transcript folder> > PROMPTS.md");
  process.exit(2);
}

const SECRET = [
  /AIza[0-9A-Za-z_-]{30,}/, // Google API key
  /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}/, // JWT
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub token
  /\bsk-[A-Za-z0-9_-]{20,}/, // generic secret key
  /BEGIN [A-Z ]*PRIVATE KEY/,
];
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

const sessions = new Map();
for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
  const asks = new Set();
  const seen = new Set();
  const entries = [];
  const parents = new Set(); // every parentUuid in the file: an entry listed here got a reply
  for (const line of fs.readFileSync(path.join(dir, name), "utf8").split("\n")) {
    if (!line) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.parentUuid) parents.add(j.parentUuid);
    const content = j.message?.content;
    if (Array.isArray(content)) {
      for (const p of content) {
        if (p.type === "tool_use" && p.name === "AskUserQuestion") asks.add(p.id);
        if (p.type === "tool_result" && asks.has(p.tool_use_id) && j.timestamp && !seen.has(p.tool_use_id)) {
          seen.add(p.tool_use_id);
          const raw = typeof p.content === "string" ? p.content : textOf(p.content);
          const pairs = [...raw.matchAll(/"([^"]+)"="([^"]*)"/g)].map((m) => ({ q: m[1], a: m[2].trim() }));
          if (pairs.length) entries.push({ ts: j.timestamp, kind: "answer", pairs });
        }
      }
    }
    if (j.type !== "user" || j.isMeta || j.isCompactSummary || !j.timestamp) continue;
    if (Array.isArray(content) && content.some((p) => p.type === "tool_result")) continue;
    const text = textOf(content).trim();
    const images = Array.isArray(content) ? content.filter((p) => p.type === "image").length : 0;
    if (!text && !images) continue;
    if (/^<(command-|local-command|system-reminder|task-notification)/.test(text)) continue;
    entries.push({ ts: j.timestamp, kind: "prompt", text, images, uuid: j.uuid, parent: j.parentUuid });
  }
  // An edited or rewound prompt stays in the transcript as a branch with no reply,
  // next to the later prompt that replaced it (same parent). Leave the replaced one out.
  const replaced = (e) =>
    e.kind === "prompt" &&
    e.parent &&
    !parents.has(e.uuid) &&
    entries.some((o) => o !== e && o.kind === "prompt" && o.parent === e.parent && o.ts > e.ts);
  const kept = entries.filter((e) => !replaced(e));
  entries.length = 0;
  entries.push(...kept);
  if (entries.some((e) => e.kind === "prompt")) sessions.set(name, entries.sort((a, b) => a.ts.localeCompare(b.ts)));
}

const ordered = [...sessions.values()].sort((a, b) => a[0].ts.localeCompare(b[0].ts));
const utc = (ts) => `${ts.slice(0, 10)} ${ts.slice(11, 16)} UTC`;
const quote = (s) =>
  s
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");

function render(text) {
  if (/^\[Request interrupted by user/.test(text)) return "*(Interrupted the assistant.)*";
  // Pasted text: show it as a quote of its own, marked as pasted.
  const parts = [];
  let rest = text;
  const re = /<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content id="[^"]*">/;
  let m;
  while ((m = re.exec(rest))) {
    const before = rest.slice(0, m.index).trim();
    if (before) parts.push(quote(before));
    parts.push(`*Pasted from the assistant's earlier answer:*\n\n${quote(m[1].trim())}`);
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest.trim()) parts.push(quote(rest.trim().replace(/\[Image #\d+\]\s*/g, "")));
  return parts.join("\n\n");
}

const out = [];
let count = 0;
const all = ordered.flat();
out.push("# Prompt history");
out.push("");
out.push(
  "This project was built with **Claude Code** (Anthropic's coding agent in the terminal), running **Claude Opus 5.5**. " +
    "These are my prompts, word for word and in time order, typos included. Tool output, system messages and the assistant's answers are not included.",
);
out.push("");
out.push(
  `- Sessions: ${ordered.length}, from ${utc(all.map((e) => e.ts).sort()[0])} to ${utc(all.map((e) => e.ts).sort().at(-1))}.`,
  "- *Answer* entries are my choices in the assistant's multiple-choice questions.",
  "- API keys were never typed into the chat. I put them in the git-ignored `.dev.vars` and in Wrangler secrets myself.",
  "- Generated with `node scripts/export-prompts.mjs <Claude Code transcript folder>`.",
);
ordered.forEach((entries, s) => {
  const first = entries[0].ts;
  out.push("");
  out.push(
    s === 0
      ? `## Session ${s + 1}: design and build (${utc(first).slice(0, 10)} onward)`
      : `## Session ${s + 1}: side questions (${utc(first).slice(0, 10)} onward)`,
  );
  for (const e of entries) {
    out.push("");
    if (e.kind === "answer") {
      out.push(`**Answer** · ${utc(e.ts)}`);
      out.push("");
      for (const { q, a } of e.pairs) out.push(`> Question: ${q}\n>\n> **My answer:** ${a}`);
      continue;
    }
    count++;
    out.push(`**${count}** · ${utc(e.ts)}${e.images ? ` · ${e.images} screenshot${e.images > 1 ? "s" : ""} attached` : ""}`);
    out.push("");
    out.push(render(e.text) || "*(Screenshot only.)*");
  }
});
const doc = out.join("\n") + "\n";

for (const re of SECRET) {
  if (re.test(doc)) {
    console.error(`Refusing to write: the text matches a secret pattern (${re}). Check the transcripts.`);
    process.exit(1);
  }
}
if (EMAIL.test(doc)) {
  console.error(`Refusing to write: the text contains an email address (${doc.match(EMAIL)[0].replace(/^.*@/, "…@")}).`);
  process.exit(1);
}
process.stdout.write(doc);
