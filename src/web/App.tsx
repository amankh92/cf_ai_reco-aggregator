import { useAgent } from "agents/react";
import { useEffect, useState } from "react";
import type { Profile, UserState } from "../shared/types";

type Load =
  | { kind: "loading" }
  | { kind: "ready"; profile: Profile }
  | { kind: "error"; message: string };

export function App() {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [connected, setConnected] = useState(false);
  const [state, setState] = useState<UserState>({ jobs: {} });

  useEffect(() => {
    fetch("/api/me")
      .then(async (res) => {
        if (!res.ok) throw new Error(res.status === 401 ? "Not signed in." : `Error ${res.status}`);
        setLoad({ kind: "ready", profile: (await res.json()) as Profile });
      })
      .catch((err: Error) => setLoad({ kind: "error", message: err.message }));
  }, []);

  // The server picks the instance from the Access JWT. basePath skips the
  // default /agents/:class/:name URL.
  useAgent<UserState>({
    agent: "user-agent",
    basePath: "agents/me",
    onOpen: () => setConnected(true),
    onClose: () => setConnected(false),
    onStateUpdate: (next) => setState(next),
  });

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
        <section>
          <dl>
            <dt>Videos</dt>
            <dd>{load.profile.videos}</dd>
            <dt>Items</dt>
            <dd>{load.profile.items}</dd>
            <dt>Agent connection</dt>
            <dd>{connected ? "Connected" : "Not connected"}</dd>
            <dt>Running jobs</dt>
            <dd>{Object.keys(state.jobs).length}</dd>
          </dl>
        </section>
      )}
    </main>
  );
}
