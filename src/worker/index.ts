import { getAgentByName } from "agents";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Context, MiddlewareHandler } from "hono";
import type { ItemType, SqlError, SqlResponse, VideoActionError } from "../shared/types";
import { authenticate } from "./auth/access";
import { UserAgent, type ActionResult } from "./agent/user-agent";
import { VideoPipeline } from "./pipeline/workflow";
import { fetchCatalogItem, parseCatalogRef, searchCatalog, type CatalogDeps } from "./resolve/resolver";

type AppEnv = { Bindings: Env; Variables: { email: string } };

const app = new Hono<AppEnv>();

/** Every /api and /agents request must carry a valid Access JWT. */
const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const email = await authenticate(c.req.raw, {
    teamDomain: c.env.ACCESS_TEAM_DOMAIN,
    audience: c.env.ACCESS_AUD,
    // Dev-only, from .dev.vars. It is not in wrangler.jsonc, so it can be absent.
    devEmail: (c.env as Env & { DEV_AUTH_EMAIL?: string }).DEV_AUTH_EMAIL,
  });
  if (!email) return c.json({ error: "unauthorized" }, 401);
  c.set("email", email);
  await next();
};

// API responses are per user: never cache them, never sniff them.
app.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});
// Every API body is a small JSON object (notes are at most 2000 characters).
app.use("/api/*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }));
app.use("/api/*", requireUser);
app.use("/agents/*", requireUser);

const userAgent = (c: Context<AppEnv>) => getAgentByName(c.env.UserAgent, c.get("email"));

const STATUS: Record<VideoActionError, 400 | 404 | 409 | 429 | 502> = {
  invalid_url: 400,
  notes_too_long: 400,
  invalid_match: 400,
  not_found: 404,
  busy: 409,
  runs_active: 409,
  daily_limit: 429,
  catalog_unavailable: 502,
};

const catalogDeps = (env: Env): CatalogDeps => {
  const secrets = env as Env & { TMDB_API_KEY?: string; GOOGLE_BOOKS_API_KEY?: string };
  return { tmdbKey: secrets.TMDB_API_KEY || undefined, googleBooksKey: secrets.GOOGLE_BOOKS_API_KEY || undefined };
};

const ITEM_TYPES = new Set<string>(["book", "movie", "tv"]);

const SQL_STATUS: Record<SqlError, 400 | 404> = {
  empty: 400,
  too_long: 400,
  multiple: 400,
  read_only: 400,
  sql_error: 400,
  unknown_table: 404,
};

function sqlReply(c: Context<AppEnv>, response: SqlResponse) {
  return response.ok
    ? c.json(response.result)
    : c.json({ error: response.error, message: response.message }, SQL_STATUS[response.error]);
}

function reply<T>(c: Context<AppEnv>, result: ActionResult<T>, okStatus: 200 | 202 = 200) {
  return result.ok ? c.json(result.value, okStatus) : c.json({ error: result.error }, STATUS[result.error]);
}

async function readJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

app.get("/api/me", async (c) => c.json(await (await userAgent(c)).getProfile()));

app.get("/api/videos", async (c) => c.json(await (await userAgent(c)).listVideos()));

// Delete the whole library and the chat. The daily limits stay.
app.delete("/api/data", async (c) => reply(c, await (await userAgent(c)).clearAllData()));

// Data tab: the app tables, one page of a table, and read-only SQL on the user's own database.
app.get("/api/data/tables", async (c) => c.json(await (await userAgent(c)).dataTables()));

app.get("/api/data/tables/:name", async (c) =>
  sqlReply(c, await (await userAgent(c)).browseData(c.req.param("name"), c.req.query("offset"))),
);

app.post("/api/sql", async (c) => {
  const body = await readJson(c);
  return sqlReply(c, await (await userAgent(c)).runSql(body.query));
});

app.post("/api/videos", async (c) => {
  const body = await readJson(c);
  return reply(c, await (await userAgent(c)).submitVideo(body.url, body.notes), 202);
});

app.get("/api/videos/:id", async (c) => {
  const detail = await (await userAgent(c)).getVideoDetail(c.req.param("id"));
  return detail ? c.json(detail) : c.json({ error: "not_found" }, 404);
});

app.patch("/api/videos/:id", async (c) => {
  const body = await readJson(c);
  return reply(c, await (await userAgent(c)).updateVideoNotes(c.req.param("id"), body.notes));
});

app.post("/api/videos/:id/reanalyze", async (c) => {
  return reply(c, await (await userAgent(c)).reanalyzeVideo(c.req.param("id")), 202);
});

// Catalog search for the fix-match panel.
app.get("/api/catalog/search", async (c) => {
  const type = c.req.query("type") ?? "";
  const q = (c.req.query("q") ?? "").trim();
  if (!ITEM_TYPES.has(type) || q.length === 0 || q.length > 200) return c.json({ error: "invalid_match" }, 400);
  try {
    return c.json(await searchCatalog(type as ItemType, q, catalogDeps(c.env)));
  } catch (err) {
    console.warn("catalog search failed", err instanceof Error ? err.message : err);
    return c.json({ error: "catalog_unavailable" }, 502);
  }
});

// Fix match: { source, sourceId, type } picks a catalog entry; { none: true } unmatches.
app.post("/api/items/:id/resolve", async (c) => {
  const body = await readJson(c);
  const agent = await userAgent(c);
  const itemId = c.req.param("id");
  if (body.none === true) return reply(c, await agent.relinkItem(itemId, null));
  const ref = parseCatalogRef(body);
  if (!ref) return c.json({ error: "invalid_match" }, 400);
  let target;
  try {
    target = await fetchCatalogItem(ref, catalogDeps(c.env));
  } catch (err) {
    console.warn("catalog fetch failed", err instanceof Error ? err.message : err);
    return c.json({ error: "catalog_unavailable" }, 502);
  }
  if (!target) return c.json({ error: "invalid_match" }, 400);
  return reply(c, await agent.relinkItem(itemId, target));
});

// The only agent route. The instance comes from the JWT, never from the URL,
// so one user cannot reach another user's object.
app.get("/agents/me", async (c) => (await userAgent(c)).fetch(c.req.raw));

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/agents/*", (c) => c.json({ error: "not_found" }, 404));

export default app;
export { UserAgent, VideoPipeline };
