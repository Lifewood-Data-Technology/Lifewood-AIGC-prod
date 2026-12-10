-- Iteration A (2026-12-10): the day production starts on a language task (YYYY-MM-DD, the due_date convention). Set once when the
-- task first enters production (PM assignment, or the editor's first progress report); written to the HubSpot Ticket's
-- aigc_start_date when AIGC creates it. Nullable: tasks that started before this migration keep no date.
ALTER TABLE language_projects ADD COLUMN production_start_date VARCHAR(255) NULL;
