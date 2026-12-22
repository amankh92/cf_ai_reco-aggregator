import { useAgent } from "agents/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatClientFrame, ChatServerFrame, ChatView, JobProgress, Profile, UserState, VideoSummary } from "../shared/types";
import { api, errorMessage } from "./api";
import { Chat } from "./Chat";
import { ClearData } from "./ClearData";
import { DataTab } from "./DataTab";
import { SubmitForm } from "./SubmitForm";
import { VideoList } from "./VideoList";

type Tab = "videos" | "data";
const tabFromHash = (): Tab => (location.hash === "#data" ? "data" : "videos");

type Load = { kind: "loading" } | { kind: "ready"; profile: Profile } | { kind: "error"; message: string };

const TERMINAL = new Set(["done", "not_reco", "failed"]);

export function App() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [videos, setVideos] = useState<VideoSummary[]>([]);
  const [jobs, setJobs] = useState<Record<string, JobProgress>>({});
  // Bumped when a job finishes, so open detail views reload.
  const [finished, setFinished] = useState(0);
  const seenTerminal = useRef(new Map<string, number>());
  const [chat, setChat] = useState<ChatView | null>(null);
  const [connected, setConnected] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(tabFromHash);

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [profile, list] = await Promise.all([api.me(), api.videos()]);
      setLoad({ kind: "ready", profile });
      setVideos(list);
    } catch (err) {
      setLoad({ kind: "error", message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The server picks the instance from the Access JWT. basePath skips the
  // default /agents/:class/:name URL.
  const agent = useAgent<UserState>({
    agent: "user-agent",
    basePath: "agents/me",
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onMessage: (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      try {
        const frame = JSON.parse(event.data) as ChatServerFrame;
        if (frame.type === "chat" && frame.chat) setChat(frame.chat);
        if (frame.type === "chat_notice" && frame.message) setNotice(frame.message);
      } catch {
        // Not a chat frame.
      }
    },
    onStateUpdate: (state) => {
      setJobs(state.jobs);
      // Reload the list once per finished job.
      let changed = false;
      for (const [id, job] of Object.entries(state.jobs)) {
        if (TERMINAL.has(job.stage) && seenTerminal.current.get(id) !== job.updatedAt) {
          seenTerminal.current.set(id, job.updatedAt);
          changed = true;
        }
      }
      if (changed) {
        void refresh();
        setFinished((n) => n + 1);
      }
    },
  });

  const sendChat = useCallback(
    (frame: ChatClientFrame) => {
      setNotice(null);
      agent.send(JSON.stringify(frame));
    },
    [agent],
  );

  const onSubmitted = (video: VideoSummary) => {
    setVideos((list) => [video, ...list.filter((v) => v.id !== video.id)]);
  };

  return (
    <main>
      <header>
        <div className="brand">
          <h1>Reco aggregator</h1>
          {load.kind === "ready" && (
            <nav className="tabs" aria-label="Sections">
              <a href="#videos" aria-current={tab === "videos" ? "page" : undefined}>
                Videos
              </a>
              <a href="#data" aria-current={tab === "data" ? "page" : undefined}>
                Data
              </a>
            </nav>
          )}
        </div>
        {load.kind === "ready" && (
          <nav>
            <span>{load.profile.email}</span>
            <ClearData
              onCleared={() => {
                setVideos([]);
                setJobs({});
                void refresh();
                setFinished((n) => n + 1);
              }}
            />
            <a href="/cdn-cgi/access/logout">Log out</a>
          </nav>
        )}
      </header>

      {load.kind === "loading" && <p>Loading…</p>}
      {load.kind === "error" && <p role="alert">{load.message}</p>}
      {load.kind === "ready" && (
        <>
          <div className="layout">
            <div className="library-col">
              {tab === "videos" ? (
                <>
                  <SubmitForm onSubmitted={onSubmitted} />
                  <VideoList videos={videos} jobs={jobs} finished={finished} onChanged={refresh} />
                </>
              ) : (
                <DataTab email={load.profile.email} finished={finished} />
              )}
            </div>
            <Chat chat={chat} connected={connected} send={sendChat} notice={notice} />
          </div>
        </>
      )}

      <footer>
        <p className="tmdb">
          <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">
            <img src="/tmdb-logo.svg" alt="TMDB" width="91" height="12" />
          </a>
          <span>
            Movie and TV data and images from TMDB. This product uses the TMDB API but is not endorsed or certified by
            TMDB.
          </span>
        </p>
        <p>
          Book data from{" "}
          <a href="https://openlibrary.org/" target="_blank" rel="noreferrer">
            Open Library
          </a>{" "}
          and Google Books.
        </p>
      </footer>
    </main>
  );
}
