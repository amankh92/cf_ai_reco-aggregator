# Reco aggregator

Extracts book, movie and TV recommendations from YouTube videos and lets each user chat with their library.
Runs on Cloudflare: one Worker, one `UserAgent` Durable Object per user, Cloudflare Access for login.

Design: [`docs/DESIGN.md`](docs/DESIGN.md).

## Status

- **Phase 1 (skeleton):** Worker with Static Assets and Hono routes, Access JWT middleware (fails closed), `UserAgent` Durable Object per email with SQLite schema, `/agents/me` WebSocket.
- **Phase 2 (pipeline):** submit a YouTube link with optional notes → `VideoPipeline` Workflow → YouTube metadata → one Gemini Helium call that decides and extracts → results saved in the user's SQLite. Live progress over the agent WebSocket. Notes editing and re-analyze. Daily run limit.
- **Phase 3 (catalog matching):** each extracted item is matched against TMDB (movies, TV), Open Library and Google Books (books), with a lookup cache in the user's SQLite and a short Gemini pick for unclear scores. Posters, catalog links, "Find match" / "Wrong match?" to fix a match by hand, TMDB attribution.
- **Phase 4 (chat agent):** a Pi harness (`agents/harness/pi`, pi-durable 1.10) inside each user's `UserAgent`, on the same SQLite. Gemini Helium through AI Gateway with the binding (the gateway holds the key). Ten tools for agentic full-text search, filters, stats, details with timestamped citations, discover (TMDB, Open Library), and updates. Chat panel over the agent WebSocket with streaming, tool steps, Stop and Try again.
- Next: Phase 5 (hardening).

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # set DEV_AUTH_EMAIL
npm run dev
```

Access does not run locally. The Worker uses `DEV_AUTH_EMAIL` only when the request host is `localhost` or `127.0.0.1`.

Put `YOUTUBE_API_KEY` and `GEMINI_API_KEY` in `.dev.vars` to run the pipeline. With `AI_GATEWAY_ID` empty, the Worker calls the Gemini API directly.

The `AI` binding always runs remotely, even in `npm run dev`, so Wrangler needs one Cloudflare account. If you are logged in to more than one, set `account_id` in `wrangler.jsonc` or export `CLOUDFLARE_ACCOUNT_ID`.

Checks:

```sh
npm test           # unit tests (Node)
npm run typecheck  # generates worker-configuration.d.ts, then runs tsc
npm run build
```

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
4. Zero Trust → Settings → Authentication → add the **One-time PIN** login method.
5. On the Worker, open **Manage Cloudflare Access**:
   - Policy: Allow, Include "Everyone" (or a list of emails). The default may allow only your Cloudflare account emails.
   - Login methods: One-time PIN only. Turn on instant auth.
6. Keep the account on the Zero Trust Free plan (50 seats) and leave "User seat expiration" off. That gives a hard limit of 50 users.
7. Pipeline:
   - Create an AI Gateway (AI → AI Gateway) and put its name in `AI_GATEWAY_ID`. Store the Gemini key on the gateway (BYOK), or set it as a secret.
   - `npx wrangler secret put YOUTUBE_API_KEY`
   - `npx wrangler secret put GEMINI_API_KEY` (skip with BYOK on the gateway)
   - `npx wrangler secret put AI_GATEWAY_TOKEN` (only if the gateway has authentication on)

To move to a custom domain later, add a route in `wrangler.jsonc`, protect that hostname with Access, and set `workers_dev` to `false`. No code changes.

## Notes

- `@cloudflare/vite-plugin` is pinned to 1.72.x. Version 2 needs `cloudflare.config.ts` and no longer reads `wrangler.jsonc`.
- `agents` and the `@earendil-works/*` packages (from Phase 4) must stay pinned. Pi Durable is experimental.
