package journey

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	libqueue "github.com/nudgeon/nudgeon-platform/packages/libqueue-go"
)

// RunRelay는 outbox 릴레이다. 미발행 outbox 행을 send.push로 발행하고 published 마킹한다.
// 전이 트랜잭션이 커밋된 행만 보이므로, 크래시 지점과 무관하게 멱등 키로 수렴한다 (4.3).
func (s *Scheduler) RunRelay(ctx context.Context) error {
	s.logger.Info("outbox 릴레이 시작")
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			// 가득 찬 배치면 다음 틱을 기다리지 않고 바로 이어 간다 — 큰 발송이 틱 간격(배치/0.5초)에
			// 묶여 초당 ~1,000행에서 멈추지 않도록.
			for {
				n, err := s.relayOnce(ctx)
				if err != nil && ctx.Err() == nil {
					s.logger.Error("릴레이 실패", "err", err)
				}
				if err != nil || n < relayBatch || ctx.Err() != nil {
					break
				}
			}
		}
	}
}

// relayOnce publishes up to relayBatch unpublished rows and returns how many it published.
//
// Rows are claimed with FOR UPDATE SKIP LOCKED inside one transaction, so several worker processes
// (every scheduler role runs a relay) split the outbox instead of all publishing the same rows —
// that duplicate publishing showed up as double message_log rows with two workers. The batch is
// XADDed in one pipeline and marked published with one UPDATE; if either fails the transaction rolls
// back and the rows are retried (consumers dedupe by idempotency key, as before).
func (s *Scheduler) relayOnce(ctx context.Context) (int, error) {
	tx, err := s.pg.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, `
		SELECT id, tenant_id, app_id, stream, payload FROM journey_outbox
		 WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, relayBatch)
	if err != nil {
		return 0, err
	}
	var ids []int64
	var entries []libqueue.StreamEntry
	for rows.Next() {
		var id int64
		var tenantID, appID, stream string
		var payload []byte
		if err := rows.Scan(&id, &tenantID, &appID, &stream, &payload); err != nil {
			rows.Close()
			return 0, err
		}
		kind, err := outboxType(stream)
		if err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, id)
		entries = append(entries, libqueue.StreamEntry{Stream: stream, Env: &libqueue.Envelope{
			ID:         uuidString(),
			Type:       kind,
			SchemaVer:  1,
			TenantID:   tenantID,
			AppID:      appID,
			OccurredAt: s.clk.Now(),
			TraceID:    uuidString(),
			Payload:    json.RawMessage(payload),
		}})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()
	if len(ids) == 0 {
		return 0, nil
	}
	if _, err := s.producer.PublishBatch(ctx, entries); err != nil {
		// 발행 실패 — published 마킹 안 함(롤백), 다음 틱 재시도 (send.push 멱등 방어)
		return 0, err
	}
	if _, err := tx.Exec(ctx,
		`UPDATE journey_outbox SET published_at = $2 WHERE id = ANY($1)`, ids, s.clk.Now()); err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return len(ids), nil
}

func outboxType(stream string) (string, error) {
	switch stream {
	case libqueue.StreamIngest:
		return "ingest.batch", nil
	case libqueue.StreamEvents:
		return "event.normalized", nil
	case libqueue.StreamJourneyEntry:
		return "journey.enter", nil
	case libqueue.StreamSendPush:
		return "send.push", nil
	case libqueue.StreamSendEmail:
		return "send.email", nil
	case libqueue.StreamSendMessage:
		return "send.message", nil
	default:
		return "", fmt.Errorf("unsupported outbox stream %q", stream)
	}
}

// RunReaper는 claimed 상태가 claimReap을 넘기면 회수한다 (죽은 워커 복구 — DEV-sub-03).
func (s *Scheduler) RunReaper(ctx context.Context) error {
	ticker := time.NewTicker(reapPeriod)
	defer ticker.Stop()
	// 기동 직후 한 번 — 크래시 뒤 재시작한 워커가 자기(또는 다른 죽은 워커)의 클레임을 바로 회수한다.
	// 산 워커의 클레임은 claimed_at 하트비트 때문에 cutoff에 걸리지 않는다.
	s.reapAndLog(ctx)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if ctx.Err() != nil {
				return ctx.Err()
			}
			s.reapAndLog(ctx)
		}
	}
}

func (s *Scheduler) reapAndLog(ctx context.Context) {
	n, err := s.reapOnce(ctx)
	if err != nil {
		if ctx.Err() == nil {
			s.logger.Error("리퍼 실패", "err", err)
		}
		return
	}
	if n > 0 {
		s.logger.Info("claimed 상태 회수", "count", n)
	}
}

func (s *Scheduler) reapOnce(ctx context.Context) (int64, error) {
	cutoff := s.clk.Now().Add(-claimReap)
	// SKIP LOCKED — 죽은 워커의 트랜잭션이 아직 잠근 행(PG가 끊긴 연결을 감지하기 전)에 막혀 나머지 회수까지
	// 기다리지 않는다. 그 행은 잠금이 풀린 다음 주기에 회수된다. 산 워커가 잠근 행은 실행 중이므로 건너뛰는 게 맞다.
	tag, err := s.pg.Exec(ctx, `UPDATE journey_states SET status='waiting',claimed_by=NULL,
		claimed_at=NULL,claim_token=NULL,updated_at=$2 WHERE id IN (
		  SELECT id FROM journey_states WHERE status='claimed' AND claimed_at<$1 FOR UPDATE SKIP LOCKED)`, cutoff, s.clk.Now())
	return tag.RowsAffected(), err
}

func uuidString() string {
	return uuid.NewString()
}
