# Reco Aggregator — Design (v6)

> This is the design document from before and during the build. It records the decisions, the alternatives and the reasons, and has notes on what changed during implementation. For the system as built, see [ARCHITECTURE.md](ARCHITECTURE.md).

The user posts a YouTube link. The system decides if the video recommends books, movies, or TV shows.
If yes, it extracts each recommendation and resolves it against public catalogs.
It stores the result in the user's own Durable Object. A chat agent answers questions about that data.
The user can add optional notes to each video for their own use case. The notes steer the extraction.

Everything runs on Cloudflare. Gemini (through AI Gateway) analyzes the video.

### Changes from v1

| v1 | v2 | Reason |
|---|---|---|
| Custom email OTP (Email Service, D1, KV sessions, Turnstile) | Cloudflare Access with the One-time PIN login method | Access sends the PIN, keeps the session, and signs a JWT. No auth code in the app. |
| D1 | One `UserAgent` Durable Object per user, named by email | Each user has hundreds of entries. DO SQLite holds them. No cross-user queries are needed. |
| Vectorize + embeddings | FTS5 in DO SQLite + agent-driven search | The data per user is small. The agent can run several keyword searches and read compact lists. |
| R2 for raw Gemini output | None. The user's SQLite holds the parsed result. | Raw output has no consumer. |
| (v2) Shared KV video cache + KV lookup cache | No shared storage. Lookup cache in the user's SQLite. | Notes make each extraction specific to one user, so a shared result would be wrong. Repeat runs across users are accepted. |
| — | Optional notes per video | Each user has their own use case. Notes go into the extract prompt. |
| (v3) Text classify step + gate before video analysis | One Gemini video call decides `isReco` and extracts | Users post videos they expect to hold recommendations, so the gate rarely saves a call. It adds a call, adds delay, and can reject a video with a vague title. |
| `UserHub` DO + `ChatAgent` DO per thread | One `UserAgent` DO: data + progress + Pi chat | One object per user. Chat tools read local SQLite with no network hop. |
| Pages (not used) | Workers with Static Assets | See section 2. |

---

## 1. Architecture

```mermaid
flowchart LR
  subgraph Edge
    ACCESS[Cloudflare Access\nOne-time PIN]
  end

  SPA[React SPA] -->|HTTPS / WebSocket| ACCESS
  ACCESS -->|Cf-Access-Jwt-Assertion| W

  subgraph W["Worker: reco-aggregator (Hono + Static Assets)"]
    MW[verify Access JWT → email]
    API[/api/*/]
    AG[/agents/me → UserAgent/]
  end

  MW --> API
  MW --> AG
  API -->|getAgentByName email| UA
  AG -->|WebSocket| UA

  subgraph UA["UserAgent DO (one per email)"]
    SQL[(SQLite: videos + notes, items, mentions, items_fts, lookups)]
    PI[PiHarness chat loop]
    ST[Agent state: job progress]
  end

  UA -->|runWorkflow| WF[[VideoPipeline\nAgentWorkflow]]
  WF -->|reportProgress / RPC save results| UA
  WF --> YT[(YouTube Data API)]
  WF -->|AI Gateway| GEM[Gemini]
  WF --> TMDB[(TMDB)]
  WF --> OL[(Open Library / Google Books)]
  PI -->|AI Gateway| LLM[Gemini Helium]
  PI -->|discover tool| TMDB
```

### Primitive map

| Need | Primitive |
|---|---|
| Login | Cloudflare Access application, One-time PIN identity provider |
| API + SPA hosting | One Worker with Static Assets |
| Per-user data, progress, chat | `UserAgent` (Agents SDK `Agent`, SQLite-backed DO) with `PiHarness` |
| Extraction pipeline | Workflows (`AgentWorkflow`) |
| Video analysis | Gemini Helium through AI Gateway (Google AI Studio provider) |
| Submission limit | Daily run count in each user's SQLite (`runs` table, `DAILY_RUN_LIMIT`). The Rate Limiting binding allows only 10 s or 60 s periods, so it cannot enforce a daily limit. |

---

## 2. Hosting: Workers with Static Assets, not Pages

