package main

import (
	"context"
	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/clock"
	"github.com/nudgeon/nudgeon-platform/apps/worker/internal/ingest"
)

// Resume after the last acknowledged ClickHouse batch on upgraded installations.
func backfillDeviceVersions(ctx context.Context, pgURL, chURL string) error {
	pg, err := pgxpool.New(ctx, pgURL)
	if err != nil {
		return err
	}
	defer pg.Close()
	opts, err := clickhouse.ParseDSN(chURL)
	if err != nil {
		return err
	}
	ch, err := clickhouse.Open(opts)
	if err != nil {
		return err
	}
	defer ch.Close()
	_, err = pg.Exec(ctx, "INSERT INTO profile_backfills(name) VALUES ('device_versions') ON CONFLICT DO NOTHING")
	if err != nil {
		return err
	}
	for {
		done, err := backfillPage(ctx, pg, ch)
		if done || err != nil {
			return err
		}
	}
}

func backfillPage(ctx context.Context, pg *pgxpool.Pool, ch driver.Conn) (bool, error) {
	tx, err := pg.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var after string
	var done bool
	if err := tx.QueryRow(ctx, "SELECT after_user, completed FROM profile_backfills WHERE name='device_versions' FOR UPDATE").Scan(&after, &done); err != nil || done {
		return done, err
	}
	users, err := tx.Query(ctx, "SELECT DISTINCT d.user_id FROM devices d JOIN users u ON u.id=d.user_id AND u.tenant_id=d.tenant_id AND u.app_id=d.app_id WHERE d.user_id > $1 AND (d.device_meta->>'app_version' <> '' OR d.device_meta->>'os_version' <> '') ORDER BY d.user_id LIMIT 500", after)
	if err != nil {
		return false, err
	}
	ids, err := pgx.CollectRows(users, pgx.RowTo[string])
	if err != nil {
		return false, err
	}
	if len(ids) > 0 {
		rows, err := ingest.BuildMirrorRows(ctx, tx, ids, clock.Real{}.Now())
		if err != nil {
			return false, err
		}
		batch, err := ch.PrepareBatch(ctx, ingest.ProfileInsert)
		if err != nil {
			return false, err
		}
		defer batch.Close()
		for _, row := range rows {
			if err := batch.Append(row...); err != nil {
				return false, err
			}
		}
		if err := batch.Send(); err != nil {
			return false, err
		}
		after = ids[len(ids)-1]
	}
	done = len(ids) < 500
	if _, err := tx.Exec(ctx, "UPDATE profile_backfills SET after_user=$1, completed=$2 WHERE name='device_versions'", after, done); err != nil {
		return false, err
	}
	return done, tx.Commit(ctx)
}
