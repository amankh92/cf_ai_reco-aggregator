# Reco aggregator

Paste a YouTube link. Gemini watches the video, decides whether it recommends books, movies or TV shows, and lists them. Each item is matched against TMDB, Open Library and Google Books and saved in your own library. Then you can ask questions about your library in a chat, or explore it with SQL.

Built entirely on Cloudflare: Workers, Durable Objects, Workflows, AI Gateway and Access, with a [Pi harness](https://developers.cloudflare.com/agents/) chat agent.

**Live app:** https://reco-aggregator.aman-khandelwal1.workers.dev. Sign in with any email address and the one-time code Access sends you.

## Assignment components

This is my submission for the optional assignment in Cloudflare's Software Engineer posting: an AI-powered application on Cloudflare.

| Required component | How this app provides it |
|---|---|
| **LLM** | Gemini Helium through Cloudflare **AI Gateway**: it watches each video and extracts the recommendations, picks catalog matches when the score is unclear, and powers the chat agent. |
| **Workflow / coordination** | A Cloudflare **Workflow** (`VideoPipeline`) runs each analysis as durable, retried steps: metadata → Gemini extraction → catalog matching → save. One **Durable Object** per user coordinates runs, limits, live progress and the chat. |
| **User input via chat** | A chat panel talks over WebSocket to a **Pi harness** agent in the user's Durable Object. The agent uses ten tools: full-text search, filters, stats, item details with timestamped citations, discovery of similar titles, and updates. Users also submit YouTube links with notes that steer the extraction. |
| **Memory or state** | Each user's **Durable Object SQLite** holds their videos, items, mentions (where and how each video recommended an item), a search index and a catalog cache. The chat history is kept in the same database, and live job progress is synced to every open tab. |

## Features

- **Email sign-in** with Cloudflare Access One-time PIN. Every user gets a private library.
- **Video analysis** with optional notes ("only books for a 10-year-old"). Videos up to 3 hours are split into parts. Live progress shows each step.
- **Catalog matching** with posters, links and years. Wrong matches can be fixed by hand, and the fix is remembered.
- **Chat** that searches your library, cites the video and the timestamp, updates items, and suggests similar titles. Stop, Try again and New chat.
- **Data tab:** browse your tables and run read-only SQL, with example queries, history and CSV export. Every query runs in a transaction that is always rolled back.
- **Run history** with live status, and **Clear all data** to start over.
- **Cost and safety limits:** 50 users, daily limits per user, a CSP, and verified Access JWTs.

## Documentation

| Document | Contents |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | How to use the app: sign in, add videos, fix matches, chat, Data tab, limits |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The system as built: diagrams, flows, data model, security, testing |
| [docs/DESIGN.md](docs/DESIGN.md) | The design document: every decision, the alternatives and the reasons |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Local development, tests, and deploying your own copy |
| [PROMPTS.md](PROMPTS.md) | My prompt history: the app was built with Claude Code (AI-assisted) |

## Stack

| Layer | Technology |
|---|---|
| Hosting | Cloudflare Workers with Static Assets (`workers.dev`) |
| Login | Cloudflare Access, One-time PIN |
| API | Hono 5 |
| Per-user state | Agents SDK `Agent` (SQLite-backed Durable Object) |
| Pipeline | Cloudflare Workflows (`AgentWorkflow`) |
| Chat agent | Pi harness (`agents/harness/pi`, pi-durable 1.10) |
| Models | Gemini Helium through Cloudflare AI Gateway |
| Catalogs | TMDB, Open Library, Google Books |
| Frontend | React 19, Vite 8, `@cloudflare/vite-plugin` |
| Tests | Vitest (151 unit tests) and an end-to-end smoke script |

## Quick start

```sh
npm install
cp .dev.vars.example .dev.vars   # add your API keys and DEV_AUTH_EMAIL
npm run dev
npm test
```

See [docs/DEPLOY.md](docs/DEPLOY.md) for the keys, the Access setup and deployment.

## Credits

Movie and TV data and images from [TMDB](https://www.themoviedb.org/). This product uses the TMDB API but is not endorsed or certified by TMDB. Book data from [Open Library](https://openlibrary.org/) and Google Books.
