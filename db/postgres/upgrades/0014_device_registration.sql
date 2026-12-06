ALTER TABLE devices ADD COLUMN IF NOT EXISTS push_registration_anon_id uuid;

CREATE TABLE IF NOT EXISTS device_registration_epochs (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  app_id uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  epoch integer NOT NULL,
  PRIMARY KEY (tenant_id, app_id, device_id)
);
