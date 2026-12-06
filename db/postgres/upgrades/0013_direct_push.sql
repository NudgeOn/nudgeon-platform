CREATE TABLE IF NOT EXISTS direct_push_requests (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  app_id uuid NOT NULL REFERENCES apps(id),
  request_key text NOT NULL,
  request_hash text NOT NULL,
  message_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, app_id, request_key)
);
