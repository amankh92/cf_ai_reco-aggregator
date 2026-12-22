# Local development and deployment

How to run the app on your machine and deploy your own copy. For what the system does, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Prerequisites

- Node.js 24 or later (the tests use `node:sqlite`), and a Cloudflare account (the Workers Free plan works).
- API keys: a YouTube Data API key, a Google AI Studio key (for Gemini), and a TMDB API Read Access Token. A Google Books key is optional.
- To deploy your own copy, change these values in `wrangler.jsonc` to your own: `account_id`, `AI_GATEWAY_ID`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`.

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
