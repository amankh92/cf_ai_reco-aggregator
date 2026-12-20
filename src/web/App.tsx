import { useAgent } from "agents/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { JobProgress, Profile, UserState, VideoSummary } from "../shared/types";
import { api, errorMessage } from "./api";
import { SubmitForm } from "./SubmitForm";
import { VideoList } from "./VideoList";

type Load = { kind: "loading" } | { kind: "ready"; profile: Profile } | { kind: "error"; message: string };

const TERMINAL = new Set(["done", "not_reco", "failed"]);

export function App() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [videos, setVideos] = useState<VideoSummary[]>([]);
  const [jobs, setJobs] = useState<Record<string, JobProgress>>({});
  // Bumped when a job finishes, so open detail views reload.
  const [finished, setFinished] = useState(0);
  const seenTerminal = useRef(new Map<string, number>());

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
  useAgent<UserState>({
    agent: "user-agent",
    basePath: "agents/me",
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

  const onSubmitted = (video: VideoSummary) => {
    setVideos((list) => [video, ...list.filter((v) => v.id !== video.id)]);
  };

  return (
    <main>
      <header>
        <h1>Reco aggregator</h1>
        {load.kind === "ready" && (
          <nav>
            <span>{load.profile.email}</span>
            <a href="/cdn-cgi/access/logout">Log out</a>
          </nav>
        )}
      </header>

      {load.kind === "loading" && <p>Loading…</p>}
      {load.kind === "error" && <p role="alert">{load.message}</p>}
      {load.kind === "ready" && (
        <>
          <SubmitForm onSubmitted={onSubmitted} />
          <VideoList videos={videos} jobs={jobs} finished={finished} onChanged={refresh} />
        </>
      )}

      <footer>
        <p>
          Movie and TV data and images from{" "}
          <a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">
            TMDB
          </a>
          . This product uses the TMDB API but is not endorsed or certified by TMDB.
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
