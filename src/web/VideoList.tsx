import { useEffect, useState } from "react";
import type { JobProgress, VideoDetail, VideoSummary } from "../shared/types";
import { api, errorMessage } from "./api";
import { FixMatch } from "./FixMatch";

const RUNNING = new Set(["queued", "running"]);

function stageText(video: VideoSummary, job: JobProgress | undefined): string {
  if (job && RUNNING.has(video.status)) {
    switch (job.stage) {
      case "queued":
        return "Queued";
      case "metadata":
        return "Reading video info";
      case "analyzing":
        return job.message ? `Analyzing video (${job.message})` : "Analyzing video";
      case "resolving":
        return `Matching titles (${job.resolved ?? 0}/${job.total ?? "?"})`;
      case "saving":
        return "Saving";
    }
  }
  switch (video.status) {
    case "queued":
      return "Queued";
    case "running":
      return "Analyzing";
    case "done":
      return `Done: ${video.itemCount} ${video.itemCount === 1 ? "item" : "items"}`;
    case "not_reco":
      return "Not a recommendation video";
    case "failed":
      return "Failed";
  }
}

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** When a video was added: "Today, 6:41 PM", "Yesterday, 9:05 AM", else the date and time. */
export function formatAdded(ms: number, now = Date.now()): string {
  const day = (t: number) => new Date(t).toDateString();
  if (day(ms) === day(now)) return `Today, ${TIME.format(ms)}`;
  if (day(ms) === day(now - 86_400_000)) return `Yesterday, ${TIME.format(ms)}`;
  return DATE_TIME.format(ms);
}

export function formatTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

interface ListProps {
  videos: VideoSummary[];
  jobs: Record<string, JobProgress>;
  finished: number;
  onChanged: () => void;
}

export function VideoList({ videos, jobs, finished, onChanged }: ListProps) {
  const [open, setOpen] = useState<string | null>(null);
  const running = videos.filter((v) => RUNNING.has(v.status));
  const earlier = videos.filter((v) => !RUNNING.has(v.status));

  const row = (v: VideoSummary) => (
    <li key={v.id} className={`status-${v.status}`}>
      <button
        type="button"
        className="video-head"
        aria-expanded={open === v.id}
        onClick={() => setOpen(open === v.id ? null : v.id)}
      >
        <span className="title">{v.title ?? v.url}</span>
        <span className="meta">
          {v.channel && <>{v.channel} · </>}
          Added <time dateTime={new Date(v.submittedAt).toISOString()}>{formatAdded(v.submittedAt)}</time>
        </span>
        <span className="chip">
          {RUNNING.has(v.status) && <span className="spinner" aria-hidden="true" />}
          {stageText(v, jobs[v.id])}
        </span>
      </button>
      {open === v.id && <VideoPanel id={v.id} finished={finished} onChanged={onChanged} />}
    </li>
  );

  return (
    <section className="runs" aria-labelledby="runs-title">
      <h2 id="runs-title">Run history</h2>
      {videos.length === 0 && <p className="empty">No videos yet. Add a YouTube link above.</p>}
      {running.length > 0 && (
        <>
          <h3>
            Running now <span className="count">{running.length}</span>
          </h3>
          <ul className="videos">{running.map(row)}</ul>
        </>
      )}
      {earlier.length > 0 && (
        <>
          <h3>
            Earlier <span className="count">{earlier.length}</span>
          </h3>
          <ul className="videos">{earlier.map(row)}</ul>
        </>
      )}
    </section>
  );
}

function VideoPanel({ id, finished, onChanged }: { id: string; finished: number; onChanged: () => void }) {
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [notes, setNotes] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [fixing, setFixing] = useState<string | null>(null);
  // Bumped after a fix match, to reload this panel.
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let live = true;
    api
      .video(id)
      .then((d) => {
        if (!live) return;
        setDetail(d);
        setNotes(d.notes ?? "");
      })
      .catch((err) => live && setMessage(errorMessage(err)));
    return () => {
      live = false;
    };
  }, [id, finished, version]);

  if (!detail) return <div className="panel">{message ?? "Loading…"}</div>;

  const running = RUNNING.has(detail.status);
  const notesChanged = notes.trim() !== (detail.notes ?? "");

  const saveNotes = async () => {
    try {
      const v = await api.saveNotes(id, notes);
      setDetail({ ...detail, ...v });
      setMessage("Notes saved. Re-analyze to use them in the extraction.");
      onChanged();
    } catch (err) {
      setMessage(errorMessage(err));
    }
  };

  const reanalyze = async () => {
    try {
      const v = await api.reanalyze(id);
      setDetail({ ...detail, ...v });
      setMessage(null);
      onChanged();
    } catch (err) {
      setMessage(errorMessage(err));
    }
  };

  return (
    <div className="panel">
      <p>
        <a href={detail.url} target="_blank" rel="noreferrer">
          Open on YouTube
        </a>
      </p>
      {detail.status === "failed" && <p className="error">{detail.failReason}</p>}
      {detail.status === "not_reco" && <p>{detail.reason}</p>}

      <label htmlFor={`notes-${id}`}>Notes</label>
      <textarea id={`notes-${id}`} rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      <div className="row">
        <button type="button" onClick={saveNotes} disabled={!notesChanged}>
          Save notes
        </button>
        <button type="button" onClick={reanalyze} disabled={running}>
          {running && <span className="spinner" aria-hidden="true" />}
          {running ? "Analyzing…" : detail.status === "failed" ? "Retry" : "Re-analyze"}
        </button>
        {message && <span className="hint">{message}</span>}
      </div>

      {detail.mentions.length > 0 && (
        <ol className="mentions">
          {detail.mentions.map((m) => (
            <li key={m.itemId} className={`sentiment-${m.sentiment}`}>
              <div className="poster" aria-hidden="true">
                {m.imageUrl ? <img src={m.imageUrl} alt="" loading="lazy" /> : <span>{m.type}</span>}
              </div>
              <div className="mention-body">
                <span className="type">{m.type}</span>
                {m.catalogUrl ? (
                  <a className="item-title" href={m.catalogUrl} target="_blank" rel="noreferrer">
                    {m.title}
                  </a>
                ) : (
                  <strong>{m.title}</strong>
                )}
                {m.creators && <span> · {m.creators}</span>}
                {m.year && <span> · {m.year}</span>}
                {!m.resolved && <span className="unmatched"> · unmatched</span>}
                {m.sentiment === "against" && <span className="against"> · not recommended</span>}
                {m.timestampSec !== null && (
                  <a href={`https://youtu.be/${detail.id}?t=${m.timestampSec}`} target="_blank" rel="noreferrer">
                    {formatTime(m.timestampSec)}
                  </a>
                )}
                {m.quote && <p>{m.quote}</p>}
                {fixing === m.itemId ? (
                  <FixMatch
                    mention={m}
                    onDone={() => {
                      setFixing(null);
                      setVersion((n) => n + 1);
                      onChanged();
                    }}
                    onCancel={() => setFixing(null)}
                  />
                ) : (
                  <button type="button" className="link" onClick={() => setFixing(m.itemId)}>
                    {m.resolved ? "Wrong match?" : "Find match"}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
