import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { Request, Response } from "express";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { AppSettingsController } from "../apps/app-settings.controller";
import { AuditService } from "../audit/audit.service";
import { loadConfig } from "../config";
import type { RateLimitService } from "../rate-limit/rate-limit.service";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { BootstrapService } from "./bootstrap.service";
import { SessionService } from "./session.service";
import type { SessionRequest } from "./session.guard";
import { TotpService } from "./totp.service";

const url = process.env.NUDGEON_AUDIT_TEST_DATABASE_URL;
describe.skipIf(!url)("single-tenant console audit history", () => {
  it("records setup once, password failures, sign-in, settings update and sign-out", async () => {
    const schema = "audit_test_" + randomUUID().replaceAll("-", "");
    const pg = new Pool({ connectionString: url, options: "-c search_path=" + schema });
    try {
      await pg.query("CREATE SCHEMA " + schema);
      for (const file of ["schema.sql", "upgrades/0008_installation.sql"]) {
        await pg.query(readFileSync(resolve(__dirname, "../../../../db/postgres", file), "utf8"));
      }
      const config = loadConfig({ DATABASE_URL: url, REDIS_URL: "unused", CLICKHOUSE_URL: "unused",
        MODE: "single_tenant", NUDGEON_SETUP_TOKEN: randomUUID() });
      const audit = new AuditService(pg);
      const service = new AuthService(pg, config, audit);
      const bootstrap = new BootstrapService(pg, config, service);
      const sessions = new SessionService(pg, config);
      const check = vi.fn().mockResolvedValue({ allowed: true });
      const auth = new AuthController(service, sessions, new TotpService(pg, sessions), audit, { check, firstBlockedInWindow: vi.fn().mockResolvedValue(true) } as unknown as RateLimitService);
      await bootstrap.ensureInstallation();
      const { cookie } = await bootstrap.claim(config.setupToken!);
      const owner = { name: "Owner", email: "owner@example.test", password: randomUUID() };
      const input = { workspaceName: "Test", appName: "Test", owner };
      const idempotencyKey = randomUUID();
      const { result } = await bootstrap.setup(cookie, idempotencyKey, input);
      expect((await bootstrap.setup(cookie, idempotencyKey, input)).replayed).toBe(true);
      const req = { ip: "127.0.0.1", header: () => undefined, cookies: {} } as unknown as Request;
      const res = { cookie: vi.fn(), clearCookie: vi.fn(), setHeader: vi.fn() };
      const login = (email: string, password: string) => auth.login({ email, password }, req, res as unknown as Response);
      for (const email of [owner.email, "unknown@example.test"]) await expect(login(email, "invalid")).rejects.toThrow();
      check.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30, layer: "email" });
      await expect(login(owner.email, owner.password)).rejects.toMatchObject({ status: 429 });
      expect(res.setHeader).toHaveBeenCalledWith("Retry-After", 30);
      expect(JSON.stringify(check.mock.calls)).not.toContain(owner.email);
      await login(owner.email, owner.password);
      const token = res.cookie.mock.calls[0]![1];
      req.cookies.nudgeon_session = token;
      const member = await sessions.resolve(token);
      const settings = new AppSettingsController(pg, audit);
      const scoped = Object.assign(req, { member: member! }) as SessionRequest;
      const form = await settings.get(result.app_id, scoped);
      await settings.update(result.app_id, { ...form, quiet_hours: { ...form.quiet_hours, enabled: true } }, scoped);
      await auth.logout(req, res as unknown as Response);
      const { rows } = await pg.query("SELECT action, detail, actor_email FROM audit_logs WHERE tenant_id=$1 ORDER BY created_at", [result.tenant_id]);
      expect(rows.map(row => row.action)).toEqual(["installation.complete", "auth.login_failed", "auth.login_failed",
        "auth.rate_limited", "auth.login", "app.settings_update", "auth.logout"]);
      expect(JSON.stringify(rows)).not.toContain(owner.password);
      expect(JSON.stringify(rows)).not.toContain(token);
      expect(JSON.stringify(rows)).not.toContain("unknown@example.test");
    } finally {
      try { await pg.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
      finally { await pg.end(); }
    }
  });
});