Cloudflare now points new full-stack projects to Workers with Static Assets. New features land on Workers first.
The deciding point: a Pages project cannot define Durable Object classes or Workflow classes itself.
You would need a second Worker for `UserAgent` and `VideoPipeline`, plus bindings between them.
One Worker serves the SPA, the API, the DO, and the Workflow in one deploy.

Pages gives nothing extra here. Preview deployments exist on Workers too (preview URLs and versions).

---

## 3. Authentication: Cloudflare Access + One-time PIN

### Setup

The demo runs on the `workers.dev` URL. No custom domain is needed.

1. Set `workers_dev: true` and `preview_urls: false`, so there is only one URL to protect.
2. After the first deploy: Worker → Settings → Domains & Routes → **Enable Cloudflare Access** on the `workers.dev` route.
   The pop-up shows the AUD tag and the team domain. Put them in `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`, then deploy again.
   Until then, the placeholder values make the Worker reject every `/api` and `/agents` request.
3. In Zero Trust, add the One-time PIN identity provider.
4. Manage Cloudflare Access on the Worker:
   - Policy: Allow, Include "Everyone" (any email that completes the PIN), or a list of emails or domains.
   - Login method: One-time PIN only. Turn on "instant auth" to skip the IdP picker.
   - Session duration: for example 30 days.

A custom domain can replace `workers.dev` later: add a route, protect that hostname with Access, and set `workers_dev: false`.

### In the Worker

- Access adds the header `Cf-Access-Jwt-Assertion` to every request that passes.
- Middleware verifies the JWT with `jose`:
  - JWKS: `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`
  - `aud` must equal the application AUD tag. `iss` must equal the team domain.
- The `email` claim, lowercased and trimmed, is the user identity.
- The WebSocket upgrade carries the `CF_Authorization` cookie on the same origin, so the same check applies.
- Logout: link to `/cdn-cgi/access/logout`.
- Local dev: Access does not run in `wrangler dev`. With `DEV_AUTH_EMAIL` set in `.dev.vars`, the middleware uses that value. The production config never sets it.

### Trade-offs

| | Access OTP | Custom OTP (v1) |
|---|---|---|
| Code to write | JWT check only | OTP issue, hash, attempts, sessions, email, Turnstile |
| Cost | Zero Trust Free covers 50 users. Each extra user needs a paid seat. | Workers Paid; Email Service pricing |
| Login page branding | Limited (logo, colors, text) | Full control |
| Fit | Personal use, friends, small groups | Public consumer app |

Decision: use Access. This is a demo, so 50 users is enough. Keep all auth in one middleware that returns `email`.

### Hard limit of 50 users

- Keep the Cloudflare account on the Zero Trust Free plan. Free has 50 seats.
- A user takes a seat at the first login. When all 50 seats are taken, Access blocks new users. Users who already have a seat still log in.
- The 50 seats count across the whole Zero Trust account: every Access application and every WARP device user.
  Use an account with no other Zero Trust use, or count those users too.
- Leave "User seat expiration" off. With it on, inactive users lose their seat and new users can take it. The limit then counts active users, not total users.
- To free a seat by hand: Zero Trust → Team & Resources → Users → Remove. The user's Durable Object data stays.
- Optional, stricter: replace "Everyone" in the policy with an email list. Then only listed people can log in.

### Email change

Not supported. The email is the Durable Object name. A new email starts an empty library.

---

## 4. Per-user Durable Object: `UserAgent`

- `class UserAgent extends Agent<Env, UserState>`.
- Instance name: the normalized email. `getAgentByName(env.UserAgent, email)`.
- The Worker computes the name from the verified JWT. The client never sends a DO name.
  Route `/agents/me` (WebSocket) and `/api/*` to this instance. Use the client SDK's custom path option for `useAgent`.

### SQLite schema (inside the DO)

