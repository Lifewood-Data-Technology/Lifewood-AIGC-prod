ALTER TABLE feedback
  ADD COLUMN rework_number BIGINT NULL,
  ADD COLUMN rework_reasons LONGTEXT NULL,
  ADD COLUMN rework_confirmed_email VARCHAR(254) NULL,
  ADD COLUMN rework_confirmed_at VARCHAR(255) NULL,
  ADD COLUMN rework_completed_at VARCHAR(255) NULL;
