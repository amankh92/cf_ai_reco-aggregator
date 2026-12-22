# Reco aggregator

Extracts book, movie and TV recommendations from YouTube videos and lets each user chat with their library.
Runs on Cloudflare: one Worker, one `UserAgent` Durable Object per user, Cloudflare Access for login.

Design: [`docs/DESIGN.md`](docs/DESIGN.md).

## Status

- **Phase 1 (skeleton):** Worker with Static Assets and Hono routes, Access JWT middleware (fails closed), `UserAgent` Durable Object per email with SQLite schema, `/agents/me` WebSocket.
- **Phase 2 (pipeline):** submit a YouTube link with optional notes → `VideoPipeline` Workflow → YouTube metadata → one Gemini Helium call that decides and extracts → results saved in the user's SQLite. Live progress over the agent WebSocket. Notes editing and re-analyze. Daily run limit.
- **Phase 3 (catalog matching):** each extracted item is matched against TMDB (movies, TV), Open Library and Google Books (books), with a lookup cache in the user's SQLite and a short Gemini pick for unclear scores. Posters, catalog links, "Find match" / "Wrong match?" to fix a match by hand, TMDB attribution.
- **Phase 4 (chat agent):** a Pi harness (`agents/harness/pi`, pi-durable 1.10) inside each user's `UserAgent`, on the same SQLite. Gemini Helium through AI Gateway with the binding (the gateway holds the key). Ten tools for agentic full-text search, filters, stats, details with timestamped citations, discover (TMDB, Open Library), and updates. Chat panel over the agent WebSocket with streaming, tool steps, Stop and Try again.
- **Phase 5 (hardening):** daily chat limit (`DAILY_CHAT_LIMIT`) and one answer at a time, 16 KB API body limit, `no-store`/`nosniff` on API responses, CSP and security headers on the SPA (`public/_headers`), clients cannot write the synced state, Retry on failed videos, `npm run smoke`.
- **Data tab:** browse the app tables and run read-only SQL on your own database. One statement, always inside a rolled-back transaction, up to 1,000 rows, CSV export, example queries and history.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # set DEV_AUTH_EMAIL
npm run dev
```

Access does not run locally. The Worker uses `DEV_AUTH_EMAIL` only when the request host is `localhost` or `127.0.0.1`.

Put `YOUTUBE_API_KEY` in `.dev.vars`, plus either `AI_GATEWAY_TOKEN` (the gateway holds the Gemini key, BYOK) or `GEMINI_API_KEY` (with `AI_GATEWAY_ID` empty, the pipeline calls the Gemini API directly). `TMDB_API_KEY` (the API Read Access Token) matches movies and TV; `GOOGLE_BOOKS_API_KEY` is optional. The chat always goes through the AI Gateway in `AI_GATEWAY_ID`, using the key stored there.

The `AI` binding always runs remotely, even in `npm run dev`, so Wrangler needs one Cloudflare account. If you are logged in to more than one, set `account_id` in `wrangler.jsonc` or export `CLOUDFLARE_ACCOUNT_ID`.

Once Access protects the `workers.dev` URL, that remote binding must pass Access too, or `npm run dev` fails with "no Access Service Token credentials were found". Create an Access service token, add a Service Auth policy for it to the Worker's Access app, and put its credentials in a git-ignored `.env` (the dev server reads it):

```sh
CLOUDFLARE_ACCESS_CLIENT_ID=...
CLOUDFLARE_ACCESS_CLIENT_SECRET=...
```

The token gets past Access without a login, so keep it out of git and rotate it if it leaks.

Checks:

```sh
npm test           # unit tests (Node)
npm run typecheck  # generates worker-configuration.d.ts, then runs tsc
npm run build
npm run smoke      # against a running `npm run dev`: routes, limits, headers, WebSocket. No cost.
npm run smoke -- --catalog --chat --video https://www.youtube.com/watch?v=RQ2nuEl7sa8   # adds paid end-to-end checks
```

The Workers Vitest pool (`@cloudflare/vitest-pool-workers`) supports Vitest 4 only, and this repo uses Vitest 5, so the Worker-level checks live in `scripts/smoke.mjs` instead.

## Deploy and Cloudflare Access setup

The app runs on its `workers.dev` URL, protected by Cloudflare Access. No custom domain is needed.

1. Deploy once:
   ```sh
   npm run deploy
   ```
   The URL is live now, but the Access values in `wrangler.jsonc` are placeholders.
   The Worker rejects every `/api` and `/agents` request with 401 until step 3. Only the empty SPA page loads.
2. Dashboard → Workers & Pages → `reco-aggregator` → Settings → Domains & Routes → **Enable Cloudflare Access** on the `workers.dev` route.
3. Copy the AUD tag and the team domain from the pop-up into `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc`. Deploy again.
   No pop-up? Set up Zero Trust first (dashboard → Zero Trust: pick a team name and the Free plan). If you cannot find the values, the Access login redirect for your URL holds both: the host is the team domain, and the `kid` parameter is the AUD tag.
4. Zero Trust → Integrations → Identity providers → **Add new identity provider** → **One-time PIN**. New accounts do not have it by default.
5. Zero Trust → Access controls → Applications → the Worker's app → **Edit**:
   - Access policy: Allow, Include **Emails** (a list) or **Everyone**. Access emails a PIN only to addresses the policy allows.
   - Identity providers: One-time PIN only. **Apply instant authentication** is optional (it needs exactly one provider).
6. Keep the account on the Zero Trust Free plan (50 seats) and leave "User seat expiration" off. That gives a hard limit of 50 users.
7. Pipeline and chat:
   - Create an AI Gateway (AI → AI Gateway) and put its id in `AI_GATEWAY_ID`. Store the Google AI Studio key on the gateway (BYOK) and turn on Authenticated Gateway.
   - `npx wrangler secret put YOUTUBE_API_KEY`
   - `npx wrangler secret put AI_GATEWAY_TOKEN` (the pipeline calls the gateway URL; the chat uses the binding and needs no token)
   - `npx wrangler secret put TMDB_API_KEY` (API Read Access Token)
   - `npx wrangler secret put GOOGLE_BOOKS_API_KEY` (optional; avoids Google Books 429s)
8. Cost limits on the AI Gateway (dashboard → AI → AI Gateway → your gateway → Settings):
   - **Rate limiting:** for example 60 requests per minute, sliding. It caps every user together, chat and pipeline.
   - **Spend limit / budget**, if your plan offers it: a monthly cap with an alert.
   - Leave caching off: video requests differ per user (notes), and chat requests never repeat.
   - Per user, the app limits video runs (`DAILY_RUN_LIMIT`, 20) and chat messages (`DAILY_CHAT_LIMIT`, 60) per day. One chat message can make up to 12 model requests (`maxTurns`).
   - Google's own quota still applies: the free AI Studio tier runs out quickly with the chat. Turn on billing for the key's project for real use.

To move to a custom domain later, add a route in `wrangler.jsonc`, protect that hostname with Access, and set `workers_dev` to `false`. No code changes.

## Notes

- `@cloudflare/vite-plugin` is pinned to 1.72.x. Version 2 needs `cloudflare.config.ts` and no longer reads `wrangler.jsonc`.
- `agents` and the `@earendil-works/*` packages (from Phase 4) must stay pinned. Pi Durable is experimental.
