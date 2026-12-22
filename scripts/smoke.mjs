#!/usr/bin/env node
// Smoke test against a running local dev server (`npm run dev`).
// Usage: npm run smoke -- [--base http://localhost:5173] [--catalog] [--chat] [--video <youtube-url>]
// Default checks cost nothing. --catalog calls Open Library; --chat and --video call Gemini.
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const base = value("base", "http://localhost:5173").replace(/\/$/, "");
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push([true, name]);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push([false, name]);
    console.log(`FAIL  ${name}: ${err.message}`);
  }
}
const expect = (cond, message) => {
  if (!cond) throw new Error(message);
};
const call = async (path, init = {}) => {
  const res = await fetch(base + path, {
    ...init,
    headers: init.body ? { "content-type": "application/json", ...init.headers } : init.headers,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
};
const post = (path, body) => call(path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

/** Open the agent WebSocket and resolve with the first chat frame and the socket. */
function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/agents/me");
    const timer = setTimeout(() => reject(new Error("no chat frame within 15 s")), 15000);
    ws.onmessage = (e) => {
      const f = JSON.parse(e.data);
      if (f.type === "chat") {
        clearTimeout(timer);
        resolve({ ws, chat: f.chat });
      }
    };
    ws.onerror = () => reject(new Error("WebSocket error"));
  });
}

await check("GET /api/me signs in with the dev email", async () => {
  const r = await call("/api/me");
  expect(r.status === 200 && typeof r.body.email === "string", `status ${r.status}`);
  expect(r.headers.get("cache-control") === "no-store", "missing Cache-Control: no-store");
});
await check("invalid YouTube URL → 400", async () => {
  const r = await post("/api/videos", { url: "https://example.com/watch?v=x" });
  expect(r.status === 400 && r.body.error === "invalid_url", `${r.status} ${JSON.stringify(r.body)}`);
});
await check("notes over 2000 characters → 400", async () => {
  const r = await post("/api/videos", { url: "https://youtu.be/dQw4w9WgXcQ", notes: "x".repeat(2001) });
  expect(r.status === 400 && r.body.error === "notes_too_long", `${r.status} ${JSON.stringify(r.body)}`);
});
await check("body over 16 KB → 413", async () => {
  const r = await post("/api/videos", { url: "https://youtu.be/dQw4w9WgXcQ", notes: "x".repeat(20000) });
  expect(r.status === 413, `status ${r.status}`);
});
await check("unknown video → 404", async () => {
  const r = await call("/api/videos/AAAAAAAAAAA");
  expect(r.status === 404, `status ${r.status}`);
});
await check("fix match on an unknown item → 404", async () => {
  const r = await post("/api/items/raw:doesnotexist/resolve", { none: true });
  expect(r.status === 404, `status ${r.status}`);
});
await check("bad catalog reference → 400", async () => {
  const r = await post("/api/items/raw:x/resolve", { source: "ol", sourceId: "../x", type: "book" });
  expect(r.status === 400, `status ${r.status}`);
});
await check("empty catalog search → 400", async () => {
  const r = await call("/api/catalog/search?type=book&q=");
  expect(r.status === 400, `status ${r.status}`);
});
await check("other agent paths → 404", async () => {
  const r = await call("/agents/user-agent/someone-else@example.com");
  expect(r.status === 404, `status ${r.status}`);
});
await check("unknown API path → 404", async () => {
  const r = await call("/api/nope");
  expect(r.status === 404, `status ${r.status}`);
});
await check("SPA serves index.html for app routes", async () => {
  const r = await call("/some/app/route");
  expect(r.status === 200 && typeof r.body === "string" && r.body.includes('id="root"'), `status ${r.status}`);
  const csp = r.headers.get("content-security-policy");
  if (!csp) console.log("      note: no CSP header (the dev server may not apply public/_headers; check after deploy)");
});
await check("Data tab lists the four app tables", async () => {
  const r = await call("/api/data/tables");
  expect(r.status === 200, `status ${r.status}`);
  const names = r.body.map((t) => t.name).join(",");
  expect(names === "videos,items,mentions,lookups", names);
  expect(r.body.every((t) => t.columns.length > 0), "a table without columns");
});
await check("Data tab browses a table, and refuses other tables", async () => {
  const r = await call("/api/data/tables/videos?offset=0");
  expect(r.status === 200 && typeof r.body.total === "number" && r.body.columns.includes("id"), `${r.status}`);
  const hidden = await call("/api/data/tables/chat_turns");
  expect(hidden.status === 404, `chat_turns: ${hidden.status}`);
});
await check("SQL: a SELECT returns rows", async () => {
  const r = await post("/api/sql", { query: "SELECT COUNT(*) AS n FROM videos;" });
  expect(r.status === 200 && r.body.columns[0] === "n" && typeof r.body.rows[0][0] === "number", JSON.stringify(r.body));
});
await check("SQL: writes are refused", async () => {
  const r = await post("/api/sql", { query: "DELETE FROM videos" });
  expect(r.status === 400 && r.body.error === "read_only", JSON.stringify(r.body));
  const m = await post("/api/sql", { query: "SELECT 1; DROP TABLE videos" });
  expect(m.status === 400 && m.body.error === "multiple", JSON.stringify(m.body));
});
await check("SQL: a write hidden behind WITH is rolled back", async () => {
  const count = async () => (await post("/api/sql", { query: "SELECT COUNT(*) FROM lookups" })).body.rows[0][0];
  const before = await count();
  const r = await post("/api/sql", { query: "WITH x AS (SELECT 1) DELETE FROM lookups" });
  expect(r.status === 200 || r.status === 400, `status ${r.status}`);
  const after = await count();
  expect(before === after, `lookups changed: ${before} → ${after}`);
});
await check("SQL: errors come back as SQLite's message", async () => {
  const r = await post("/api/sql", { query: "SELECT titel FROM items" });
  expect(r.status === 400 && r.body.error === "sql_error" && /no such column/.test(r.body.message), JSON.stringify(r.body));
});
await check("WebSocket sends the chat on connect", async () => {
  const { ws, chat } = await connect();
  ws.close();
  expect(Array.isArray(chat.messages), "chat frame without messages");
});

