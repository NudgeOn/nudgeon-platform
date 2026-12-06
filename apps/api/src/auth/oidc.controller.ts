import { Body, Controller, Delete, Get, HttpException, Inject, NotFoundException, Post, Req, Res, UnauthorizedException, UseGuards } from "@nestjs/common";
import * as oidc from "openid-client";
import type Redis from "ioredis";
import type { Request, Response } from "express";
import { oidcEnabled } from "./oidc-config";
import type { Pool } from "pg";
import { z } from "zod";
import { PG, REDIS } from "../infra/infra.module";
import { RateLimitService } from "../rate-limit/rate-limit.service";
import { AuditService } from "../audit/audit.service";
import { SessionGuard, type SessionRequest } from "./session.guard";
import { SessionService } from "./session.service";
import { TotpService } from "./totp.service";

const cookie = { httpOnly: true, secure: true, sameSite: "lax" as const, path: "/" };
const flowCookie = "__Host-nudgeon_oidc";
type Principal = { issuer: string; subject: string; email?: string; logoutUrl?: string };

@Controller("v1/auth/oidc")
export class OidcController {
  private configuration?: Promise<oidc.Configuration>;
  constructor(@Inject(PG) private readonly pg: Pool, @Inject(REDIS) private readonly redis: Redis,
    private readonly limits: RateLimitService, private readonly sessions: SessionService,
    private readonly totp: TotpService, private readonly audit: AuditService) {}

  @Get("status")
  status() {
    return { enabled: oidcEnabled() };
  }

  private config() {
    if (!this.status().enabled) throw new NotFoundException();
    const issuer = new URL(process.env.OIDC_ISSUER!);
    if (issuer.protocol !== "https:" || new URL(process.env.OIDC_REDIRECT_URI!).protocol !== "https:") throw new Error("OIDC requires HTTPS");
    this.configuration ??= oidc.discovery(issuer, process.env.OIDC_CLIENT_ID!, process.env.OIDC_CLIENT_SECRET!,
      oidc.ClientSecretBasic(process.env.OIDC_CLIENT_SECRET!), { execute: [oidc.enableNonRepudiationChecks] }).catch(error => {
      this.configuration = undefined;
      throw error;
    });
    return this.configuration;
  }

  private async limit(req: Request) {
    const result = await this.limits.check([{ name: "ip", key: "oidc:" + req.ip, burst: 30, rps: 0.5 }]);
    if (!result.allowed) throw new HttpException("Too many sign-in attempts", 429);
  }

