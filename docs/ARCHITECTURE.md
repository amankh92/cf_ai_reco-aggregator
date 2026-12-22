# Architecture

This document describes the system as built. For every design decision and its reasons, see [DESIGN.md](DESIGN.md). For how to use the app, see [USER_GUIDE.md](USER_GUIDE.md).

## 1. Overview

A user signs in with an email code and pastes a YouTube link. A Workflow sends the video to Gemini, which decides whether the video recommends books, movies or TV shows and lists them. Each item is matched against TMDB, Open Library and Google Books, and stored in that user's own Durable Object. The user can then:

- read the results in the **Videos** tab,
- ask questions in the **chat**, where an agent searches the library with tools,
- browse the tables and run read-only SQL in the **Data** tab.

Everything runs on Cloudflare: one Worker, one Durable Object per user, Workflows, AI Gateway and Cloudflare Access.

```mermaid
flowchart LR
  U[Browser: React SPA] -->|HTTPS + WebSocket| A[Cloudflare Access<br/>One-time PIN]
  A -->|signed JWT| W

  subgraph W[Worker: reco-aggregator]
    H[Hono API<br/>verifies the Access JWT]
    S[Static Assets: the SPA]
  end

  H -->|RPC / WebSocket, by email| D

  subgraph D[UserAgent Durable Object — one per email]
    Q[(SQLite: videos, items,<br/>mentions, search index,<br/>lookup cache, limits)]
    P[Pi harness:<br/>chat agent + history]
    T[Synced state:<br/>live job progress]
  end

  D -->|runWorkflow| F[[VideoPipeline Workflow]]
  F -->|progress + results over RPC| D
  F --> Y[(YouTube Data API)]
  F -->|AI Gateway| G[Gemini Helium]
  F --> C[(TMDB · Open Library ·<br/>Google Books)]
  P -->|AI Gateway, AI binding| G
  P -->|discover tool| C
```

## 2. Assignment components

| Component | Where it is |
|---|---|
| **LLM** | Gemini Helium through Cloudflare AI Gateway, for video analysis ([`pipeline/gemini.ts`](../src/worker/pipeline/gemini.ts)), uncertain catalog matches ([`resolve/pick.ts`](../src/worker/resolve/pick.ts)) and the chat agent ([`chat/model.ts`](../src/worker/chat/model.ts)). |
| **Workflow / coordination** | A Cloudflare Workflow runs the extraction pipeline with retried, durable steps ([`pipeline/workflow.ts`](../src/worker/pipeline/workflow.ts)). One Durable Object per user coordinates runs, limits, progress and chat ([`agent/user-agent.ts`](../src/worker/agent/user-agent.ts)). |
| **User input via chat** | The chat panel ([`web/Chat.tsx`](../src/web/Chat.tsx)) sends messages over the agent WebSocket to a Pi harness agent with ten tools ([`chat/tools.ts`](../src/worker/chat/tools.ts)). Users also submit YouTube links with optional notes. |
| **Memory or state** | Each user's Durable Object SQLite holds their library, and the Pi harness keeps the chat history in the same database. Live progress is Agents SDK state, synced to every open tab. Workflow steps keep their results, so a run resumes after a failure. |

## 3. Components

| Part | Technology | Job |
|---|---|---|
| Login | Cloudflare Access, One-time PIN | Emails a code, keeps the session, signs a JWT. The app has no auth code of its own. |
| Worker | Hono, Workers Static Assets | Serves the SPA. Verifies the Access JWT on every `/api` and `/agents` request ([`auth/access.ts`](../src/worker/auth/access.ts)), then routes to the user's Durable Object by email. |
| `UserAgent` | Agents SDK `Agent` (SQLite-backed Durable Object) | One per email. Holds the user's data, starts workflows, enforces daily limits, broadcasts progress, runs the chat. |
| `VideoPipeline` | Agents SDK `AgentWorkflow` (Cloudflare Workflows) | Metadata → Gemini extraction → catalog matching → save. |
| Chat agent | Pi harness (`agents/harness/pi`, pi-durable 1.10) | The agent loop, tool calls, streaming and history, stored in the user's SQLite. |
| Model access | AI Gateway `reco-aggregator` | Holds the Google AI Studio key (BYOK). Authenticated gateway, logs and rate limits. |
| Catalogs | TMDB, Open Library, Google Books | Canonical titles, years, creators, posters and links. |
| Frontend | React 19, Vite 8, `agents/react` | Videos, Data and chat panels. Live updates over one WebSocket. |

## 4. Flows

### 4.1 Sign-in and routing

1. The browser opens the `workers.dev` URL. Access asks for an email, sends a one-time code, and sets a session cookie.
2. Each request reaches the Worker with a `Cf-Access-Jwt-Assertion` header. The Worker checks the signature against the team's keys, the issuer, the audience (AUD tag) and the expiry. It fails closed: a missing or wrong token gets 401.
3. The email from the token names the Durable Object: `getAgentByName(env.UserAgent, email)`. The browser never chooses an instance; `/agents/me` is mapped on the server.

