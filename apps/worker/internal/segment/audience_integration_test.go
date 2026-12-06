package segment

import (
	"context"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/clock"
	"golang.org/x/sync/errgroup"
)

func TestNightlyAudiencePublication(t *testing.T) {
	pgURL, chURL := os.Getenv("NUDGEON_AUDIENCE_TEST_DATABASE_URL"), os.Getenv("NUDGEON_AUDIENCE_TEST_CLICKHOUSE_URL")
	if pgURL == "" || chURL == "" {
		t.Skip("requires isolated PostgreSQL and ClickHouse")
	}
	ctx := context.Background()
	pg, err := pgxpool.New(ctx, pgURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pg.Close()
	opts, err := clickhouse.ParseDSN(chURL)
	if err != nil {
		t.Fatal(err)
	}
	ch, err := clickhouse.Open(opts)
	if err != nil {
		t.Fatal(err)
	}
	defer ch.Close()
	j := audienceJob{Tenant: uuid.NewString(), App: uuid.NewString(), Segment: uuid.NewString(), Category: Marketing}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pg.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'QA')", j.Tenant)
	defer pg.Exec(ctx, "DELETE FROM tenants WHERE id=$1", j.Tenant)
	exec("INSERT INTO apps(id,tenant_id,name,timezone) VALUES($1,$2,'nightly QA','Asia/Seoul')", j.App, j.Tenant)
	defer pg.Exec(ctx, "DELETE FROM apps WHERE id=$1 AND tenant_id=$2", j.App, j.Tenant)
	exec(`INSERT INTO segments(id,tenant_id,app_id,name,definition) VALUES($1,$2,$3,'QA','{"version":1,"operator":"AND","groups":[]}')`, j.Segment, j.Tenant, j.App)
	defer pg.Exec(ctx, "DELETE FROM segments WHERE id=$1 AND tenant_id=$2", j.Segment, j.Tenant)
	if err := ch.Exec(ctx, `INSERT INTO profiles_mirror(tenant_id,app_id,user_id,status,updated_at) SELECT toUUID(?),toUUID(?),generateUUIDv4(),'active',now64(3) FROM numbers(2)`, j.Tenant, j.App); err != nil {
		t.Fatal(err)
	}
	clk := &clock.Fake{Current: time.Date(2026, 12, 1, 17, 59, 0, 0, time.UTC)} // 02:59 in Seoul.
	r := NewRunner(pg, ch, clk, slog.Default())
	if err := r.prepareAudience(ctx, j); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pg.QueryRow(ctx, "SELECT count(*) FROM segment_audience_snapshots WHERE segment_id=$1 AND tenant_id=$2", j.Segment, j.Tenant).Scan(&n); err != nil || n != 0 {
		t.Fatalf("outside window: rows=%d err=%v", n, err)
	}
	clk.Advance(time.Minute)
	var workers errgroup.Group
	for i := 0; i < 2; i++ {
		workers.Go(func() error { return r.prepareAudience(ctx, j) })
	}
	if err := workers.Wait(); err != nil {
		t.Fatal(err)
	}
	if err := r.prepareAudience(ctx, j); err != nil {
		t.Fatal(err)
	}
	var memberCount int
	if err := pg.QueryRow(ctx, "SELECT member_count FROM segment_audience_snapshots WHERE tenant_id=$1 AND segment_id=$2 AND category='marketing' AND snapshot_day='2026-12-02'", j.Tenant, j.Segment).Scan(&memberCount); err != nil || memberCount != 2 {
		t.Fatalf("members=%d err=%v", memberCount, err)
	}
	var ids, refs uint64
	if err := ch.QueryRow(ctx, "SELECT count(),uniqExact(audience_ref) FROM campaign_audiences WHERE tenant_id=toUUID(?) AND app_id=toUUID(?)", j.Tenant, j.App).Scan(&ids, &refs); err != nil || ids != 2 || refs != 1 {
		t.Fatalf("members=%d lists=%d err=%v", ids, refs, err)
	}
}