```sql
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,                 -- YouTube video id
  url TEXT NOT NULL,
  notes TEXT,                          -- optional, from the user
  title TEXT, channel TEXT, duration_sec INTEGER,
  status TEXT NOT NULL,                -- queued|running|done|not_reco|failed
  is_reco INTEGER, domains TEXT,       -- JSON array
  fail_reason TEXT,
  workflow_id TEXT,
  submitted_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,                 -- tmdb:movie:603 | tmdb:tv:1396 | ol:OL82563W | raw:<hash>
  type TEXT NOT NULL,                  -- book|movie|tv
  title TEXT NOT NULL,
  year INTEGER,
  creators TEXT,                       -- comma-separated, for FTS
  genres TEXT,                         -- comma-separated, for FTS
  synopsis TEXT,
  image_url TEXT,
  external_ids TEXT,                   -- JSON
  resolved INTEGER NOT NULL,           -- 0 = unresolved raw title
  status TEXT NOT NULL DEFAULT 'saved',-- saved|want|done|dropped
  rating INTEGER, note TEXT,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mentions (
  item_id TEXT NOT NULL REFERENCES items(id),
  video_id TEXT NOT NULL REFERENCES videos(id),
  timestamp_sec INTEGER, rank INTEGER,
  sentiment TEXT NOT NULL,             -- recommend|neutral|against
  quote TEXT,
  PRIMARY KEY (item_id, video_id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  item_id UNINDEXED, title, creators, genres, synopsis, context,
  tokenize='porter unicode61'
);
-- A normal FTS5 table, not contentless: a contentless table cannot replace rows,
-- and rows change when an item, a mention or a video's notes change.
-- Rebuild the item's FTS row on each item, mention or notes write.
-- context = all mention quotes + notes of the videos that mention the item.

CREATE TABLE IF NOT EXISTS lookups (   -- catalog match cache
  key TEXT PRIMARY KEY,                -- type:normalized title:year
  item_id TEXT,                        -- NULL = no match found
  payload TEXT,                        -- JSON from the catalog
  created_at INTEGER NOT NULL
);
```

Pi keeps its own tables (prefix `pi_`) in the same database.

### State synced to clients

```ts
type UserState = {
  jobs: Record<string, {           // key: videoId
    stage: "queued" | "metadata" | "analyzing" | "resolving" | "saving" | "done" | "not_reco" | "failed";
    resolved?: number; total?: number;
    message?: string;
    updatedAt: number;
  }>;
};
```

`setState` sends each change to every open tab over the Agent WebSocket.

---

## 5. Video submission

`POST /api/videos { url, notes? }` → Worker → `UserAgent.submitVideo(url, notes)` (RPC):

1. Parse the URL. Accept `watch?v=`, `youtu.be/`, `shorts/`, `live/`. Get the 11-character id.
2. Daily limit: count rows in `runs` from the last 24 h. Re-analyze counts too.
3. If the video row exists and is `done` or running, return it. No new run.
4. Insert the video row with `status = queued` and the notes.
5. `this.runWorkflow("VideoPipeline", { videoId, url, notes })`. Store the workflow id on the row.
6. Return `202`.

The user can also submit from chat through the `submit_video` tool. The tool calls the same method.

### Notes

- Optional free text, for example "only books suitable for a 10-year-old" or "I care about the pacing comments".
- `PATCH /api/videos/:id { notes }` edits them. The change updates chat context and FTS at once.
- To apply new notes to the extraction, the user presses Re-analyze (`POST /api/videos/:id/reanalyze`). A new run replaces that video's mentions.

---

## 6. Extraction pipeline: `VideoPipeline extends AgentWorkflow<UserAgent, Params>`

| # | Step (`step.do`) | Work | Progress stage |
|---|---|---|---|
| 1 | `metadata` | YouTube Data API `videos.list`. Reject private, unlisted, or too-long videos (for example over 3 h) before any Gemini call. | `metadata` |
| 2 | `extract` | Gemini Helium (`VIDEO_MODEL`). `file_data.file_uri` = the YouTube URL. User notes in a delimited prompt section. One call decides `isReco` and lists the items. Low media resolution. JSON schema. Long videos: clip with `videoMetadata` offsets, one step per clip; the video is a reco video if any clip says so. | `analyzing` |
| 3 | decide | `isReco = false` → set `not_reco` with Gemini's `reason`, report, end. | — |
| 4 | `resolve:<n>` | One step per extracted item (section 7). Report `resolved/total` after each. | `resolving` |
| 5 | `save` | RPC `this.agent.saveVideoResults(videoId, payload)`. One SQLite transaction: upsert items, mentions, FTS rows; set the video to `done`. | `saving` → `done` |

