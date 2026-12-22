import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import type { DataTableInfo, SqlResult } from "../shared/types";
import { api, errorMessage } from "./api";
import { toCsv } from "./csv";

const PAGE = 100;
const HISTORY_MAX = 20;

const EXAMPLES: { label: string; query: string }[] = [
  {
    label: "Recommended by 2+ videos",
    query: `SELECT i.title, i.type,
       COUNT(DISTINCT m.video_id) AS videos,
       GROUP_CONCAT(DISTINCT v.channel) AS channels
FROM items i
JOIN mentions m ON m.item_id = i.id
JOIN videos v ON v.id = m.video_id
GROUP BY i.id
HAVING videos >= 2
ORDER BY videos DESC;`,
  },
  {
    label: "Books by channel",
    query: `SELECT v.channel, COUNT(DISTINCT i.id) AS books
FROM items i
JOIN mentions m ON m.item_id = i.id
JOIN videos v ON v.id = m.video_id
WHERE i.type = 'book'
GROUP BY v.channel
ORDER BY books DESC;`,
  },
  {
    label: "Unmatched items",
    query: `SELECT type, title, creators
FROM items
WHERE resolved = 0
ORDER BY type, title;`,
  },
  {
    label: "Failed videos",
    query: `SELECT title, url, fail_reason,
       datetime(updated_at / 1000, 'unixepoch') AS updated
FROM videos
WHERE status = 'failed'
ORDER BY updated_at DESC;`,
  },
];

type Run =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; result: SqlResult; ms: number }
  | { kind: "error"; message: string; refused: boolean };

type Browse = { kind: "loading" } | { kind: "done"; result: SqlResult; offset: number } | { kind: "error"; message: string };

interface Props {
  /** History is kept per user in this browser. */
  email: string;
  /** Bumped when a video run finishes, so counts reload. */
  finished: number;
}

