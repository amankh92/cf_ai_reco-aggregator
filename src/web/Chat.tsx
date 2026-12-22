import { useEffect, useRef, useState } from "react";
import type { ChatClientFrame, ChatView } from "../shared/types";
import { Markdown } from "./markdown";

interface Props {
  chat: ChatView | null;
  connected: boolean;
  send: (frame: ChatClientFrame) => void;
  /** A message for this tab only, such as the daily limit. */
  notice: string | null;
}

const EXAMPLES = [
  "Which books in my library are about grief?",
  "What genres do I collect most?",
  "Suggest shows similar to something I saved.",
];

export function Chat({ chat, connected, send, notice }: Props) {
  const [draft, setDraft] = useState("");
  const logRef = useRef<HTMLDivElement>(null);
  // Follow new text only while the reader is at the bottom of the log.
  const stick = useRef(true);
  const busy = chat?.busy ?? false;
  const hasMessages = (chat?.messages.length ?? 0) > 0 || Boolean(chat?.error);

  useEffect(() => {
    const log = logRef.current;
    // Scroll the log itself: scrollIntoView would also scroll the page.
    if (log && stick.current) log.scrollTop = log.scrollHeight;
  }, [chat, notice]);

  const clear = () => {
    if (window.confirm("Start a new chat? The current conversation will be cleared. Your library stays.")) {
      stick.current = true;
      send({ type: "chat_clear" });
    }
  };

  const submit = (text: string) => {
    const t = text.trim();
    if (!t || !connected) return;
    send({ type: "chat_send", id: crypto.randomUUID(), text: t });
    setDraft("");
  };

  return (
    <section className="chat" aria-label="Chat with your library">
      <div className="chat-head">
        <h2>Ask your library</h2>
        <button type="button" className="small-btn" onClick={clear} disabled={!connected || !hasMessages}>
          New chat
        </button>
      </div>
      <div
        className="chat-log"
        aria-live="polite"
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!chat && <p className="hint">Connecting…</p>}
        {chat && chat.messages.length === 0 && (
          <div className="chat-empty">
            <p className="hint">Ask about the books, movies and shows from your videos. Try:</p>
            <div className="row">
              {EXAMPLES.map((e) => (
                <button key={e} type="button" onClick={() => submit(e)} disabled={!connected}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        )}
        {chat?.messages.map((m) => (
          <div key={m.id} className={`msg msg-${m.role}`}>
            {m.tools.length > 0 && (
              <ul className="tools" aria-label="Steps">
                {m.tools.map((t) => (
                  <li key={t.id} className={`tool tool-${t.status}`}>
                    {t.status === "running" ? "⋯ " : t.status === "error" ? "✕ " : "✓ "}
                    {t.summary}
                  </li>
                ))}
              </ul>
            )}
            {m.role === "assistant" ? <Markdown text={m.text} /> : <p>{m.text}</p>}
            {m.streaming && !m.text && <p className="hint">{chat.retrying ? "Retrying…" : "Thinking…"}</p>}
          </div>
        ))}
        {chat?.error && (
          <div className="msg msg-error" role="alert">
            <p>{chat.error}</p>
            <button type="button" onClick={() => send({ type: "chat_retry" })}>
              Try again
            </button>
          </div>
        )}
        {notice && (
          <p className="msg msg-error" role="status">
            {notice}
          </p>
        )}
      </div>
      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          submit(draft);
        }}
      >
        <label className="sr-only" htmlFor="chat-input">
          Message
        </label>
        <textarea
          id="chat-input"
          rows={2}
          maxLength={4000}
          value={draft}
          placeholder={connected ? "Ask about your library…" : "Reconnecting…"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit(draft);
            }
          }}
        />
        {busy ? (
          <button type="button" onClick={() => send({ type: "chat_stop" })}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!connected || !draft.trim()}>
            Send
          </button>
        )}
      </form>
    </section>
  );
}