- `this.reportProgress({ stage, ... })` → `UserAgent.onWorkflowProgress` → `setState`. It is not durable, and that is fine for progress.
- `onWorkflowError` sets the video to `failed` with the reason. The UI shows a "retry" button.
- Gemini 429 or 5xx → step retry with exponential backoff. Gemini "video not accessible" → fail with no retry.

### No sharing between users

Each run belongs to one user and uses that user's notes. Two users who post the same video pay for two runs. The design accepts this.
If the same user posts the same video again, `submitVideo` returns the existing row and starts no run.

### Gemini extraction schema

```jsonc
{
  "isReco": true,
  "reason": "why it is or is not a recommendation video",
  "domains": ["book", "movie", "tv"],
  "items": [
    {
      "type": "book | movie | tv",
      "title": "string",
      "creator": "author / director / showrunner, or null",
      "yearHint": 2019,
      "timestampSec": 312,
      "rank": 3,
      "sentiment": "recommend | neutral | against",
      "quote": "short paraphrase of why it is recommended",
      "confidence": 0.0
    }
  ]
}
```

Prompt rules:
- First decide `isReco`. If false, return an empty `items` list and a short `reason`.
- Put the user notes in their own delimited section, labeled as user context. The JSON schema fixes the output format, whatever the notes say. Notes can widen the decision, for example "list every book mentioned, even in passing".
- List only works that the speaker presents as a pick. Do not list passing references.
- Use on-screen text (covers, title cards) to fix spelling.
- Set `sentiment = against` for "worst of" lists.
- For an adaptation, set the type by what the speaker discusses.

---

## 7. Resolution against internet databases

| Type | Primary | Fallback |
|---|---|---|
| Movie | TMDB `/search/movie` with `year` | OMDb |
| TV | TMDB `/search/tv` with `first_air_date_year` | OMDb |
| Book | Open Library `/search.json` with `title`, `author` | Google Books `intitle:` + `inauthor:` |

Matching:
1. Normalize the title (lowercase, strip punctuation, leading articles, subtitle after `:`).
2. Take the top 5 candidates.
3. Score: `0.6 × title similarity + 0.25 × creator match + 0.15 × year proximity`.
4. ≥ 0.85 → accept. 0.6–0.85 → a short Gemini Helium call (`VIDEO_MODEL`, text only) picks one candidate or none. < 0.6 → store as unresolved (`raw:<hash>` id).

Lookup cache: the `lookups` table in the user's SQLite. The resolve step asks the user's agent over RPC before it calls a catalog.
Send a descriptive `User-Agent` to Open Library. Show TMDB attribution in the UI.

Implementation notes (Phase 3):
- Cache key: `type:normalized title:year hint:creator last name`. Matches are reused for 90 days, misses for 7 days. A row the user fixed by hand is `pinned` and never expires or gets overwritten by a run.
- Steps `resolve-<n>` run 3 at a time. A step that still fails after its retries leaves the item unmatched; it never fails the video.
- A weak movie match also searches TV (and the reverse), because Gemini can mix them up. A book stays a book.
- Google Books is only a fallback. Its errors (often 429 without `GOOGLE_BOOKS_API_KEY`) give no candidates and no retry.
- Near-equal scores (within 0.02) go to the entry with more editions, so a main work beats a one-edition duplicate. Inverted catalog titles ("X, The") score as the same title.
- The shown title keeps the video's spelling when it is the same title. Book creators are cut to the work's author count, because search results also list translators and narrators.
- Open Library stores some translated books under the original title (for example *Perto do coração selvagem*). Those stay unmatched without Google Books; the user can fix them by hand.
- Fix match: `GET /api/catalog/search?type=&q=` lists candidates. `POST /api/items/:id/resolve` with `{ source, sourceId, type }` fetches that entry from the catalog in the Worker and relinks the item; `{ none: true }` unmatches it. Mentions, status, rating and note move to the new id, and every lookup that gave the old id is repointed and pinned.

