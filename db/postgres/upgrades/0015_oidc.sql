CREATE TABLE IF NOT EXISTS oidc_identities (
  issuer text NOT NULL,
  subject text NOT NULL,
  member_id uuid NOT NULL UNIQUE REFERENCES members(id) ON DELETE CASCADE,
  PRIMARY KEY (issuer, subject)
);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS oidc_logout_url text;
