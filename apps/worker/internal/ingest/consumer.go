// Package ingest — ingest-consumer 역할 (DEV-sub-01 §2).
// 배치 클레임 → users/devices upsert·병합·속성·토큰 → CH 마이크로배치 insert → XACK.
// 크래시 시 pending 재클레임(XAUTOCLAIM, idle 30s). 멱등은 Redis dedup + CH 엔진 2중.
package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/clock"
	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/metrics"
	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

const (
	fetchCount   = 200
	fetchBlock   = time.Second
	reclaimIdle  = 30 * time.Second
	reclaimEvery = 10 * time.Second
)

type Consumer struct {
	queue    *libqueue.Consumer
	producer *libqueue.Producer // 정규화 이벤트 발행 (stream:events)
	dedup    *Deduper
	pg       *pgxpool.Pool
	ch       driver.Conn
	clk      clock.Clock
	logger   *slog.Logger

	lastReclaim time.Time
}

func NewConsumer(
	queue *libqueue.Consumer,
	producer *libqueue.Producer,
	dedup *Deduper,
	pg *pgxpool.Pool,
	ch driver.Conn,
	clk clock.Clock,
	logger *slog.Logger,
) *Consumer {
	return &Consumer{queue: queue, producer: producer, dedup: dedup, pg: pg, ch: ch, clk: clk, logger: logger}
}

// Run은 소비 루프를 돈다. ctx 취소로 종료.
func (c *Consumer) Run(ctx context.Context) error {
	if err := c.queue.EnsureGroup(ctx); err != nil {
		return err
	}
	c.logger.Info("ingest-consumer 시작")
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		msgs, err := c.queue.Fetch(ctx, fetchCount, fetchBlock)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			c.logger.Error("fetch 실패", "err", err)
			time.Sleep(time.Second)
			continue
		}

		// 주기적으로 죽은 소비자의 pending 회수
		if c.clk.Now().Sub(c.lastReclaim) > reclaimEvery {
			c.lastReclaim = c.clk.Now()
			reclaimed, err := c.queue.Reclaim(ctx, reclaimIdle, fetchCount)
			if err != nil {
				c.logger.Error("reclaim 실패", "err", err)
			} else if len(reclaimed) > 0 {
				c.logger.Info("pending 회수", "count", len(reclaimed))
				msgs = append(msgs, reclaimed...)
			}
			if err := c.repairReceipts(ctx); err != nil {
				c.logger.Error("receipt 복구/정리 실패 — 다음 주기에 재시도", "err", err)
			}
		}
		if len(msgs) == 0 {
			continue
		}
		if err := c.processBatch(ctx, msgs); err != nil {
			// 배치 실패 — ack 없이 재시도 (at-least-once, dedup·upsert가 멱등 보장)
			c.logger.Error("배치 처리 실패 — 재시도 예정", "err", err, "count", len(msgs))
			time.Sleep(time.Second)
		}
	}
}

// chRows — CH 마이크로배치 적재 대기 행 (테이블별)
type chRows struct {
	events  [][]any
	changes [][]any
	errors  [][]any
	// affected — 이 배치에서 상태가 바뀐 유저(미러 재생성 대상). map으로 중복 제거.
	affected map[string]struct{}
	// receipts — stable PG receipts; CH success is committed with normalized outbox.
	receipts []*receipt
	// seen — 배치 내 insert_id 중복 제거(호출 간 공유). markKeys — flush 성공 후 dedup 등록 대상.
	seen     map[string]bool
	markKeys []string
}

func newCHRows() *chRows {
	return &chRows{affected: map[string]struct{}{}, seen: map[string]bool{}}
}

func (r *chRows) touch(userID string) {
	if userID != "" && userID != "00000000-0000-0000-0000-000000000000" {
		r.affected[userID] = struct{}{}
	}
}

