# Reco aggregator

### Live app: [reco-aggregator.aman-khandelwal1.workers.dev](https://reco-aggregator.aman-khandelwal1.workers.dev)

Sign in with any email address. Cloudflare Access emails you a one-time code.

Paste a YouTube link. Gemini watches the video, decides whether it recommends books, movies or TV shows, and lists them. Each item is matched against TMDB, Open Library and Google Books and saved in your own library. Then you can ask questions about your library in a chat, or explore it with SQL.

Built entirely on Cloudflare: Workers, Durable Objects, Workflows, AI Gateway and Access, with a Pi harness chat agent.

**Contents:** [Try it](#try-it-in-2-minutes) · [Assignment components](#assignment-components) · [How to use](#how-to-use) · [Architecture](#architecture) · [Data model](#data-model) · [Security and limits](#security-and-limits) · [Run it locally](#run-it-locally) · [Tests](#tests) · [Repository layout](#repository-layout) · [Prompt history](#prompt-history) · [More docs](#more-docs)

## Try it in 2 minutes

1. Open the [live app](https://reco-aggregator.aman-khandelwal1.workers.dev) and sign in with your email and the code.
2. Paste a recommendation video into **YouTube link**, for example `https://www.youtube.com/watch?v=RQ2nuEl7sa8` (books), and select **Add video**.
3. Watch the progress under **Run history**: reading video info → analyzing → matching titles → saving. It takes about 30–60 seconds.
4. Open the finished video to see the items, with posters, catalog links, quotes and timestamped YouTube links.
5. Ask the chat: *"Which books are about grief? Cite the videos."*
6. Open the **Data** tab, select the example **Recommended by 2+ videos**, and select **Run**.

## Assignment components

This is my submission for the optional assignment in Cloudflare's Software Engineer posting: an AI-powered application on Cloudflare.

| Required component | How this app provides it |
|---|---|
| **LLM** | Gemini Helium through Cloudflare **AI Gateway**: it watches each video and extracts the recommendations, picks catalog matches when the score is unclear, and powers the chat agent. |
| **Workflow / coordination** | A Cloudflare **Workflow** (`VideoPipeline`) runs each analysis as durable, retried steps: metadata → Gemini extraction → catalog matching → save. One **Durable Object** per user coordinates runs, limits, live progress and the chat. |
| **User input via chat** | A chat panel talks over WebSocket to a **Pi harness** agent in the user's Durable Object. The agent uses ten tools: full-text search, filters, stats, item details with timestamped citations, discovery of similar titles, and updates. Users also submit YouTube links with notes that steer the extraction. |
| **Memory or state** | Each user's **Durable Object SQLite** holds their videos, items, mentions (where and how each video recommended an item), a search index and a catalog cache. The chat history is kept in the same database, and live job progress is synced to every open tab. |

## How to use

### Sign in

Open the app, enter your email, and enter the code that Access sends you. You stay signed in for 24 hours. Each email gets its own private library. **Log out** is in the header.

### Add a video

1. In the **Videos** tab, paste a link into **YouTube link**. Normal, `youtu.be`, mobile, Shorts and live links work. The video must be public and at most 3 hours long.
2. Optional: write **Notes** to steer the extraction, for example *"only books suitable for a 10-year-old"* or *"only the TV shows"*.
3. Select **Add video**.

The video appears under **Run history → Running now** with a spinner and its stage. You can close the tab; the run continues on the server. When it ends, it moves to **Earlier**:

| Status | Meaning |
|---|---|
| **Done: 8 items** (green) | 8 recommendations were found. |
| **Not a recommendation video** (grey) | No book, movie or TV recommendations. Open it to see why. |
| **Failed** (red) | Open it to see the reason, then select **Retry**. |

### Read and fix the results

Select a video to open it. Each item shows its poster, title, year and creator, a catalog link, a short quote, and the moment in the video where it is mentioned (linked to YouTube).

- **Wrong match?** or **Find match**: search the catalog and pick the right entry, or select **None of these: remove the match**. The fix is remembered for other videos.
- **Notes** and **Save notes**, then **Re-analyze** to run the video again with new notes.

### Chat with your library

The chat panel is on the right. Try:

- *"Which books in my library are about grief?"*
- *"What genres do I collect most?"*
- *"Which items did more than one channel recommend?"*
- *"Mark The Goldfinch as want-to-read."*
- *"Suggest shows similar to Severance that I don't have."*

Each tool step shows under the answer (for example *search: grief*), and answers link to the moment in the video. **Stop** ends an answer, **Try again** retries a failed one, and **New chat** clears the conversation without touching your library. The history is kept on the server.

### Explore your data (Data tab)

- **Browse:** select `videos`, `items`, `mentions` or `lookups` to see the columns and rows, 100 at a time.
- **SQL:** select **SQL editor** or an example, write a query, and press **Run** (or Ctrl+Enter). Queries are read-only: one `SELECT`, `WITH`, `EXPLAIN` or `VALUES` statement, up to 1,000 rows. **Export CSV** downloads the result, and **History** keeps your last 20 queries.

```sql
-- Items that two or more videos recommend
SELECT i.title, i.type, COUNT(DISTINCT m.video_id) AS videos,
       GROUP_CONCAT(DISTINCT v.channel) AS channels
FROM items i
JOIN mentions m ON m.item_id = i.id
JOIN videos v ON v.id = m.video_id
GROUP BY i.id HAVING videos >= 2
ORDER BY videos DESC;
```

### Start over

**Clear all data** in the header deletes your videos, items, match fixes and chat. Type `DELETE` to confirm. Daily limits do not reset.

### Limits

50 users · 20 videos and 60 chat messages per user per day · videos up to 3 hours · notes up to 2,000 characters.

The full guide, with troubleshooting, is in [docs/USER_GUIDE.md](docs/USER_GUIDE.md).

## Architecture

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

| Part | Technology | Job |
|---|---|---|
| Login | Cloudflare Access, One-time PIN | Emails a code, keeps the session, signs a JWT. The app has no auth code of its own. |
| Worker | Hono, Workers Static Assets | Serves the SPA, verifies the Access JWT on every API and WebSocket request, routes to the user's Durable Object by email. |
| `UserAgent` | Agents SDK `Agent` (SQLite Durable Object) | One per email: data, workflow runs, daily limits, live progress, chat. |
| `VideoPipeline` | Cloudflare Workflows (`AgentWorkflow`) | Durable, retried steps for each video. |
| Chat agent | Pi harness (`agents/harness/pi`) | Agent loop, tool calls, streaming and history in the user's SQLite. |
| Models | Gemini Helium via AI Gateway | The gateway holds the Google AI Studio key, logs requests and rate-limits them. |

### Video pipeline

```mermaid
sequenceDiagram
  participant B as Browser
  participant D as UserAgent DO
  participant F as VideoPipeline
  participant G as Gemini (AI Gateway)
  participant C as Catalogs

  B->>D: POST /api/videos {url, notes}
  D->>D: check daily limit, save row (queued)
  D->>F: runWorkflow
  F->>F: step "metadata" (YouTube Data API)
  loop each 45-minute part
    F->>G: step "extract-N": video URL + notes → JSON
  end
  par 3 items at a time
    F->>C: step "resolve-N": search, score, maybe a Gemini pick
  end
  F->>D: step "save": items, mentions, search rows
  D-->>B: live progress at every stage (WebSocket)
```

- **One Gemini call decides and extracts.** It returns whether the video recommends anything and, for each item, the type, creator, year, sentiment, timestamp and a short quote. Gemini reads the public video by URL; nothing is downloaded.
- **Matching:** score = 0.6 × title + 0.25 × creator + 0.15 × year. At 0.85 or above the match is accepted; from 0.6 to 0.85 a short Gemini call picks; below 0.6 the item stays unmatched for the user to fix. Results are cached in the user's SQLite.
- **Chat:** messages go over the agent WebSocket to the Pi harness. Its tools run fixed, parameterized SQL on the local database (the model never writes SQL), and the server streams a compact view of the conversation back to every open tab.
- **Data tab:** user SQL runs in the user's own database inside `transactionSync`, and the transaction is always rolled back. A write hidden behind `WITH … DELETE` passes the statement check, runs, and changes nothing.

More detail, including the chat sequence: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Every design decision and its reasons: [docs/DESIGN.md](docs/DESIGN.md).

## Data model

All tables live in each user's own Durable Object SQLite.

```mermaid
erDiagram
  videos ||--o{ mentions : "is mentioned in"
  items  ||--o{ mentions : "recommends"
  items  ||--|| items_fts : "search row"
  items  ||--o{ lookups : "cached match for"

  videos {
    text id PK "YouTube video id"
    text url
    text notes "steer the extraction"
    text title
    text channel
    text status "queued, running, done, not_reco, failed"
    int submitted_at
  }
  items {
    text id PK "catalog id, or raw:... when unmatched"
    text type "book, movie, tv"
    text title
    int year
    text creators
    text genres
    text status "saved, want, done, dropped"
    int rating
  }
  mentions {
    text item_id PK
    text video_id PK
    int timestamp_sec "where in the video"
    text sentiment "recommend, neutral, against"
    text quote "short quote from the video"
  }
  lookups {
    text key PK "type:title:year:creator"
    text item_id
    int pinned "manual fix"
  }
```

`mentions` links videos and items: one item can be recommended by several videos, and one video recommends many items. Each row keeps the timestamp and quote, which lets the chat cite *"recommended at 4:12 in …"*. `items_fts` is an FTS5 index for the chat's search tool. `runs` and `chat_turns` count usage for the daily limits.

## Security and limits

- **Login:** Cloudflare Access One-time PIN. The Worker verifies the JWT signature, issuer, audience and expiry itself and fails closed.
- **Isolation:** each user has a separate Durable Object named by the verified email, so no query can reach another user's data.
- **Read-only SQL:** a forced rollback on every Data tab query.
- **Browser:** Content-Security-Policy, `frame-ancestors 'none'`, `nosniff`, `no-store` on API responses, a safe Markdown subset in the chat, formula-safe CSV.
- **Secrets:** Wrangler secrets for the YouTube, AI Gateway and TMDB keys. The Gemini key is stored on AI Gateway, not in the Worker.
- **Cost:** 50 users (Zero Trust Free seats), 20 video runs and 60 chat messages per user per day, one answer at a time, up to 12 tool rounds per answer, plus the AI Gateway rate limit.

## Run it locally

Requirements: Node.js 24+, a Cloudflare account, and API keys for YouTube Data, Google AI Studio (Gemini) and TMDB.

```sh
npm install
cp .dev.vars.example .dev.vars   # add your keys and DEV_AUTH_EMAIL
npm run dev                       # http://localhost:5173
```

Locally the Worker signs you in as `DEV_AUTH_EMAIL`; this works only on `localhost`. To deploy your own copy, change `account_id`, `AI_GATEWAY_ID`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`, set the secrets, run `npm run deploy`, and turn on Access for the `workers.dev` route. Step-by-step instructions: [docs/DEPLOY.md](docs/DEPLOY.md).

## Tests

```sh
npm test            # 151 unit tests (Vitest; node:sqlite stands in for Durable Object SQLite)
npm run typecheck
npm run smoke       # against `npm run dev`, in the Workers runtime: routes, limits, headers, WebSocket, Data tab
npm run smoke -- --chat --video https://www.youtube.com/watch?v=RQ2nuEl7sa8   # adds paid end-to-end checks
```

## Repository layout

```
src/worker/index.ts        Hono routes and Access middleware
src/worker/auth/           Access JWT verification
src/worker/agent/          UserAgent Durable Object, SQLite schema and store, Data tab SQL
src/worker/pipeline/       VideoPipeline workflow, YouTube, Gemini prompts and schemas
src/worker/resolve/        TMDB, Open Library, Google Books, scoring, Gemini pick
src/worker/chat/           chat model, the ten tools, the chat view
src/web/                   React SPA: Videos, Data tab, chat
scripts/                   smoke test, prompt history export
tests/                     unit tests
docs/                      architecture, design, user guide, deploy guide
```

## Prompt history

The app was built with AI assistance: **Claude Code** running **Claude Opus 5.5**. All my prompts, word for word and in time order, are in [PROMPTS.md](PROMPTS.md). They show the design review, the decisions, each build phase and the fixes. The file was generated by [`scripts/export-prompts.mjs`](scripts/export-prompts.mjs) from the Claude Code transcripts.

## More docs

| Document | Contents |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | The full user guide, with troubleshooting |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The system as built: flows, data model, security, testing |
| [docs/DESIGN.md](docs/DESIGN.md) | The design document: decisions, alternatives and reasons |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Local development, tests and deployment, step by step |
| [PROMPTS.md](PROMPTS.md) | Prompt history |

## Credits

Movie and TV data and images from [TMDB](https://www.themoviedb.org/). This product uses the TMDB API but is not endorsed or certified by TMDB. Book data from [Open Library](https://openlibrary.org/) and Google Books.
