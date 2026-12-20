import { getAgentByName } from "agents";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { authenticate } from "./auth/access";
import { UserAgent } from "./agent/user-agent";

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

const userAgent = (env: Env, email: string) => getAgentByName(env.UserAgent, email);

app.get("/api/me", async (c) => {
  const agent = await userAgent(c.env, c.get("email"));
  return c.json(await agent.getProfile());
});

// The only agent route. The instance comes from the JWT, never from the URL,
// so one user cannot reach another user's object.
app.get("/agents/me", async (c) => {
  const agent = await userAgent(c.env, c.get("email"));
  return agent.fetch(c.req.raw);
});

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
app.all("/agents/*", (c) => c.json({ error: "not_found" }, 404));

export default app;
export { UserAgent };