---

## 8. Chat agent (Pi harness inside `UserAgent`)

- `PiHarness` attached with `this.lifecycle.use(this.harness)` in the `UserAgent` constructor.
- Model: Gemini Helium, through `createAI({ binding: env.AI })` and AI Gateway: `ai("google/gemini-helium")`.
  Keep the id in a `CHAT_MODEL` var. Check it against the AI Gateway catalog before the first deploy.
- All Gemini calls use Gemini Helium. The pipeline reads `VIDEO_MODEL` (`gemini-helium`) and calls the Gemini API over the AI Gateway Google AI Studio URL, because it needs the raw `file_data` video part.
  AI Gateway holds the vendor key (BYOK or Unified Billing).
- Transport: the same Agent WebSocket. `onConnect` opens `this.harness.session().watch()`. It sends the snapshot, then each ops batch.
  The client applies ops with `applyImmutable` from `@earendil-works/chord/delta`.
  A prompt message calls `this.harness.submit(...)` with an `operationId`, so a resend does not run twice.
- One conversation per user to start. Pi Durable cannot delete a conversation yet, so "clear chat" waits for Pi support.

### Agentic full-text search

The data is small: hundreds of items. The agent combines a few simple tools and runs several searches itself.
A typical turn: rewrite the question into 2–4 FTS queries (synonyms, genre words, creator names), merge the hits, then open details.

| Tool | replay | Purpose |
|---|---|---|
| `search(query, type?, status?, limit?)` | safe | FTS5 `MATCH` with bm25 rank. Supports prefix (`dune*`), phrase, `OR`. Returns id, type, title, year, snippet. |
| `filter(type?, genre?, creator?, year_from?, year_to?, status?, channel?, sentiment?, sort?, limit?)` | safe | Structured SQL with fixed, parameterized clauses. |
| `list_compact(type?)` | safe | Every item as one short line: `id · type · title · year · genres`. About 30 tokens per item. The model can scan the full list when keyword search misses ("something like Dune"). |
| `get_item(id)` | safe | Full item + every mention: video title, channel, quote, link `youtu.be/<id>?t=<sec>`. |
| `stats(group_by)` | safe | Counts by type, genre, decade, channel, status, sentiment. For "insights" questions. |
| `list_videos(status?)` | safe | Submitted videos with their notes and status. |
| `update_video_notes(video_id, notes)` | safe | Sets the notes. Idempotent. |
| `update_item(id, status?, rating?, note?)` | safe | Sets fields. Idempotent. |
| `discover(id, limit?)` | safe | TMDB `/recommendations` for movies and TV, Open Library subjects for books. Marks which results the user already has. |
| `submit_video(url, notes?)` | unsafe | Calls `submitVideo`. |

Tools run SQL inside this DO only. The model never receives raw SQL access. A user can read only their own data, because each user has a separate DO.

System prompt (Pi registry `preamble` section): answer only from tool results; cite the video and timestamp; say so when nothing matches.

Implementation notes (Phase 4):
- Pi packages pinned at 1.10.0 (`pi-durable`, `pi-ai`, `pi-schema`, `chord`), `agents` pinned at 0.37.1. Roll forward only: a newer Pi can store data an older one cannot read.
- pi-ai 1.10 does not list `gemini-helium`, and agents resolves `google/` ids only for `gemini-<number>…`. `src/worker/chat/model.ts` builds a model object from the Gemini 3.8 Flash entry with Google's model card limits (version 3.0, 1,048,576 in, 65,536 out, thinking) and lists it in a small provider (`reco`), so sessions find it by `{ provider: "reco", modelId: CHAT_MODEL }`. It streams through agents' Cloudflare provider: the binding's fetch to AI Gateway's `google-ai-studio` path, so the gateway's stored key is used and the Worker needs no token for chat.
- Transport changed from the sketch above: the server projects Pi's view into a small `ChatView` (`src/worker/chat/view.ts`) and broadcasts it as `{ type: "chat", chat }` over the agent WebSocket, at most every 80 ms while streaming. The browser does not apply Chord ops, so Pi's formats stay on the server. Client frames: `chat_send { id, text }` (operation id `chat:<id>`, so a resend is one submission), `chat_stop`, `chat_retry`.
- One watch per object, started on connect, on a chat message, and on startup when tabs are connected. It ends with the object.
- Clients cannot change the synced state (`validateStateChange` refuses non-server changes).
- `submit_video` is `replay: "unsafe"`; every other tool is replay-safe. Tool errors are logged as `chat tool error:`.
- Settings: `thinkingLevel: low`, `maxTurns: 12`, `afterFailedRun: withdraw`, 2 model retries.
- Gemini free tier: each tool round is one model request, so a chat turn costs several. The free AI Studio quota runs out fast; the chat shows Google's quota error and a "Try again" button.