func (c *Consumer) processBatch(ctx context.Context, msgs []libqueue.Message) error {
	rows := newCHRows()
	ackIDs := make([]string, 0, len(msgs))

	for _, m := range msgs {
		payload, err := ParsePayload(m.Envelope.Payload)
		if err != nil {
			// 스키마 검증을 통과해 발행된 메시지가 깨진 경우 — 재시도 무의미, 버린다
			// (원본은 raw_ingestions에 보존 → replay 가능)
			c.logger.Warn("payload 파싱 실패 — skip", "err", err, "msg_id", m.Envelope.ID)
			ackIDs = append(ackIDs, m.StreamID)
			continue
		}
		if err := c.handle(ctx, m.Envelope.TenantID, m.Envelope.AppID, payload, rows); err != nil {
			return fmt.Errorf("%s 처리: %w", payload.Endpoint, err)
		}
		ackIDs = append(ackIDs, m.StreamID)
	}

	if err := c.flushAndProject(ctx, rows); err != nil {
		return err
	}
	// 영속 저장·발행 모두 성공 후에만 dedup 마킹 — 저장/발행 실패→재처리 경로에서 유실 방지 (재검증 A).
	// Mark 실패는 로그만: 최악의 경우 재처리로 중복이 생기지만 위 두 계층이 흡수한다(유실보다 안전).
	if err := c.dedup.Mark(ctx, rows.markKeys); err != nil {
		c.logger.Error("dedup 마킹 실패 — 재처리 시 중복 가능(유실보다 안전)", "err", err)
	}
	return c.queue.Ack(ctx, ackIDs...)
}

