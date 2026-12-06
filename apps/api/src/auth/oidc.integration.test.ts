import "reflect-metadata";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Request, Response } from "express";
import type Redis from "ioredis";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { AuditService } from "../audit/audit.service";
import type { RateLimitService } from "../rate-limit/rate-limit.service";
import type { AppConfig } from "../config";
import { OidcController } from "./oidc.controller";
import { SessionService } from "./session.service";
import * as totpCodes from "./totp";
import { TotpService } from "./totp.service";

const database = process.env.NUDGEON_TEST_PUSH_DATABASE_URL;
it.skipIf(!database)("links a verified existing member through signed OIDC and checks local TOTP before issuing a session", async () => {
  const schema = "oidc_" + randomUUID().replaceAll("-", "");
  const pg = new Pool({ connectionString: database, options: "-c search_path=" + schema });
  const issuer = "https://identity.example.test";
  const callback = "https://console.example.test/api/v1/auth/oidc/callback";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jar: Record<string, string> = {};
  let redirect = "", verifiedEmail = false;
  const res = { cookie: (k: string, v: string) => { jar[k] = v; }, clearCookie: (k: string) => { delete jar[k]; },
    redirect: (url: string) => { redirect = url; } } as unknown as Response;
  const req = { cookies: jar, ip: "127.0.0.1", header: () => undefined, originalUrl: "" } as unknown as Request;
  const cache = new Map<string, string>();
  const redis = { set: (k: string, v: string) => cache.set(k, v), getdel: (k: string) => { const value = cache.get(k); cache.delete(k); return value; } };
  try {
    await pg.query("CREATE SCHEMA " + schema);
    await pg.query(readFileSync(resolve(__dirname, "../../../../db/postgres/schema.sql"), "utf8"));
    const tenant = (await pg.query("INSERT INTO tenants(name) VALUES ('QA') RETURNING id")).rows[0].id;
    const member = (await pg.query("INSERT INTO members(tenant_id,email,status) VALUES ($1,'member@example.test','active') RETURNING id", [tenant])).rows[0].id;
    vi.stubEnv("OIDC_ISSUER", issuer); vi.stubEnv("OIDC_CLIENT_ID", "console");
    vi.stubEnv("OIDC_CLIENT_SECRET", "fixture"); vi.stubEnv("OIDC_REDIRECT_URI", callback);
    vi.stubEnv("NUDGEON_MASTER_KEY", randomBytes(32).toString("base64"));
    const secret = randomBytes(20);
    vi.spyOn(totpCodes, "generateSecret").mockReturnValue(secret);
    const sessions = new SessionService(pg, { sessionTtlHours: 1 } as AppConfig);
    const totp = new TotpService(pg, sessions);
    await totp.startEnrollment(tenant, member, "member@example.test");
    await pg.query("UPDATE members SET totp_enabled_at=now() WHERE id=$1 AND tenant_id=$2", [member, tenant]);
    const controller = new OidcController(pg, redis as unknown as Redis, { check: async () => ({ allowed: true }) } as unknown as RateLimitService,
      sessions, totp, new AuditService(pg));
    let authorization: URL;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.includes("openid-configuration")) return Response.json({ issuer, authorization_endpoint: issuer + "/auth",
        token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys", end_session_endpoint: issuer + "/logout" });
      if (path === "/keys") return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
      if (path !== "/token") throw new Error("Unexpected provider endpoint");
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("redirect_uri")).toBe(callback);
      expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(authorization.searchParams.get("code_challenge"));
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const content = encode({ alg: "RS256", kid: "fixture" }) + "." + encode({ iss: issuer, sub: "subject", aud: "console", iat: now,
        exp: now + 60, nonce: authorization.searchParams.get("nonce"), email: "member@example.test", email_verified: verifiedEmail });
      return Response.json({ token_type: "Bearer", access_token: "fixture", id_token: content + "." + sign("sha256", Buffer.from(content), privateKey).toString("base64url") });
    });
    const login = async () => {
      await controller.start(req, res);
      authorization = new URL(redirect);
      req.originalUrl = "/v1/auth/oidc/callback?code=fixture&state=" + authorization.searchParams.get("state");
      await controller.callback(req, res);
    };
    await login();
    expect(redirect).toContain("sso=failed");
    verifiedEmail = true;
    await login();
    expect(redirect).toContain("sso=totp");
    expect(jar.nudgeon_session).toBeUndefined();
    await controller.secondFactor({ code: totpCodes.totpAt(secret, Date.now()) }, req, res);
    expect((await sessions.resolve(jar.nudgeon_session!))?.memberId).toBe(member);
    expect(await sessions.revoke(jar.nudgeon_session!)).toContain(issuer + "/logout");
    expect((await pg.query("SELECT subject FROM oidc_identities WHERE member_id=$1", [member])).rows).toEqual([{ subject: "subject" }]);
  } finally {
    vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    await pg.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await pg.end();
  }
});