---

## 8b. Data tab: browse tables and run read-only SQL

A second tab next to Videos. The chat panel stays beside both tabs. Mockups: the "Reco aggregator: Data tab mockups" design canvas.

- **Tables:** the app tables `videos`, `items`, `mentions` and `lookups`, with row counts and columns (`PRAGMA table_info`). Browse one 100 rows at a time, newest first (`ORDER BY rowid DESC`). Table names come from a fixed list, never from the request. Internal tables (Pi harness, Agents SDK, `runs`, `chat_turns`) are not listed, but SQL can read them: they hold only that user's data and no keys.
- **SQL editor:** a text box (Ctrl+Enter runs), four example queries, results grid, row count and round-trip time (measured in the browser: Workers clocks do not advance during synchronous work), CSV export, and the last 20 queries in `localStorage` per user.
- **Where it runs:** `POST /api/sql` → `UserAgent.runSql` → that user's own SQLite. No user can reach another user's data.
- **Read-only, in two layers** (`src/worker/agent/sql.ts`):
  1. A scanner that skips strings, quoted names and comments accepts one statement starting with `SELECT`, `WITH`, `EXPLAIN` or `VALUES`. It gives a clear early message.
  2. The real guarantee: every query runs inside `ctx.storage.transactionSync` and the callback always throws, so the transaction rolls back. SQLite allows writes after `WITH` (`WITH x AS (…) DELETE …`); such a query passes the scanner, runs, and changes nothing. Tested in the Workers runtime: the delete returned its rows and the count stayed the same.
- **Limits:** queries ≤ 10,000 characters; results stop at 1,000 rows (`truncated`); cells over 500 characters are shortened; blobs show as `<blob N bytes>`.
- **Slow queries:** a Durable Object cannot interrupt a running SQLite statement. A heavy query (for example a large cross join with `COUNT(*)`) runs until the CPU limit stops it. It blocks only that user's own object.
- **CSV:** quoted per RFC 4180; text starting with `= + - @` gets a leading `'` so spreadsheets do not run it as a formula.

## 9. Live progress

The UI shows one status line per video, updated at each workflow step:

`Queued → Reading video info → Checking if it is a recommendation video → Analyzing video → Matching titles (4/12) → Done: 12 items`

- Each step calls `reportProgress` once. The resolve loop reports after each item.
- Cost: one DO RPC per step. No extra infrastructure, because the Agent WebSocket already exists for chat.
- A reconnecting tab gets the current `jobs` state at once.
- The "Analyzing video" step can take minutes. Without progress the user sees no change during that wait.

---

## 10. HTTP API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/me` | Email from the Access JWT |
| POST | `/api/videos` | Submit `{ url, notes? }` |
| GET | `/api/videos` | List videos |
| GET | `/api/videos/:id` | Video + its items |
| PATCH | `/api/videos/:id` | Edit `{ notes }` |
| POST | `/api/videos/:id/reanalyze` | Run again (failed video or new notes) |
| GET | `/api/items?type=&status=&q=` | Browse and search the library |
| PATCH | `/api/items/:id` | Update status, rating, note |
| GET | `/api/catalog/search?type=&q=` | Catalog candidates for the fix-match panel |
| POST | `/api/items/:id/resolve` | Fix an unresolved or wrong match: `{ source, sourceId, type }` or `{ none: true }` |
| DELETE | `/api/data` | Clear all data: videos, items, mentions, search rows, lookup cache; resets the chat. Keeps the daily limit rows. 409 `runs_active` while a video runs |
| GET | `/api/data/tables` | Data tab: app tables with row counts and columns |
| GET | `/api/data/tables/:name?offset=` | Data tab: 100 rows of one app table, newest first, plus `total` |
| POST | `/api/sql` | Data tab: `{ query }` → `{ columns, rows, truncated }`; refused or failed → 400 `{ error, message }` |
| WS | `/agents/me` | Progress state + chat (`chat_send`, `chat_stop`, `chat_retry` → `{ type: "chat", chat }`) |

