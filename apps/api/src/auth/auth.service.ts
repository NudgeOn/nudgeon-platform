import {
  ConflictException,
  NotFoundException,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import * as argon2 from "argon2";
import { oidcEnabled } from "./oidc-config";
import type { Pool, PoolClient } from "pg";
import { CONFIG, PG } from "../infra/infra.module";
import type { AppConfig } from "../config";
import { AuditService } from "../audit/audit.service";
import { generateApiKey } from "./api-key.service";

export interface SignupInput {
  email: string;
  password: string;
  name: string;
  tenantName: string;
}

/**
 * 가입·로그인 (DEV-sub-07 S1).
 * 가입 = 테넌트 자동 생성 + Owner 멤버 + 기본 앱 + SDK/Server 키 발급 (PRD-06 2장).
 */
@Injectable()
export class AuthService {
  private readonly mode: AppConfig["mode"];

  constructor(
    @Inject(PG) private readonly pg: Pool,
    @Inject(CONFIG) cfg: AppConfig,
    private readonly audit: AuditService,
  ) {
    this.mode = cfg.mode;
  }

  /** 전체 멤버 수 — single_tenant 부트스트랩 잠금 판정용 */
  async countMembers(): Promise<number> {
    const { rows } = await this.pg.query(`SELECT count(*)::int AS n FROM members`);
    return rows[0].n as number;
  }

  async signup(input: SignupInput) {
    if (this.mode === "single_tenant") {
      // 셀프호스팅은 설치 claim → setup(bootstrap) 경로로만 계정을 만든다. 설치 전후 모두 가입은 없다 (Slice B).
      throw new NotFoundException("셀프호스팅 모드에서는 가입이 없습니다 — /setup 에서 설치를 완료하세요");
    }
    const client = await this.pg.connect();
    try {
      await client.query("BEGIN");
      const result = await this.createWorkspace(client, input);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * 테넌트·Owner·기본 앱·키를 한 트랜잭션 안에서 만든다. 호출자가 BEGIN/COMMIT을 소유한다 —
   * signup(멀티테넌트)과 설치 setup(single_tenant, installation 행 잠금과 같은 트랜잭션)이 공유한다.
   */
  async createWorkspace(client: PoolClient, input: SignupInput & { appName?: string }) {
    const dup = await client.query(`SELECT 1 FROM members WHERE lower(email) = lower($1)`, [input.email]);
    if (dup.rowCount) throw new ConflictException("이미 가입된 이메일입니다");

    const tenant = await client.query(`INSERT INTO tenants (name) VALUES ($1) RETURNING id`, [input.tenantName]);
    const tenantId: string = tenant.rows[0].id;

    const passwordHash = await argon2.hash(input.password, { type: argon2.argon2id });
    const member = await client.query(
      `INSERT INTO members (tenant_id, email, password_hash, name, role, status)
       VALUES ($1, lower($2), $3, $4, 'owner', 'active') RETURNING id`,
      [tenantId, input.email, passwordHash, input.name],
    );
    const memberId: string = member.rows[0].id;

    // 기본 앱 + 키 발급 — 온보딩 위저드(S2)의 출발점
    const app = await client.query(`INSERT INTO apps (tenant_id, name) VALUES ($1, $2) RETURNING id`, [tenantId, input.appName ?? "Default App"]);
    const appId: string = app.rows[0].id;
    const sdkKey = generateApiKey("sdk");
    const serverKey = generateApiKey("server");
    await client.query(
      `INSERT INTO api_keys (tenant_id, app_id, kind, scope, prefix, key_hash)
       VALUES ($1, $2, 'sdk', 'full', $3, $4), ($1, $2, 'server', 'full', $5, $6)`,
      [tenantId, appId, sdkKey.prefix, sdkKey.hash, serverKey.prefix, serverKey.hash],
    );
    return {
      tenantId,
      memberId,
      appId,
      // 키 원문은 이 응답에서 1회만 노출 (PRD-06 3장)
      sdkKey: sdkKey.key,
      serverKey: serverKey.key,
    };
  }

  async recordLoginLimit(layer: string) {
    if (this.mode !== "single_tenant") return;
    const tenant = await this.pg.query("SELECT tenant_id FROM installation WHERE state = 'secured'");
    if (tenant.rows[0]?.tenant_id) await this.audit.record({
      tenantId: tenant.rows[0].tenant_id, action: "auth.rate_limited", detail: { layer },
    });
  }

  async verifyLogin(email: string, password: string, ip?: string) {
    const { rows } = await this.pg.query(
      `SELECT m.email, m.id, m.role, m.tenant_id, m.password_hash, m.totp_enabled_at,
              COALESCE(t.require_2fa, false) AS require_2fa
         FROM members m JOIN tenants t ON t.id = m.tenant_id
        WHERE lower(m.email) = lower($1) AND m.status = 'active'`,
      [email],
    );
    const row = rows[0];
    // 계정 존재 여부를 응답 시간으로 노출하지 않도록 항상 해시 검증 수행
    const hash =
      row?.password_hash ??
      "$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const ok = await argon2.verify(hash, password).catch(() => false);
    if (!row || !ok || (oidcEnabled() && process.env.OIDC_PASSWORD_OWNER_ONLY === "true" && row.role !== "owner")) {
      // An unknown address has a tenant context only on a secured single-tenant install.
      const tenantId = row?.tenant_id ?? (this.mode === "single_tenant"
        ? (await this.pg.query("SELECT tenant_id FROM installation WHERE state = 'secured'")).rows[0]?.tenant_id
        : undefined);
      if (tenantId) await this.audit.record({
        tenantId, action: "auth.login_failed", actorEmail: row?.email ?? null, ip,
        detail: { stage: "password" },
      });
      throw new UnauthorizedException("이메일 또는 비밀번호가 올바르지 않습니다");
    }
    return {
      email: row.email as string,
      memberId: row.id as string,
      tenantId: row.tenant_id as string,
      totpEnabled: !!row.totp_enabled_at,
      requires2fa: row.require_2fa as boolean,
    };
  }
}
