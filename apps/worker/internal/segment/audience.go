package segment

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// RunNightlyAudiences prepares immutable ID lists during each app's local
// 03:00–06:00 window. Keep this work off the regular segment count loop.
func (r *Runner) RunNightlyAudiences(ctx context.Context) error {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if err := r.prepareDueAudiences(ctx); err != nil && ctx.Err() == nil {
			r.logger.Error("새벽 대상 명단 조회 실패", "err", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

const dueAudience = `
	FROM segments s JOIN apps a ON a.id=s.app_id AND a.tenant_id=s.tenant_id
	CROSS JOIN (VALUES ('marketing'), ('transactional')) AS c(category)
	CROSS JOIN LATERAL (SELECT ($1::timestamptz AT TIME ZONE a.timezone) AS local_now) t
	WHERE s.status='active' AND t.local_now::time >= time '03:00' AND t.local_now::time < time '06:00'
	AND NOT EXISTS (SELECT 1 FROM segment_audience_snapshots p
		WHERE p.tenant_id=s.tenant_id AND p.app_id=s.app_id AND p.segment_id=s.id AND p.category=c.category
		AND p.snapshot_day=t.local_now::date AND p.timezone=a.timezone AND p.definition=s.definition)`

func (r *Runner) prepareDueAudiences(ctx context.Context) error {
	rows, err := r.pg.Query(ctx, "SELECT s.id, s.tenant_id, s.app_id, c.category "+dueAudience+" ORDER BY s.id,c.category", r.clk.Now())
	if err != nil {
		return err
	}
	jobs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[audienceJob])
	if err != nil {
		return err
	}
	for _, j := range jobs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := r.prepareAudience(ctx, j); err != nil {
			r.logger.Error("새벽 대상 명단 생성 실패", "segment_id", j.Segment, "category", j.Category, "err", err)
		}
	}
	return nil
}

type audienceJob struct {
	Segment, Tenant, App string
	Category             Category
}

func (r *Runner) prepareAudience(ctx context.Context, j audienceJob) error {
	// The ClickHouse extraction may outlast PostgreSQL's idle transaction
	// timeout. Hold a session lock on one connection, with no open transaction.
	conn, err := r.pg.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	key := "nightly-audience:" + j.Segment + ":" + string(j.Category)
	var locked bool
	if err := conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended($1,0))", key).Scan(&locked); err != nil {
		// The server may have acquired the lock before the client lost its reply.
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		_ = conn.Hijack().Close(cleanup)
		return err
	}
	if !locked {
		return nil
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		if _, err := conn.Exec(cleanup, "SELECT pg_advisory_unlock(hashtextextended($1,0))", key); err != nil {
			// A connection with unknown lock state must not return to the pool.
			_ = conn.Hijack().Close(cleanup)
		}
	}()
	var def []byte
	var zone, day string
	err = conn.QueryRow(ctx, "SELECT s.definition,a.timezone,t.local_now::date::text "+dueAudience+
		" AND s.id=$2 AND s.tenant_id=$3 AND s.app_id=$4 AND c.category=$5", r.clk.Now(), j.Segment, j.Tenant, j.App, j.Category).Scan(&def, &zone, &day)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}

	var dsl DSL
	if err := json.Unmarshal(def, &dsl); err != nil {
		return err
	}
	compiled, err := Compile(&dsl, j.Tenant, j.App, j.Category)
	if err != nil {
		return err
	}
	ref := uuid.NewString()
	chctx := clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{"async_insert": 0}))
	args := append([]any{ref, j.Tenant, j.App}, compiled.Args...)
	if err := r.ch.Exec(chctx, `INSERT INTO campaign_audiences (audience_ref,tenant_id,app_id,user_id,created_at)
			SELECT toUUID(?),toUUID(?),toUUID(?),user_id,now64(3) FROM (`+compiled.SQL+")", args...); err != nil {
		return err
	}
	var count uint64
	if err := r.ch.QueryRow(ctx, `SELECT count() FROM campaign_audiences WHERE audience_ref=toUUID(?) AND tenant_id=toUUID(?) AND app_id=toUUID(?)`, ref, j.Tenant, j.App).Scan(&count); err != nil {
		return err
	}
	// Publish only a completed list for the same definition. An interrupted
	// insert has its own reference and expires under the ClickHouse table TTL.
	_, err = conn.Exec(ctx, `INSERT INTO segment_audience_snapshots
			(segment_id,tenant_id,app_id,category,audience_ref,member_count,definition,timezone,snapshot_day)
			SELECT id,tenant_id,app_id,$4,$5,$6,definition,$7,$8::date FROM segments
			WHERE id=$1 AND tenant_id=$2 AND app_id=$3 AND definition=$9::jsonb AND status='active'
			ON CONFLICT(segment_id,category) DO UPDATE SET audience_ref=excluded.audience_ref,
			member_count=excluded.member_count,definition=excluded.definition,timezone=excluded.timezone,snapshot_day=excluded.snapshot_day`,
		j.Segment, j.Tenant, j.App, j.Category, ref, int64(count), zone, day, string(def))
	return err
}