func (c *Consumer) handle(ctx context.Context, tenantID, appID string, p *IngestBatchPayload, rows *chRows) error {
	now := c.clk.Now()
	switch p.Endpoint {
	case "track":
		return c.handleTrack(ctx, tenantID, appID, p, rows)

	case "identify":
		userID, res, err := ProcessIdentify(ctx, c.pg, tenantID, appID, p.Identify, p.RequestID, now)
		if err != nil {
			return err
		}
		rows.changes = append(rows.changes, res.Changes...)
		rows.errors = append(rows.errors, res.Errors...)
		if p.Device != nil {
			if _, err := c.upsertDevice(ctx, tenantID, appID, userID, p.Device); err != nil {
				return err
			}
		}
		rows.touch(userID)
		// 병합으로 tombstone된 anon도 미러 상태(merged)를 갱신해야 평가에서 빠진다
		if p.Identify.AnonID != nil {
			if anonID := c.lookupAnonUserID(ctx, appID, *p.Identify.AnonID); anonID != "" {
				rows.touch(anonID)
			}
		}
		return nil

	case "attributes":
		for _, update := range p.Attributes {
			extID := update.ExternalID
			userID, err := c.resolveOrCreateUser(ctx, tenantID, appID, &extID, nil, now)
			if err != nil {
				return err
			}
			// 유저 단위 트랜잭션 — FOR UPDATE 잠금과 갱신의 원자성
			tx, err := c.pg.Begin(ctx)
			if err != nil {
				return err
			}
			res, err := ApplyAttributes(ctx, tx, tenantID, appID, userID, update.Attributes, "server", p.RequestID, now)
			if err != nil {
				_ = tx.Rollback(ctx)
				return err
			}
			if err := tx.Commit(ctx); err != nil {
				return err
			}
			rows.changes = append(rows.changes, res.Changes...)
			rows.errors = append(rows.errors, res.Errors...)
			rows.touch(userID)
		}
		return nil

	case "devices_token":
		userID, err := c.resolveOrCreateUser(ctx, tenantID, appID, p.Token.ExternalID, p.Token.AnonID, now)
		if err != nil {
			return err
		}
		tx, err := c.pg.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		owners, err := tx.Query(ctx, `SELECT DISTINCT user_id FROM devices WHERE tenant_id=$1 AND app_id=$2 AND (id=$3 OR push_token=$4)`, tenantID, appID, p.Device.DeviceID, p.Token.PushToken)
		if err != nil {
			return err
		}
		for owners.Next() {
			var owner string
			if err := owners.Scan(&owner); err != nil {
				owners.Close()
				return err
			}
			rows.touch(owner)
		}
		owners.Close()
		if err := owners.Err(); err != nil {
			return err
		}
		if err := ProcessToken(ctx, tx, tenantID, appID, userID, p.Device, p.Token, now); err != nil {
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
		rows.touch(userID)
		return nil

	case "user_delete":
		// D-8: PG 즉시 익명화 + 디바이스 토큰 폐기, CH는 비동기 mutation.
		deletedIDs, err := c.anonymizeUser(ctx, tenantID, appID, p.UserDelete.ExternalID)
		if err != nil {
			return err
		}
		if len(deletedIDs) == 0 {
			return nil // 대상 없음 — 멱등
		}
		for _, deletedID := range deletedIDs {
			c.deleteFromClickHouse(ctx, tenantID, appID, deletedID)
			rows.touch(deletedID) // 미러 status=deleted 반영 → 평가 제외
		}
		return nil

	case "subscriptions":
		// R-03: 수신 동의 변경을 users.subscriptions에 반영 → 발송 정책이 즉시 준수.
		if p.Subscription == nil {
			return nil
		}
		userID, err := c.resolveOrCreateUser(ctx, tenantID, appID, p.Subscription.ExternalID, p.Subscription.AnonID, now)
		if err != nil {
			return err
		}
		channel := p.Subscription.Channel
		if channel == "" {
			channel = "push"
		}
		if _, err := c.pg.Exec(ctx, `
			UPDATE users SET subscriptions = subscriptions || jsonb_build_object($3::text, $4::text),
			                 updated_at = now()
			 WHERE tenant_id = $1 AND id = $2`,
			tenantID, userID, channel, p.Subscription.State); err != nil {
			return fmt.Errorf("구독 갱신: %w", err)
		}
		rows.touch(userID) // 미러 갱신 → 평가 반영
		return nil

	case "devices_logout":
		// R-03: 로그아웃/reset 시 디바이스 토큰 분리 → 이후 이전 사용자 대상 발송 차단(active 아님).
		if p.Logout == nil || p.Logout.DeviceID == "" {
			return nil
		}
		tx, err := c.pg.Begin(ctx)
		if err != nil {
			return err
		}
		defer tx.Rollback(ctx)
		if epoch := p.Logout.Epoch; epoch > 0 {
			current, err := advanceRegistration(ctx, tx, tenantID, appID, p.Logout.DeviceID, epoch+1)
			if err != nil || !current {
				return err
			}
		}
		var uid string
		err = tx.QueryRow(ctx, `
			UPDATE devices SET push_token = NULL, token_status = 'invalid', updated_at = now()
			 WHERE tenant_id = $1 AND app_id = $2 AND id = $3
               AND ($4::uuid IS NULL OR push_registration_anon_id = $4 OR
                    (push_registration_anon_id IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = devices.user_id
                     AND (u.anon_id = $4 OR ($5::text IS NOT NULL AND u.external_id = $5)))))
               AND ($5::text IS NULL OR push_registration_anon_id = $4 OR EXISTS (SELECT 1 FROM users u WHERE u.id = devices.user_id AND u.external_id = $5))
             RETURNING user_id`, tenantID, appID, p.Logout.DeviceID, p.Logout.AnonID, p.Logout.ExternalID).Scan(&uid)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return tx.Commit(ctx) // Keep the logout generation even when registration is still in flight.
			}
			return fmt.Errorf("로그아웃 토큰 분리: %w", err)
		}
		rows.touch(uid)
		return tx.Commit(ctx)

	default:
		c.logger.Warn("알 수 없는 endpoint — skip", "endpoint", p.Endpoint)
		return nil
	}
}

func (c *Consumer) handleTrack(ctx context.Context, tenantID, appID string, p *IngestBatchPayload, rows *chRows) error {
	for _, e := range p.Events {
		key := "receipt:" + tenantID + ":" + appID + ":" + e.InsertID
		if rows.seen[key] {
			continue
		}
		var r *receipt
		var err error
		if e.ReceiptSeq != "" {
			r, err = loadReceipt(ctx, c.pg, tenantID, appID, e.InsertID)
		} else {
			r, err = c.legacyReceipt(ctx, tenantID, appID, e, p.Device, rows)
		}
		if err != nil {
			return err
		}
		rows.seen[key] = true
		if r == nil || r.projectedAt != nil {
			continue
		}
		if r.clientTS == nil || len(r.properties) == 0 {
			return fmt.Errorf("receipt projection body missing")
		}
		deviceID, err := c.upsertDevice(ctx, tenantID, appID, r.userID, r.device)
		if err != nil {
			return fmt.Errorf("device upsert: %w", err)
		}
		rows.events = append(rows.events, []any{
			tenantID, appID, r.eventName, r.userID, deviceID, string(r.properties), *r.clientTS, r.receivedAt, r.insertID,
		})
		rows.touch(r.userID)
		rows.receipts = append(rows.receipts, r)
	}
	return nil
}

