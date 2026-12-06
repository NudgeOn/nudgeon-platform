import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Req, UseGuards } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { ClickHouseClient } from "@clickhouse/client";
import type { Pool } from "pg";
import { z } from "zod";
import { STREAMS, type SendPushPayload } from "@nudgeon/queue-schemas";
import { ApiKeyGuard, RequireApiKey, RequireScope, type AuthedRequest } from "../auth/api-key.guard";
import { CLICKHOUSE, PG } from "../infra/infra.module";
import { RateLimitGuard } from "../rate-limit/rate-limit.guard";

const schema = z.object({
  external_id: z.string().min(1).max(256),
  title: z.string().min(1).max(256),
  body: z.string().min(1).max(2048),
  deep_link: z.string().url().max(1024).optional(),
  data: z.record(z.string().min(1).max(128), z.string().max(2048)).optional(),
  category: z.enum(["transactional", "marketing"]).default("transactional"),
}).strict();

@Controller("v1/messages")
@UseGuards(ApiKeyGuard, RateLimitGuard)
export class DirectPushController {
  constructor(
    @Inject(PG) private readonly pg: Pool,
    @Inject(CLICKHOUSE) private readonly ch: ClickHouseClient,
  ) {}

  @Get(":messageId")
  @RequireApiKey("server")
  @RequireScope("full")
  async result(@Param("messageId", ParseUUIDPipe) messageId: string, @Req() req: AuthedRequest) {
    const { tenantId, appId } = req.apiKey;
    const request = await this.pg.query<{ message_id: string; created_at: Date }>(
      "SELECT message_id, created_at FROM direct_push_requests WHERE tenant_id=$1 AND app_id=$2 AND message_id=$3",
      [tenantId, appId, messageId],
    );
    const accepted = request.rows[0];
    if (!accepted) throw new NotFoundException("Message not found");
    const log = await this.ch.query({
      query: `SELECT message_id, device_id, status, failure_class, sent_at
                FROM message_log
               WHERE tenant_id={tenant:UUID} AND app_id={app:UUID} AND campaign_ref={campaign:String}
               ORDER BY message_id, sent_at DESC
               LIMIT 1 BY message_id`,
      query_params: { tenant: tenantId, app: appId, campaign: `direct:${accepted.message_id}` },
      format: "JSONEachRow",
    });
    return { message_id: accepted.message_id, accepted_at: accepted.created_at, deliveries: await log.json() };
  }

  @Post("push")
  @HttpCode(202)
  @RequireApiKey("server")
  @RequireScope("full")
  async accept(@Headers("idempotency-key") key: string | undefined, @Body() body: unknown, @Req() req: AuthedRequest) {
    if (!key || !/^[!-~]{1,128}$/.test(key)) throw new BadRequestException("A valid Idempotency-Key is required");
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const { external_id, category, data, ...content } = parsed.data;
    const push = { ...content, data: Object.fromEntries(Object.entries(data ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) };
    if (Buffer.byteLength(JSON.stringify(push)) > 3500) throw new BadRequestException("Push content is too large");
    const hash = createHash("sha256").update(JSON.stringify([external_id, category, push])).digest("hex");
    const { tenantId, appId } = req.apiKey;
    const client = await this.pg.connect();
    try {
      await client.query("BEGIN");
      const id = randomUUID();
      const insert = await client.query(
        `INSERT INTO direct_push_requests (tenant_id, app_id, request_key, request_hash, message_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, app_id, request_key) DO NOTHING`,
        [tenantId, appId, key, hash, id]);
      if (!insert.rowCount) {
        const prior = await client.query(
          "SELECT request_hash, message_id FROM direct_push_requests WHERE tenant_id=$1 AND app_id=$2 AND request_key=$3",
          [tenantId, appId, key]);
        if (prior.rows[0].request_hash !== hash) throw new ConflictException("Idempotency key reused with different content");
        await client.query("COMMIT");
        return { message_id: prior.rows[0].message_id as string };
      }
      const devices = await client.query(
        `SELECT d.id, d.platform, d.push_token, u.id AS user_id FROM devices d
           JOIN users u ON u.id=d.user_id AND u.app_id=d.app_id AND u.tenant_id=d.tenant_id
          WHERE d.tenant_id=$1 AND d.app_id=$2 AND u.external_id=$3 AND u.status='active'
            AND d.os_permission='granted' AND d.token_status='active' AND d.push_token <> ''
            AND ($4='transactional' OR u.subscriptions->>'push'='opted_in')`,
        [tenantId, appId, external_id, category]);
      if (!devices.rowCount) throw new BadRequestException("No eligible device");
      for (const device of devices.rows) {
        const payload: SendPushPayload = {
          idempotency_key: `direct:${id}:${device.id}`, message_id: devices.rows.length === 1 ? id : randomUUID(), campaign_ref: `direct:${id}`,
          user_id: device.user_id, device_id: device.id, platform: device.platform, push_token: device.push_token,
          content: { push }, category,
        };
        await client.query(
          `INSERT INTO journey_outbox (tenant_id, app_id, stream, idempotency_key, payload)
           VALUES ($1,$2,$3,$4,$5)`, [tenantId, appId, STREAMS.sendPush, payload.idempotency_key, payload]);
      }
      await client.query("COMMIT");
      return { message_id: id };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
}
