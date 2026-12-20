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

## Cloudflare Access setup (before the first deploy)

1. Add a custom domain route to `wrangler.jsonc` (see the comment there). `workers_dev` and `preview_urls` are off, so the custom domain is the only way in.
2. Zero Trust → Settings → Authentication → add the **One-time PIN** login method.
3. Zero Trust → Access → Applications → add a **self-hosted** application for the custom domain.
   - Policy: Allow, Include "Everyone" (or a list of emails).
   - Login methods: One-time PIN only. Turn on instant auth.
4. Copy the team domain and the application's AUD tag into `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`.
5. Keep the account on the Zero Trust Free plan (50 seats) and leave "User seat expiration" off. That gives a hard limit of 50 users.

Then deploy:

```sh
npm run deploy
```

## Notes

- `@cloudflare/vite-plugin` is pinned to 1.72.x. Version 2 needs `cloudflare.config.ts` and no longer reads `wrangler.jsonc`.
- `agents` and the `@earendil-works/*` packages (from Phase 4) must stay pinned. Pi Durable is experimental.