// deleteFromClickHouse는 CH의 유저 관련 행을 비동기 mutation으로 삭제한다.
// ALTER DELETE는 무거우므로 실패해도 수집을 막지 않는다(30일 보장은 재시도 잡 — S8 여지).
func (c *Consumer) deleteFromClickHouse(ctx context.Context, tenantID, appID, userID string) {
	tables := []string{"events", "attr_changes", "message_log"}
	for _, tbl := range tables {
		q := "ALTER TABLE nudgeon." + tbl + " DELETE WHERE tenant_id = ? AND app_id = ? AND user_id = ?"
		if err := c.ch.Exec(ctx, q, tenantID, appID, userID); err != nil {
			c.logger.Error("CH 삭제 mutation 실패", "table", tbl, "user", userID, "err", err)
		}
	}
}

// lookupAnonUserID는 anon_id에 해당하는 (tombstone 포함) 유저 id를 찾는다. 없으면 빈 문자열.
func (c *Consumer) lookupAnonUserID(ctx context.Context, appID, anonID string) string {
	var id string
	err := c.pg.QueryRow(ctx,
		`SELECT id FROM users WHERE app_id = $1 AND anon_id = $2`, appID, anonID).Scan(&id)
	if err != nil {
		return ""
	}
	return id
}

// resolveOrCreateUser는 external_id 우선, 없으면 anon_id로 유저를 찾거나 만든다.
// tombstone(merged) 프로필이면 승계 프로필로 리다이렉트한다 (병합 후 이벤트 귀속).
func (c *Consumer) resolveOrCreateUser(ctx context.Context, tenantID, appID string, externalID, anonID *string, now time.Time) (string, error) {
	var id, status string
	var mergedInto *string

	if externalID != nil && *externalID != "" {
		err := c.pg.QueryRow(ctx, `
			INSERT INTO users (tenant_id, app_id, external_id, last_seen_at)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (app_id, external_id)
			DO UPDATE SET last_seen_at = GREATEST(users.last_seen_at, EXCLUDED.last_seen_at), updated_at = now()
			RETURNING id, status, merged_into`,
			tenantID, appID, *externalID, now).Scan(&id, &status, &mergedInto)
		if err != nil {
			return "", err
		}
	} else if anonID != nil && *anonID != "" {
		err := c.pg.QueryRow(ctx, `
			INSERT INTO users (tenant_id, app_id, anon_id, last_seen_at)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (app_id, anon_id)
			DO UPDATE SET last_seen_at = GREATEST(users.last_seen_at, EXCLUDED.last_seen_at), updated_at = now()
			RETURNING id, status, merged_into`,
			tenantID, appID, *anonID, now).Scan(&id, &status, &mergedInto)
		if err != nil {
			return "", err
		}
	} else {
		return "", fmt.Errorf("식별자 없음")
	}

	if status == "merged" && mergedInto != nil {
		return *mergedInto, nil
	}
	return id, nil
}

func deviceMetadata(d *DeviceInfo) []byte {
	metadata := map[string]string{}
	for k, v := range map[string]string{"app_version": d.AppVersion, "os_version": d.OSVersion, "model": d.Model, "locale": d.Locale} {
		if v != "" {
			metadata[k] = v
		}
	}
	meta, _ := json.Marshal(metadata)
	return meta
}

