import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import { RateLimitService } from "../rate-limit/rate-limit.service";
import { z } from "zod";
import { AuditService } from "../audit/audit.service";
import { AuthService } from "./auth.service";
import { SessionService } from "./session.service";
import { TotpService } from "./totp.service";
import { permissionsForRole } from "../authz/permissions";

const COOKIE = "nudgeon_session";

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(100),
  tenant_name: z.string().min(1).max(100),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  // 2FA 활성 계정의 2단계 — 6자리 TOTP 또는 백업 코드
  totp: z.string().min(6).max(20).optional(),
});

@Controller("v1/auth")
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly totp: TotpService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  @Post("signup")
  async signup(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = signupSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const result = await this.auth.signup({
      email: parsed.data.email,
      password: parsed.data.password,
      name: parsed.data.name,
      tenantName: parsed.data.tenant_name,
    });
    await this.issueSession(result.tenantId, result.memberId, req, res);
    return {
      tenant_id: result.tenantId,
      app_id: result.appId,
      sdk_key: result.sdkKey,
      server_key: result.serverKey,
    };
  }

  @Post("login")
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const emailKey = createHash("sha256").update(parsed.data.email.toLowerCase()).digest("hex");
    const decision = await this.limits.check([
      { name: "ip", key: `login:ip:${req.ip ?? "unknown"}`, burst: 60, rps: 1 },
      { name: "email", key: `login:email:${emailKey}`, burst: 10, rps: 1 / 30 },
    ]);
    if (!decision.allowed) {
      if (await this.limits.firstBlockedInWindow(decision.layer)) await this.auth.recordLoginLimit(decision.layer);
      res.setHeader("Retry-After", decision.retryAfterSec);
      throw new HttpException("로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.", HttpStatus.TOO_MANY_REQUESTS);
    }
    const { memberId, tenantId, email, totpEnabled, requires2fa } =
      await this.auth.verifyLogin(parsed.data.email, parsed.data.password, req.ip);
    if (totpEnabled) {
      if (!parsed.data.totp) return { totp_required: true };
      try {
        if (!await this.totp.verifyForLogin(memberId, parsed.data.totp)) {
          throw new UnauthorizedException("2FA 코드가 올바르지 않습니다");
        }
      } catch (error) {
        if (error instanceof UnauthorizedException) await this.audit.record({
          tenantId, actorEmail: email, action: "auth.login_failed", ip: req.ip, detail: { stage: "2fa" },
        });
        throw error;
      }
    }
    await this.issueSession(tenantId, memberId, req, res);
    await this.audit.record({ tenantId, actorMemberId: memberId, actorEmail: email, action: "auth.login", ip: req.ip });
    if (requires2fa && !totpEnabled) return { enrollment_required: true };
    return { ok: true };
  }

  @Post("logout")
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies?.[COOKIE] as string | undefined) ?? "";
    let redirect: string | undefined;
    if (token) {
      const actor = await this.sessions.resolve(token);
      redirect = await this.sessions.revoke(token);
      if (actor) await this.audit.recordAs(actor, req.ip, "auth.logout");
    }
    res.clearCookie(COOKIE);
    return { ok: true, redirect };
  }

  @Get("me")
  async me(@Req() req: Request) {
    const token = (req.cookies?.[COOKIE] as string | undefined) ?? "";
    const member = await this.sessions.resolve(token);
    if (!member) throw new UnauthorizedException();
    return {
      member_id: member.memberId,
      tenant_id: member.tenantId,
      email: member.email,
      name: member.name,
      role: member.role,
      // 콘솔 메뉴/버튼 게이팅용 — 서버가 최종 권한 결정자 (DEV-sub-09 §8).
      permissions: permissionsForRole(member.role),
    };
  }

  private async issueSession(
    tenantId: string,
    memberId: string,
    req: Request,
    res: Response,
  ) {
    const { token, expiresAt } = await this.sessions.create(tenantId, memberId, {
      ip: req.ip,
      userAgent: req.header("user-agent") ?? undefined,
    });
    // httpOnly SameSite 쿠키 (ADR-8)
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      expires: expiresAt,
      path: "/",
    });
  }
}
