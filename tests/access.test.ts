import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK, type JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  authenticate,
  normalizeEmail,
  readAccessToken,
  verifyAccessJwt,
  type AccessConfig,
} from "../src/worker/auth/access";

const config: AccessConfig = {
  teamDomain: "https://demo-team.cloudflareaccess.com",
  audience: "aud-tag-123",
};

let privateKey: CryptoKey;
let getKey: JWTVerifyGetKey;
let otherPrivateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
  getKey = createLocalJWKSet({ keys: [jwk] });
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
});

function sign(
  claims: Record<string, unknown>,
  opts: { key?: CryptoKey; issuer?: string; audience?: string; exp?: string | number } = {},
) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.issuer ?? config.teamDomain)
    .setAudience(opts.audience ?? config.audience)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "1h")
    .sign(opts.key ?? privateKey);
}

const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Alice@Example.COM ")).toBe("alice@example.com");
  });
});

describe("readAccessToken", () => {
  it("prefers the Access header", () => {
    const r = req("https://reco.test/api/me", {
      "cf-access-jwt-assertion": "header-token",
      cookie: "CF_Authorization=cookie-token",
    });
    expect(readAccessToken(r)).toBe("header-token");
  });

  it("falls back to the CF_Authorization cookie", () => {
    const r = req("https://reco.test/api/me", { cookie: "a=1; CF_Authorization=abc.def=; b=2" });
    expect(readAccessToken(r)).toBe("abc.def=");
  });

  it("returns null when neither is present", () => {
    expect(readAccessToken(req("https://reco.test/api/me", { cookie: "a=1" }))).toBeNull();
  });
});

describe("verifyAccessJwt", () => {
  it("returns the normalized email for a valid token", async () => {
    const token = await sign({ email: "Bob@Example.com" });
    await expect(verifyAccessJwt(token, config, getKey)).resolves.toBe("bob@example.com");
  });

  it("rejects a wrong audience", async () => {
    const token = await sign({ email: "bob@example.com" }, { audience: "other-app" });
    await expect(verifyAccessJwt(token, config, getKey)).rejects.toThrow();
  });

  it("rejects a wrong issuer", async () => {
    const token = await sign({ email: "bob@example.com" }, { issuer: "https://evil.cloudflareaccess.com" });
    await expect(verifyAccessJwt(token, config, getKey)).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const token = await sign({ email: "bob@example.com" }, { exp: Math.floor(Date.now() / 1000) - 60 });
    await expect(verifyAccessJwt(token, config, getKey)).rejects.toThrow();
  });

  it("rejects a token signed by another key", async () => {
    const token = await sign({ email: "bob@example.com" }, { key: otherPrivateKey });
    await expect(verifyAccessJwt(token, config, getKey)).rejects.toThrow();
  });

  it("rejects a token with no email (service token)", async () => {
    const token = await sign({ common_name: "service-token-id" });
    await expect(verifyAccessJwt(token, config, getKey)).rejects.toThrow(/email/);
  });
});

describe("authenticate", () => {
  it("returns the email for a valid header token", async () => {
    const token = await sign({ email: "carol@example.com" });
    const r = req("https://reco.test/api/me", { "cf-access-jwt-assertion": token });
    await expect(authenticate(r, config, getKey)).resolves.toBe("carol@example.com");
  });

  it("returns null with no token", async () => {
    await expect(authenticate(req("https://reco.test/api/me"), config, getKey)).resolves.toBeNull();
  });

  it("returns null for an invalid token", async () => {
    const r = req("https://reco.test/api/me", { "cf-access-jwt-assertion": "not-a-jwt" });
    await expect(authenticate(r, config, getKey)).resolves.toBeNull();
  });

  it("uses the dev email only on a local host", async () => {
    const dev = { ...config, devEmail: "Dev@Example.com" };
    await expect(authenticate(req("http://localhost:5173/api/me"), dev, getKey)).resolves.toBe("dev@example.com");
    await expect(authenticate(req("http://127.0.0.1:5173/api/me"), dev, getKey)).resolves.toBe("dev@example.com");
    await expect(authenticate(req("https://reco.test/api/me"), dev, getKey)).resolves.toBeNull();
  });

  it("fails closed when Access is not configured", async () => {
    const token = await sign({ email: "carol@example.com" });
    const placeholder: AccessConfig = {
      teamDomain: "https://YOUR-TEAM.cloudflareaccess.com",
      audience: "YOUR-ACCESS-APPLICATION-AUD-TAG",
    };
    const r = req("https://reco.test/api/me", { "cf-access-jwt-assertion": token });
    await expect(authenticate(r, placeholder, getKey)).resolves.toBeNull();
  });
});