// upsertDevice는 SDK가 발급한 device_id를 PK로 upsert한다 (토큰은 devices/token 경로 전용).
func (c *Consumer) upsertDevice(ctx context.Context, tenantID, appID, userID string, d *DeviceInfo) (string, error) {
	if d == nil {
		return "00000000-0000-0000-0000-000000000000", nil
	}
	meta := deviceMetadata(d)
	var id string
	err := c.pg.QueryRow(ctx, `
		INSERT INTO devices (id, tenant_id, app_id, user_id, platform, device_meta, last_active_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (id)
		DO UPDATE SET user_id = CASE WHEN devices.push_token IS NULL THEN EXCLUDED.user_id ELSE devices.user_id END,
                       device_meta = devices.device_meta || EXCLUDED.device_meta,
		              last_active_at = EXCLUDED.last_active_at, updated_at = now()
		WHERE devices.tenant_id = EXCLUDED.tenant_id AND devices.app_id = EXCLUDED.app_id
		RETURNING id`,
		d.DeviceID, tenantID, appID, userID, d.Platform, meta, c.clk.Now()).Scan(&id)
	return id, err
}

func (c *Consumer) flushCH(ctx context.Context, rows *chRows) error {
	// 미러: 배치에서 건드린 유저의 최종 PG 상태를 읽어 profiles_mirror에 동봉 (PRD-02 3.1)
	if len(rows.affected) > 0 {
		userIDs := make([]string, 0, len(rows.affected))
		for id := range rows.affected {
			userIDs = append(userIDs, id)
		}
		mirrorRows, err := BuildMirrorRows(ctx, c.pg, userIDs, c.clk.Now())
		if err != nil {
			return err
		}
		if err := c.insertCH(ctx, ProfileInsert, mirrorRows); err != nil {
			return fmt.Errorf("CH profiles_mirror insert: %w", err)
		}
		// 병합 간선 미러 (R-10): 이번 배치가 건드린 canonical로 향하는 user_merges 간선을
		// CH에 동봉해, 과거 이벤트(병합 이전 user_id)가 세그먼트/분석에서 canonical에 귀속되게 한다.
		mergeRows, err := BuildMergeMirrorRows(ctx, c.pg, userIDs)
		if err != nil {
			return err
		}
		if err := c.insertCH(ctx, `INSERT INTO user_merges (tenant_id, app_id,
			from_user_id, to_user_id, merged_at)`, mergeRows); err != nil {
			return fmt.Errorf("CH user_merges insert: %w", err)
		}
	}
	if err := c.insertCH(ctx, `INSERT INTO events (tenant_id, app_id, event_name, user_id, device_id,
		properties, client_ts, server_ts, insert_id)`, rows.events); err != nil {
		return fmt.Errorf("CH events insert: %w", err)
	}
	if err := c.insertCH(ctx, `INSERT INTO attr_changes (tenant_id, app_id, user_id, attr_key,
		old_value, new_value, change_kind, source, changed_at, request_id)`, rows.changes); err != nil {
		return fmt.Errorf("CH attr_changes insert: %w", err)
	}
	if err := c.insertCH(ctx, `INSERT INTO ingestion_errors (tenant_id, app_id, endpoint, reason,
		detail, payload, request_id, received_at)`, rows.errors); err != nil {
		return fmt.Errorf("CH ingestion_errors insert: %w", err)
	}
	return nil
}

func (c *Consumer) insertCH(ctx context.Context, insertSQL string, rows [][]any) (err error) {
	if len(rows) == 0 {
		return nil
	}
	start := c.clk.Now()
	table := clickhouseTable(insertSQL)
	defer func() {
		metrics.ProjectionCHDuration.WithLabelValues(table, outcome(err)).Observe(c.clk.Now().Sub(start).Seconds())
		if err == nil {
			metrics.ProjectionCHRows.WithLabelValues(table).Add(float64(len(rows)))
		}
	}()
	// Projection readiness is a durable insert acknowledgement, never an async
	// buffer acknowledgement inherited from an API-oriented ClickHouse DSN.
	ctx = clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{"async_insert": 0, "wait_for_async_insert": 1}))
	batch, err := c.ch.PrepareBatch(ctx, insertSQL)
	if err != nil {
		return err
	}
	defer func() { _ = batch.Close() }()
	for _, r := range rows {
		if err := batch.Append(r...); err != nil {
			return err
		}
	}
	return batch.Send()
}