### 4.2 Video analysis

```mermaid
sequenceDiagram
  participant B as Browser
  participant D as UserAgent DO
  participant F as VideoPipeline
  participant Y as YouTube API
  participant G as Gemini (AI Gateway)
  participant C as Catalogs

  B->>D: POST /api/videos {url, notes}
  D->>D: parse URL, check daily limit, insert row (queued)
  D->>F: runWorkflow
  F->>Y: step "metadata": title, channel, length
  F->>D: step "save-metadata" (status running)
  loop each part (45 min clips, up to 3 h)
    F->>G: step "extract-N": video URL + notes → JSON
  end
  par 3 items at a time
    F->>D: lookup cache?
    F->>C: step "resolve-N": search, score, maybe a Gemini pick
  end
  F->>D: step "save": items, mentions, search rows
  D-->>B: progress at every stage (WebSocket state)
```

- **One Gemini call decides and extracts.** It returns `isReco`, the types found, and each item with its creator, year, sentiment, a timestamp and a short quote. Gemini reads the public YouTube video by URL; the app never downloads it.
- **Notes steer the extraction.** For example, "only books for a 10-year-old" goes into the prompt.
- **Matching:** the score is 0.6 × title + 0.25 × creator + 0.15 × year. At 0.85 or above the match is accepted. From 0.6 to 0.85, a short Gemini call picks from the candidates. Below 0.6 the item stays unmatched, and the user can fix it with "Find match".
- **Lookup cache:** matches are cached for 90 days and misses for 7 days, in the user's own SQLite. A manual fix pins the cache row.
- **Retries:** each step has its own retry and timeout. Catalog failures are not fatal: an item that cannot be matched stays raw.

### 4.3 Chat

```mermaid
sequenceDiagram
  participant B as Browser
  participant D as UserAgent DO
  participant P as Pi harness
  participant G as Gemini (AI Gateway)

  B->>D: WebSocket {type: chat_send, id, text}
  D->>D: daily chat limit, one answer at a time
  D->>P: submit(text, operationId = chat:id)
  loop up to 12 tool rounds
    P->>G: model request with tools
    G-->>P: tool calls / answer tokens
    P->>D: tools run on local SQLite
  end
  P-->>D: view changes (watch)
  D-->>B: {type: chat, chat} (at most every 80 ms while streaming)
```

- **Tools:** `search` (FTS5 with bm25 and snippets), `filter`, `list_compact`, `get_item` (with timestamped YouTube links), `stats`, `list_videos`, `update_item`, `update_video_notes`, `discover` (TMDB recommendations, Open Library subjects) and `submit_video`. Tools run fixed, parameterized SQL. The model never writes SQL.
- **Answers cite sources:** the system prompt tells the agent to answer only from tool results and to cite the video and timestamp.
- **Transport:** the server turns Pi's view into a small `ChatView` object and broadcasts it. The browser does not need Pi's storage format.
- **Controls:** Stop aborts the run, Try again continues a failed run, and New chat resets the Pi session (a new context). The library is not touched.

### 4.4 Data tab

- `GET /api/data/tables` lists `videos`, `items`, `mentions` and `lookups` with row counts and columns. `GET /api/data/tables/:name` returns 100 rows at a time, newest first. Table names come from a fixed list.
- `POST /api/sql` runs the user's query in their own Durable Object, in two layers of protection:
  1. A scanner accepts one statement that starts with `SELECT`, `WITH`, `EXPLAIN` or `VALUES`.
  2. The query runs inside `transactionSync`, and the callback always throws, so the transaction always rolls back. A write hidden behind `WITH` (`WITH x AS (…) DELETE …`) passes the scanner, runs, and changes nothing. This was tested in the Workers runtime.
- Limits: queries up to 10,000 characters, 1,000 result rows, 500 characters per cell.

### 4.5 Clear all data

`DELETE /api/data` deletes videos, items, mentions, search rows and the lookup cache, clears the progress state and resets the chat. The daily limit rows stay, so clearing does not reset the limits. It is refused while a video is running, so a late workflow step cannot write into the emptied library.

## 5. Data model

All tables are in the user's own Durable Object SQLite ([`agent/schema.ts`](../src/worker/agent/schema.ts), migrated on start).

