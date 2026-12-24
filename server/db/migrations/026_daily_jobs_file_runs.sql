-- Migration 026: Daily jobs run for each new job file, and can also go to WhatsApp
--
-- No row is changed, moved or deleted. Adds one column and widens two value checks
-- (each check keeps every value it allowed before and gains one more).
--
--   daily_jobs_runs.source_files      names of the job files a run used, so a file is never sent twice.
--   daily_jobs_runs.trigger           also allows 'file' (started by a new file in the folder).
--   daily_jobs_deliveries.channel     also allows 'whatsapp'.

ALTER TABLE daily_jobs_runs ADD COLUMN IF NOT EXISTS source_files TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE daily_jobs_runs DROP CONSTRAINT IF EXISTS daily_jobs_runs_trigger_check;
ALTER TABLE daily_jobs_runs ADD CONSTRAINT daily_jobs_runs_trigger_check CHECK (trigger IN ('schedule', 'manual', 'file'));

ALTER TABLE daily_jobs_deliveries DROP CONSTRAINT IF EXISTS daily_jobs_deliveries_channel_check;
ALTER TABLE daily_jobs_deliveries ADD CONSTRAINT daily_jobs_deliveries_channel_check
  CHECK (channel IN ('youtube', 'telegram', 'instagram', 'email', 'whatsapp'));