  @Get("start")
  async start(@Req() req: Request, @Res() res: Response) {
    await this.limit(req);
    const config = await this.config();
    const verifier = oidc.randomPKCECodeVerifier(), nonce = oidc.randomNonce(), state = oidc.randomState();
    const handle = oidc.randomState();
    await this.redis.set("oidc:flow:" + handle, JSON.stringify({ verifier, nonce, state }), "EX", 300);
    res.cookie(flowCookie, handle, { ...cookie, maxAge: 300_000 });
    res.redirect(oidc.buildAuthorizationUrl(config, { redirect_uri: process.env.OIDC_REDIRECT_URI!, response_type: "code",
      scope: "openid email", state, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256", ...(process.env.OIDC_REQUIRED_ACR ? { acr_values: process.env.OIDC_REQUIRED_ACR } : {}) }).href);
  }

  @Get("callback")
  async callback(@Req() req: Request, @Res() res: Response) {
    await this.limit(req);
    const config = await this.config();
    const fail = () => res.redirect(new URL("/login?sso=failed", process.env.OIDC_REDIRECT_URI).href);
    const raw = await this.redis.getdel("oidc:flow:" + req.cookies?.[flowCookie]);
    res.clearCookie(flowCookie, cookie);
    if (!raw) return fail();
    const flow = JSON.parse(raw);
    const callback = new URL(process.env.OIDC_REDIRECT_URI!);
    callback.search = new URL(req.originalUrl, callback.origin).search;
    try {
      const tokens = await oidc.authorizationCodeGrant(config, callback, { pkceCodeVerifier: flow.verifier,
        expectedNonce: flow.nonce, expectedState: flow.state, idTokenExpected: true });
      const claims = tokens.claims();
      if (!claims?.sub || (process.env.OIDC_REQUIRED_ACR && claims.acr !== process.env.OIDC_REQUIRED_ACR)) return fail();
      const principal: Principal = { issuer: claims.iss, subject: claims.sub,
        email: claims.email_verified === true && typeof claims.email === "string" ? claims.email : undefined };
      if (config.serverMetadata().end_session_endpoint) {
        principal.logoutUrl = oidc.buildEndSessionUrl(config, { client_id: process.env.OIDC_CLIENT_ID!,
          post_logout_redirect_uri: new URL("/login", callback.origin).href }).href;
      }
      const member = await this.member(principal);
      if (!member) return fail();
      if (member.totp_enabled_at) {
        const challenge = oidc.randomState();
        await this.redis.set("oidc:totp:" + challenge, JSON.stringify({ principal, memberId: member.id }), "EX", 180);
        res.cookie(flowCookie, challenge, { ...cookie, maxAge: 180_000 });
        return res.redirect(new URL("/login?sso=totp", callback.origin).href);
      }
      await this.finish(principal, member.id, req, res, false);
      return res.redirect(new URL(member.require_2fa ? "/settings?enroll=required" : "/", callback.origin).href);
    } catch { return fail(); }
  }

  private async member(p: Principal) {
    const linked = await this.pg.query(
      `SELECT m.id, m.status, m.tenant_id, m.email, m.totp_enabled_at, t.require_2fa FROM oidc_identities i JOIN members m ON m.id=i.member_id
       JOIN tenants t ON t.id=m.tenant_id WHERE i.issuer=$1 AND i.subject=$2`, [p.issuer, p.subject]);
    if (linked.rowCount) return linked.rows[0].status === "active" ? linked.rows[0] : undefined;
    if (!p.email) return;
    const match = await this.pg.query(
      `SELECT m.id, m.status, m.tenant_id, m.email, m.totp_enabled_at, t.require_2fa FROM members m JOIN tenants t ON t.id=m.tenant_id
       WHERE lower(m.email)=lower($1) AND m.status='active' LIMIT 2`, [p.email]);
    return match.rowCount === 1 ? match.rows[0] : undefined;
  }

  @Post("totp")
  async secondFactor(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.limit(req);
    const code = z.object({ code: z.string().min(6).max(20) }).safeParse(body);
    const raw = await this.redis.getdel("oidc:totp:" + req.cookies?.[flowCookie]);
    res.clearCookie(flowCookie, cookie);
    if (!raw || !code.success) throw new UnauthorizedException();
    const { principal, memberId } = JSON.parse(raw);
    if (!await this.totp.verifyForLogin(memberId, code.data.code)) throw new UnauthorizedException();
    await this.finish(principal, memberId, req, res, true);
    return { ok: true };
  }

  private async finish(p: Principal, id: string, req: Request, res: Response, verifiedTotp: boolean) {
    const member = await this.member(p);
    if (!member || member.id !== id || (member.totp_enabled_at && !verifiedTotp)) throw new UnauthorizedException();
    await this.pg.query("INSERT INTO oidc_identities (issuer, subject, member_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [p.issuer, p.subject, id]);
    const link = await this.pg.query("SELECT 1 FROM oidc_identities WHERE issuer=$1 AND subject=$2 AND member_id=$3", [p.issuer, p.subject, id]);
    if (!link.rowCount) throw new UnauthorizedException();
    const session = await this.sessions.create(member.tenant_id, id, { ip: req.ip, userAgent: req.header("user-agent"), oidcLogout: p.logoutUrl });
    res.cookie("nudgeon_session", session.token, { ...cookie, expires: session.expiresAt });
    await this.audit.record({ tenantId: member.tenant_id, actorMemberId: id, actorEmail: member.email,
      ip: req.ip, action: "auth.login", detail: { method: "oidc" } });
  }

  @Get("link")
  @UseGuards(SessionGuard)
  async link(@Req() req: SessionRequest) {
    const result = await this.pg.query("SELECT issuer FROM oidc_identities WHERE member_id=$1", [req.member.memberId]);
    return { issuer: result.rows[0]?.issuer ?? null };
  }

  @Delete("link")
  @UseGuards(SessionGuard)
  async unlink(@Req() req: SessionRequest) {
    await this.pg.query("DELETE FROM oidc_identities WHERE member_id=$1", [req.member.memberId]);
    await this.audit.recordAs(req.member, req.ip, "auth.oidc_unlink");
    return { ok: true };
  }
}