```mermaid
erDiagram
  videos ||--o{ mentions : "is mentioned in"
  items  ||--o{ mentions : "recommends"
  items  ||--|| items_fts : "search row"
  items  ||--o{ lookups : "cached match for"

  videos {
    text id PK "YouTube video id"
    text url
    text notes "user's notes, steer extraction"
    text title
    text channel
    int duration_sec
    text status "queued, running, done, not_reco, failed"
    int is_reco
    text domains "book, movie, tv"
    text workflow_id
    int submitted_at
  }
  items {
    text id PK "catalog id, or raw:… when unmatched"
    text type "book, movie, tv"
    text title
    int year
    text creators
    text genres
    text image_url
    int resolved
    text status "user's status"
    int rating
    text note
  }
  mentions {
    text item_id PK
    text video_id PK
    int timestamp_sec "where in the video"
    int rank
    text sentiment "recommend, neutral, against"
    text quote "short quote from the video"
  }
  lookups {
    text key PK "type:title:year:creator"
    text item_id
    text payload
    int created_at
    int pinned "manual fix"
  }
```

- **`mentions` links videos and items.** One item can be recommended by several videos, and one video recommends many items. The pipeline writes one row per item per video, with the timestamp and quote Gemini found. This is what lets the chat cite "recommended at 4:12 in …" and the Data tab find "items recommended by 2 or more videos".
- **`items_fts`** is an FTS5 index over title, creators, genres, synopsis and the context from mentions and video notes.
- **`runs`** and **`chat_turns`** count work for the daily limits. The Pi harness and the Agents SDK keep their own tables in the same database.

## 6. Security

- **Login:** Cloudflare Access with One-time PIN. The Worker verifies the JWT itself and fails closed. `DEV_AUTH_EMAIL` works only when the request host is `localhost`.
- **Isolation:** each user has a separate Durable Object, named by the verified email. No query can reach another user's data. Other `/agents/*` paths return 404.
- **Read-only SQL:** a forced rollback on every query (section 4.4).
- **Inputs:** a 16 KB body limit on the API, notes up to 2,000 characters, chat messages up to 4,000 characters, YouTube ids and catalog ids checked by pattern.
- **Browser:** a Content-Security-Policy (scripts only from the site, images only from the catalogs), `frame-ancestors 'none'`, `nosniff`, and `no-store` on API responses. The chat renders a safe Markdown subset with `https` links only. CSV export guards against spreadsheet formulas.
- **Secrets:** `YOUTUBE_API_KEY`, `AI_GATEWAY_TOKEN` and `TMDB_API_KEY` are Wrangler secrets. The Gemini key is stored on AI Gateway, not in the Worker. Clients cannot write the synced state.

## 7. Limits and cost controls

| Control | Value |
|---|---|
| Users | 50 (Zero Trust Free seats; Access blocks the 51st) |
| Video runs per user per day | 20 (`DAILY_RUN_LIMIT`) |
| Chat messages per user per day | 60 (`DAILY_CHAT_LIMIT`), one answer at a time, up to 12 tool rounds |
| Video length | up to 3 hours (`MAX_VIDEO_SECONDS`), split into 45-minute parts (`CLIP_SECONDS`) |
| Gateway | AI Gateway rate limit and logs, set in the dashboard |

## 8. Repository layout

```
src/
  worker/
    index.ts            Hono routes, Access middleware; exports UserAgent and VideoPipeline
    auth/access.ts      Access JWT verification
    agent/
      user-agent.ts     the Durable Object: RPC, WebSocket chat, limits, Pi harness
      schema.ts         SQLite migrations
      store.ts          SQL for videos, items, mentions, lookups, limits
      library.ts        read queries for the chat tools
      sql.ts            Data tab: read-only check, rolled-back runner, table browser
    pipeline/           VideoPipeline workflow, YouTube, Gemini prompts and schemas
    resolve/            TMDB, Open Library, Google Books, scoring, Gemini pick
    chat/               chat model, tools, and the ChatView projection
  web/                  React SPA: Videos, Data tab, chat, dialogs
  shared/types.ts       types shared by the Worker and the SPA
public/_headers         security headers for the SPA
scripts/smoke.mjs       end-to-end checks against a running dev server
tests/                  unit tests (Vitest, node:sqlite in place of DO SQLite)
docs/                   design, architecture, user guide, deploy guide
```

## 9. Testing

- **Unit tests:** `npm test` runs 151 tests: Access JWT checks, YouTube parsing, Gemini schemas, matching and scoring, the store (with `node:sqlite` in place of Durable Object SQLite), the chat tools and view, and the read-only SQL scanner and rollback.
- **Smoke test:** `npm run smoke` runs against the dev server, in the real Workers runtime: routes, input checks, limits, headers, the WebSocket and the Data tab (including the rollback of a hidden write). `--chat` and `--video <url>` add paid end-to-end checks.
- The Workers Vitest pool supports Vitest 4 only, and this repo uses Vitest 5, so the Worker-level checks are in the smoke script.

## 10. Known limits

- Gemini reads public videos only. Private and unlisted videos fail.
- Changing your email starts an empty library, because the email names the Durable Object.
- A very heavy SQL query runs until the CPU limit stops it. It slows down only that user's own object.
- Pi Durable is experimental, so its packages and `agents` are pinned. Its storage format upgrades one way.
