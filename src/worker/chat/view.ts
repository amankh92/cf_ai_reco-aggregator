import type { ChatMessage, ChatToolCall, ChatView } from "../../shared/types";

/** The parts of pi's records this projection reads. Kept loose: they are JSON. */
interface Part {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}
interface ModelMessage {
  role?: string;
  content?: string | Part[];
  toolCallId?: string;
  isError?: boolean;
}
export interface EntryLike {
  /** Pi's entry ids are increasing numbers. */
  id: string | number;
  kind: string;
  model?: readonly unknown[];
}
interface LiveLike {
  run?: unknown;
  generation?: { message?: { content?: Part[] }; retry?: unknown };
  tools?: { callId: string; name: string; status: string }[];
  runFailure?: { reason: string; detail?: string; first?: string | number };
}
export interface ViewLike {
  entries: readonly EntryLike[];
  docs: Readonly<Record<string, unknown>>;
}

const FAILURE_TEXT: Record<string, string> = {
  model_error: "The model request failed.",
  no_model: "No chat model is configured.",
  aborted: "Stopped.",
  interrupted: "The answer was interrupted.",
  turn_limit: "The assistant stopped after too many tool steps.",
  restart_limit: "The assistant kept failing and stopped.",
  faulted: "The assistant hit an internal error.",
  orphaned: "The answer was lost.",
};

/** One short line for a tool call, from its most telling argument. */
export function toolSummary(name: string, args: Record<string, unknown> | undefined): string {
  if (!args) return name;
  for (const key of ["query", "id", "ids", "group_by", "url", "video_id", "genre", "creator", "type"]) {
    const v = args[key];
    if (v === undefined || v === null || v === "") continue;
    const s = Array.isArray(v) ? v.join(", ") : String(v);
    return `${name}: ${s.length > 60 ? `${s.slice(0, 57)}…` : s}`;
  }
  return name;
}

const userText = (m: ModelMessage | undefined): string =>
  typeof m?.content === "string"
    ? m.content
    : (m?.content ?? []).filter((p) => p.type === "text").map((p) => p.text ?? "").join("");

/**
 * Fold pi's transcript window and live document into chat messages. One
 * assistant message holds every model step between two user messages: its
 * tool calls and its text.
 */
export function projectChat(view: ViewLike): ChatView {
  const messages: ChatMessage[] = [];
  const toolIndex = new Map<string, ChatToolCall>();
  let lastUserEntry: number | undefined;
  let resetAt: number | undefined;

  const assistant = (id: string | number): ChatMessage => {
    const last = messages.at(-1);
    if (last?.role === "assistant") return last;
    const msg: ChatMessage = { id: String(id), role: "assistant", text: "", tools: [] };
    messages.push(msg);
    return msg;
  };
  const addParts = (msg: ChatMessage, parts: Part[], running: boolean) => {
    for (const part of parts) {
      if (part.type === "text" && part.text) {
        msg.text += (msg.text && !msg.text.endsWith("\n") ? "\n\n" : "") + part.text;
      } else if (part.type === "toolCall" && part.id && part.name && !toolIndex.has(part.id)) {
        const call: ChatToolCall = {
          id: part.id,
          name: part.name,
          summary: toolSummary(part.name, part.arguments),
          status: running ? "running" : "done",
        };
        toolIndex.set(part.id, call);
        msg.tools.push(call);
      }
    }
  };

  for (const entry of view.entries) {
    const first = entry.model?.[0] as ModelMessage | undefined;
    if (entry.kind === "pi.user" || (first?.role === "user" && !entry.kind.startsWith("pi."))) {
      messages.push({ id: String(entry.id), role: "user", text: userText(first), tools: [] });
      lastUserEntry = Number(entry.id);
    } else if (entry.kind === "pi.assistant" && first?.role === "assistant" && Array.isArray(first.content)) {
      addParts(assistant(entry.id), first.content, false);
    } else if (entry.kind === "pi.tool-result") {
      for (const m of (entry.model ?? []) as ModelMessage[]) {
        const call = m.toolCallId ? toolIndex.get(m.toolCallId) : undefined;
        if (call && m.isError) call.status = "error";
      }
    } else if (entry.kind === "pi.reset") {
      messages.length = 0;
      toolIndex.clear();
      lastUserEntry = undefined;
      resetAt = Number(entry.id);
    }
  }

  const live = (view.docs["pi.live"] ?? {}) as LiveLike;
  // Pi keeps the last run's failure until the next run starts. A user message
  // after the failed run's first entry is waiting for its own run: show it as
  // pending, not with the old error.
  const failureFirst = live.runFailure?.first;
  const pendingAfterFailure =
    live.run === undefined &&
    failureFirst !== undefined &&
    lastUserEntry !== undefined &&
    lastUserEntry > Number(failureFirst);
  const busy = live.run !== undefined || pendingAfterFailure;
  // Calls the model made in this run whose results are not stored yet.
  for (const slot of live.tools ?? []) {
    const call = toolIndex.get(slot.callId);
    if (call && slot.status !== "done") call.status = "running";
  }
  const partial = live.generation?.message?.content;
  if (busy) {
    const msg = assistant("live");
    if (partial?.length) addParts(msg, partial, true);
    msg.streaming = true;
  }

  // A failure from before a reset (the user cleared the chat) belongs to the old conversation.
  const firstVisible = view.entries.length ? Math.min(...view.entries.map((e) => Number(e.id))) : undefined;
  const staleFailure = (f: NonNullable<LiveLike["runFailure"]>): boolean =>
    messages.length === 0 ||
    (resetAt !== undefined && (f.first === undefined || Number(f.first) < resetAt)) ||
    (f.first !== undefined && firstVisible !== undefined && Number(f.first) < firstVisible);
  const failure = !busy && live.runFailure && !staleFailure(live.runFailure) ? live.runFailure : undefined;
  let error: string | null = null;
  if (failure && failure.reason !== "nothing_to_answer" && failure.reason !== "reset") {
    error = FAILURE_TEXT[failure.reason] ?? `The answer failed (${failure.reason}).`;
    if (failure.detail && failure.reason === "model_error") error += ` ${failure.detail.slice(0, 200)}`;
  }
  return { messages, busy, error, retrying: busy && live.generation?.retry !== undefined };
}