export function DataTab({ email, finished }: Props) {
  const [tables, setTables] = useState<DataTableInfo[] | null>(null);
  const [tablesError, setTablesError] = useState<string | null>(null);
  const [selected, setSelected] = useState("items");
  const [mode, setMode] = useState<"browse" | "query">("browse");
  const [browse, setBrowse] = useState<Browse>({ kind: "loading" });
  const [query, setQuery] = useState(EXAMPLES[0]!.query);
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const historyKey = `reco.sqlHistory:${email}`;
  const [history, setHistory] = useState<string[]>(() => readHistory(historyKey));

  const loadTables = useCallback(async () => {
    try {
      setTables(await api.dataTables());
      setTablesError(null);
    } catch (err) {
      setTablesError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadTables();
  }, [loadTables, finished]);

  const loadPage = useCallback(async (name: string, offset: number) => {
    setBrowse({ kind: "loading" });
    try {
      const res = await api.browseData(name, offset);
      setBrowse(res.ok ? { kind: "done", result: res.result, offset } : { kind: "error", message: res.message });
    } catch (err) {
      setBrowse({ kind: "error", message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    if (mode === "browse") void loadPage(selected, 0);
  }, [mode, selected, loadPage, finished]);

  const runQuery = async (text = query) => {
    setMode("query");
    setRun({ kind: "running" });
    const started = performance.now();
    try {
      const res = await api.runSql(text);
      if (res.ok) {
        setRun({ kind: "done", result: res.result, ms: Math.round(performance.now() - started) });
        const next = [text.trim(), ...history.filter((h) => h !== text.trim())].slice(0, HISTORY_MAX);
        setHistory(next);
        writeHistory(historyKey, next);
      } else {
        setRun({ kind: "error", message: res.message, refused: res.error !== "sql_error" });
      }
    } catch (err) {
      setRun({ kind: "error", message: errorMessage(err), refused: false });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void runQuery();
    }
  };

  const openQuery = (text: string) => {
    setQuery(text);
    setMode("query");
    setRun({ kind: "idle" });
  };

  const current = tables?.find((t) => t.name === selected);

  return (
    <div className="data">
      <aside className="data-side">
        <section>
          <h2>Tables</h2>
          {tablesError && <p className="error">{tablesError}</p>}
          <ul className="table-list">
            {(tables ?? []).map((t) => (
              <li key={t.name}>
                <button
                  type="button"
                  aria-current={mode === "browse" && t.name === selected ? "true" : undefined}
                  onClick={() => {
                    setSelected(t.name);
                    setMode("browse");
                  }}
                >
                  <span>{t.name}</span>
                  <span className="hint">{t.rows}</span>
                </button>
              </li>
            ))}
            <li>
              <button type="button" aria-current={mode === "query" ? "true" : undefined} onClick={() => setMode("query")}>
                <span>SQL editor</span>
              </button>
            </li>
          </ul>
        </section>

        {mode === "browse" && current && (
          <section>
            <h2>Columns of {current.name}</h2>
            <dl className="columns">
              {current.columns.map((col) => (
                <div key={col.name}>
                  <dt>{col.name}</dt>
                  <dd className="hint">
                    {col.type || "any"}
                    {col.pk ? " · key" : ""}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        {mode === "query" && (
          <section>
            <h2>History</h2>
            {history.length === 0 ? (
              <p className="hint small">Queries you run show here.</p>
            ) : (
              <ul className="history">
                {history.map((h) => (
                  <li key={h}>
                    <button type="button" title={h} onClick={() => openQuery(h)}>
                      {h.replace(/\s+/g, " ")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint small">Last {HISTORY_MAX} queries, kept in this browser.</p>
          </section>
        )}
        <p className="hint small">Read-only. Change items in the Videos tab or through the chat.</p>
      </aside>

      <section className="data-main">
        {mode === "browse" ? (
          <>
            <div className="data-bar">
              <div>
                <h2 className="mono">{selected}</h2>
                <p className="hint small">{current ? `${current.rows} rows · newest first` : " "}</p>
              </div>
              <div className="row tight">
                <button type="button" onClick={() => openQuery(`SELECT *\nFROM ${selected}\nLIMIT 100;`)}>
                  Query this table
                </button>
                {browse.kind === "done" && (
                  <button type="button" onClick={() => downloadCsv(browse.result, selected)}>
                    Export CSV
                  </button>
                )}
              </div>
            </div>
            {browse.kind === "loading" && <p className="hint">Loading…</p>}
            {browse.kind === "error" && <p className="sql-msg sql-error">{browse.message}</p>}
            {browse.kind === "done" && (
              <>
                <ResultTable result={browse.result} />
                <div className="data-bar">
                  <span className="hint small">
                    {browse.result.rows.length === 0
                      ? "No rows."
                      : `Rows ${browse.offset + 1}–${browse.offset + browse.result.rows.length} of ${browse.result.total ?? "?"}`}
                  </span>
                  <div className="row tight">
                    <button type="button" disabled={browse.offset === 0} onClick={() => loadPage(selected, Math.max(0, browse.offset - PAGE))}>
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={browse.offset + PAGE >= (browse.result.total ?? 0)}
                      onClick={() => loadPage(selected, browse.offset + PAGE)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="row tight examples">
              <span className="hint small">Examples:</span>
              {EXAMPLES.map((ex) => (
                <button key={ex.label} type="button" className="chip-btn" onClick={() => openQuery(ex.query)}>
                  {ex.label}
                </button>
              ))}
            </div>
            <label htmlFor="sql-query">SQL query</label>
            <textarea
              id="sql-query"
              className="sql-editor"
              rows={9}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
            />
            <div className="row tight">
              <button type="button" className="primary" disabled={run.kind === "running"} onClick={() => void runQuery()}>
                {run.kind === "running" ? "Running…" : "Run"}
              </button>
              <span className="hint small">or press Ctrl+Enter · read-only, up to 1,000 rows</span>
            </div>

            {run.kind === "error" && (
              <p role="alert" className="sql-msg sql-error">
                <strong>{run.refused ? "Not run." : "Query failed."}</strong> {run.message}
              </p>
            )}
            {run.kind === "done" && (
              <>
                <div className="data-bar">
                  <p className="small">
                    <strong>
                      {run.result.rows.length} {run.result.rows.length === 1 ? "row" : "rows"}
                    </strong>{" "}
                    <span className="hint">· {run.ms} ms</span>
                  </p>
                  {run.result.columns.length > 0 && (
                    <button type="button" onClick={() => downloadCsv(run.result, "query")}>
                      Export CSV
                    </button>
                  )}
                </div>
                {run.result.truncated && (
                  <p role="status" className="sql-msg sql-warn">
                    <strong>Showing the first 1,000 rows.</strong> Add LIMIT or a WHERE filter to see others.
                  </p>
                )}
                {run.result.columns.length > 0 ? (
                  <ResultTable result={run.result} />
                ) : (
                  <p className="hint">The query returned no columns.</p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function ResultTable({ result }: { result: SqlResult }) {
  return (
    <div className="result-wrap">
      <table className="result">
        <thead>
          <tr>
            {result.columns.map((c, i) => (
              <th key={i} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, i) => (
                <td key={i} className={typeof cell === "number" ? "num" : undefined}>
                  {cell === null ? <span className="null">NULL</span> : String(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function downloadCsv(result: SqlResult, name: string) {
  const url = URL.createObjectURL(new Blob([toCsv(result)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function readHistory(key: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

function writeHistory(key: string, history: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(history));
  } catch {
    // Storage full or blocked: history is optional.
  }
}
