import { getAgentByName } from "agents";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { VideoActionError } from "../shared/types";
import { authenticate } from "./auth/access";
import { UserAgent, type ActionResult } from "./agent/user-agent";
import { VideoPipeline } from "./pipeline/workflow";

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

app.use("/api/*", requireUser);
app.use("/agents/*", requireUser);

const userAgent = (c: Context<AppEnv>) => getAgentByName(c.env.UserAgent, c.get("email"));

const STATUS: Record<VideoActionError, 400 | 404 | 409 | 429> = {
  invalid_url: 400,
  notes_too_long: 400,
  not_found: 404,
  busy: 409,
  daily_limit: 429,
};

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

// The only agent route. The instance comes from the JWT, never from the URL,
// so one user cannot reach another user's object.
app.get("/agents/me", async (c) => (await userAgent(c)).fetch(c.req.raw));

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/agents/*", (c) => c.json({ error: "not_found" }, 404));

export default app;
export { UserAgent, VideoPipeline };
