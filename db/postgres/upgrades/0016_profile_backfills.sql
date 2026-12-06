CREATE TABLE IF NOT EXISTS profile_backfills (
  name text PRIMARY KEY,
  after_user uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  completed boolean NOT NULL DEFAULT false
);