if (flag("catalog")) {
  await check("catalog search for 'dune' returns books", async () => {
    const r = await call("/api/catalog/search?type=book&q=dune%20herbert");
    expect(r.status === 200 && r.body.length > 0, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  });
}

if (flag("chat")) {
  await check("chat answers a question (uses Gemini)", async () => {
    const { ws } = await connect();
    const question = "How many items are in my library? One line.";
    const answer = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer within 120 s")), 120000);
      ws.onmessage = (e) => {
        const f = JSON.parse(e.data);
        if (f.type === "chat_notice") return reject(new Error(f.message));
        if (f.type !== "chat") return;
        const msgs = f.chat.messages;
        const mine = msgs.findLastIndex((m) => m.role === "user" && m.text === question);
        if (!f.chat.busy && f.chat.error && mine === msgs.length - 1) return reject(new Error(f.chat.error));
        if (!f.chat.busy && mine >= 0 && msgs[mine + 1]?.text) {
          clearTimeout(timer);
          resolve(msgs[mine + 1].text);
        }
      };
      ws.send(JSON.stringify({ type: "chat_send", id: crypto.randomUUID(), text: question }));
    });
    ws.close();
    console.log(`      answer: ${answer.slice(0, 160)}`);
  });
}

const video = value("video", null);
if (video) {
  await check(`video pipeline finishes for ${video} (uses Gemini)`, async () => {
    const r = await post("/api/videos", { url: video });
    expect(r.status === 202 || r.status === 200, `${r.status} ${JSON.stringify(r.body)}`);
    const id = r.body.id;
    if (r.body.status !== "queued" && r.body.status !== "running") {
      const again = await post(`/api/videos/${id}/reanalyze`, {});
      expect(again.status === 202, `reanalyze ${again.status} ${JSON.stringify(again.body)}`);
    }
    const deadline = Date.now() + 10 * 60 * 1000;
    let detail;
    do {
      await new Promise((ok) => setTimeout(ok, 5000));
      detail = (await call(`/api/videos/${id}`)).body;
    } while ((detail.status === "queued" || detail.status === "running") && Date.now() < deadline);
    expect(detail.status === "done" || detail.status === "not_reco", `${detail.status}: ${detail.failReason ?? ""}`);
    const matched = detail.mentions.filter((m) => m.resolved).length;
    console.log(`      ${detail.status}: ${detail.mentions.length} items, ${matched} matched`);
  });
}

const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
