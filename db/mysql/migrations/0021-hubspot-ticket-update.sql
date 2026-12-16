-- Ticket updates (2026-12-14): allow queued updates to backfill a HubSpot Ticket's production start date.
ALTER TABLE hubspot_sync_jobs DROP CHECK hubspot_sync_jobs_chk_6,
  ADD CONSTRAINT ck_hs_job_operation CHECK (operation IN ('create','patch','note','update'));
