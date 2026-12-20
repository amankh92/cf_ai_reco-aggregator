import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

/** Settings the auth check needs. In the Worker they come from `env`. */
export interface AccessConfig {
  /** For example `https://my-team.cloudflareaccess.com`. No trailing slash. */
  teamDomain: string;
  /** The Access application's AUD tag. */
  audience: string;
  /** Dev-only email. Used only when the request host is local. */
  devEmail?: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Lowercase and trim, so one person always maps to one Durable Object. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Access sends the JWT in a header. The cookie is the fallback (same token). */
export function readAccessToken(request: Request): string | null {
  const header = request.headers.get("cf-access-jwt-assertion");
  if (header) return header;
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === "CF_Authorization" && rest.length > 0) return rest.join("=");
  }
  return null;
}

/** Verify signature, issuer, audience and expiry. Return the normalized email. */
export async function verifyAccessJwt(
  token: string,
  config: Pick<AccessConfig, "teamDomain" | "audience">,
  getKey: JWTVerifyGetKey,
): Promise<string> {
  const { payload } = await jwtVerify(token, getKey, {
    issuer: config.teamDomain,
    audience: config.audience,
    algorithms: ["RS256"],
  });
  // Service-token JWTs have no email. This app serves people only.
  if (typeof payload.email !== "string" || payload.email.trim() === "") {
    throw new Error("Access token has no email claim");
  }
  return normalizeEmail(payload.email);
}

// The key set is per team domain, and jose caches fetched keys inside it.
// Reuse across requests in one isolate is safe: it holds only public keys.
const keySets = new Map<string, JWTVerifyGetKey>();

export function accessKeySet(teamDomain: string): JWTVerifyGetKey {
  let keySet = keySets.get(teamDomain);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    keySets.set(teamDomain, keySet);
  }
  return keySet;
}

function isConfigured(config: AccessConfig): boolean {
  return (
    config.teamDomain.startsWith("https://") &&
    !config.teamDomain.includes("YOUR-TEAM") &&
    config.audience !== "" &&
    !config.audience.startsWith("YOUR-")
  );
}

/**
 * Return the caller's email, or null when the request is not authenticated.
 * Fails closed: an unconfigured Access setup rejects every request.
 */
export async function authenticate(
  request: Request,
  config: AccessConfig,
  getKey?: JWTVerifyGetKey,
): Promise<string | null> {
  const host = new URL(request.url).hostname;
  if (config.devEmail && LOCAL_HOSTS.has(host)) {
    return normalizeEmail(config.devEmail);
  }
  if (!isConfigured(config)) return null;

  const token = readAccessToken(request);
  if (!token) return null;
  try {
    return await verifyAccessJwt(token, config, getKey ?? accessKeySet(config.teamDomain));
  } catch {
    return null;
  }
}
