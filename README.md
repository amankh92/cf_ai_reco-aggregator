# Reco aggregator

Extracts book, movie and TV recommendations from YouTube videos and lets each user chat with their library.
Runs on Cloudflare: one Worker, one `UserAgent` Durable Object per user, Cloudflare Access for login.

Design: [`docs/DESIGN.md`](docs/DESIGN.md).

## Status

Phase 1 (skeleton) is done:

- Worker with Static Assets (React SPA) and Hono routes.
- Access JWT middleware. It fails closed when Access is not configured.
- `UserAgent` Durable Object, named by the user's email, with the SQLite schema.
- `GET /api/me` and the `/agents/me` WebSocket.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars   # set DEV_AUTH_EMAIL
npm run dev
```

Access does not run locally. The Worker uses `DEV_AUTH_EMAIL` only when the request host is `localhost` or `127.0.0.1`.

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

To move to a custom domain later, add a route in `wrangler.jsonc`, protect that hostname with Access, and set `workers_dev` to `false`. No code changes.

## Notes

- `@cloudflare/vite-plugin` is pinned to 1.72.x. Version 2 needs `cloudflare.config.ts` and no longer reads `wrangler.jsonc`.
- `agents` and the `@earendil-works/*` packages (from Phase 4) must stay pinned. Pi Durable is experimental.
