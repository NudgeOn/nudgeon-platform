CREATE TABLE IF NOT EXISTS segment_audience_snapshots (
  segment_id uuid NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  app_id uuid NOT NULL REFERENCES apps(id),
  category text NOT NULL CHECK (category IN ('marketing', 'transactional')),
  audience_ref uuid NOT NULL,
  member_count bigint NOT NULL CHECK (member_count >= 0),
  definition jsonb NOT NULL,
  timezone text NOT NULL,
  snapshot_day date NOT NULL,
  PRIMARY KEY (segment_id, category)
);