Each `/api/*` handler calls an RPC method on the caller's `UserAgent`.

---

## 11. Configuration sketch (`wrangler.jsonc`)

```jsonc
{
  "name": "reco-aggregator",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-20",
  "compatibility_flags": ["nodejs_compat"],
  "workers_dev": true,          // protected by one-click Cloudflare Access
  "preview_urls": false,
  "assets": {
    "directory": "./web/dist",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*", "/agents/*"]
  },
  "ai": { "binding": "AI" },
  "workflows": [
    { "name": "video-pipeline", "binding": "VIDEO_PIPELINE", "class_name": "VideoPipeline" }
  ],
  "durable_objects": {
    "bindings": [{ "name": "UserAgent", "class_name": "UserAgent" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["UserAgent"] }],
  "vars": {
    "ACCESS_TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
    "ACCESS_AUD": "<application AUD tag>",
    "CHAT_MODEL": "google/gemini-helium",
    "VIDEO_MODEL": "gemini-helium"
  },
  "observability": { "enabled": true },
  "upload_source_maps": true
}
```

Secrets: `GEMINI_API_KEY` (or BYOK on the gateway), `YOUTUBE_API_KEY`, `TMDB_API_KEY`, `GOOGLE_BOOKS_API_KEY`.
Check exact field names against current docs before the first deploy.

---

## 12. Repository layout

```
reco-aggregator/
  wrangler.jsonc
  src/
    index.ts              # Hono app, Access middleware, routing; exports UserAgent + VideoPipeline
    auth/access.ts        # JWT verify → email
    agent/
      user-agent.ts       # Agent class, SQLite schema, RPC methods, PiHarness setup
      tools/              # one file per chat tool
    pipeline/
      workflow.ts         # VideoPipeline (AgentWorkflow)
      youtube.ts
      gemini.ts           # prompts + JSON schemas
      resolve/            # tmdb.ts, openlibrary.ts, googlebooks.ts, match.ts
  web/                    # React + Vite SPA
```

---

## 13. Build phases

1. **Skeleton**: Worker + Static Assets, Access application, JWT middleware, `UserAgent` with schema, `/api/me`.
2. **Pipeline v1**: submit with notes → Workflow → metadata → Gemini extract (decides and lists) → save raw items. Progress in the UI.
3. **Resolution**: TMDB, Open Library, Google Books, matching, lookup cache, fix-match UI.
4. **Chat**: `PiHarness`, tools, streaming UI.
5. **Hardening**: limits, retry UI, AI Gateway budgets, Vitest with the Workers pool.
   Done: `DAILY_CHAT_LIMIT` (chat_turns table, v4) and `whenBusy: "reject"`; 16 KB API body limit; `no-store` and `nosniff` on API responses; CSP and security headers in `public/_headers`; read-only synced state for clients; Retry on failed videos; gateway rate limit and budget documented as dashboard steps. The Workers Vitest pool needs Vitest 4 (this repo: 5), so Worker-level checks are `scripts/smoke.mjs` against the dev server.

---

## 14. Risks

- **Pi Durable is experimental.** Pin `agents` and the `@earendil-works/*` versions. The storage format upgrade is one-way.
- **50-user cap.** Access blocks the 51st new user. The seat count is account-wide, so other Zero Trust use in the account takes seats too.
- **Email is the DO key.** Email change is not supported. A new email starts an empty library.
- **Gemini reads public videos only.** Private and unlisted videos fail.
- **Gemini cost.** No sharing between users, so each submit is a full run. Controls: low media resolution, a duration cap checked before Gemini, and a per-user daily limit. A video that is not a recommendation video still costs one full video call.
