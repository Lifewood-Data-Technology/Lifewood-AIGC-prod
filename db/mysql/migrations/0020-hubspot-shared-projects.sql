-- Shared Projects (2026-12-14): let several AIGC projects share a HubSpot Project and record manual close requests.
-- Existing ledger rows keep exclusive ownership.
ALTER TABLE hubspot_project_links
  ADD COLUMN binding_model VARCHAR(16) NOT NULL DEFAULT 'exclusive',
  ADD COLUMN baseline_ticket_ids LONGTEXT NOT NULL DEFAULT ('[]'),
  ADD COLUMN complete_requested_by VARCHAR(255) NULL,
  ADD COLUMN complete_request_json LONGTEXT NULL,
  ADD CONSTRAINT ck_hs_project_baseline CHECK (JSON_VALID(baseline_ticket_ids) AND JSON_TYPE(baseline_ticket_ids)='ARRAY'),
  ADD CONSTRAINT ck_hs_project_close_req CHECK ((complete_requested_by IS NULL) = (complete_request_json IS NULL)
    AND (complete_requested_by IS NULL OR (CHAR_LENGTH(complete_requested_by)>0 AND JSON_VALID(complete_request_json) AND JSON_TYPE(complete_request_json)='OBJECT'))),
  ADD CONSTRAINT ck_hs_project_model CHECK (
    binding_model IN ('exclusive','shared') AND (binding_model='exclusive' OR (
      origin='hubspot' AND external_project_id IS NOT NULL
      AND request_id IS NULL AND project_id IS NULL
      AND client_id IS NOT NULL AND confirmed_company_id IS NOT NULL
      AND sync_state IN ('synced','pending_review','paused_recycled')
      AND (op IS NULL OR (op='project_complete' AND complete_requested_by IS NOT NULL))
    )));
--> statement-breakpoint
CREATE TABLE hubspot_project_bindings (
  project_id VARCHAR(255) NOT NULL PRIMARY KEY,
  project_link_id VARCHAR(255) NOT NULL,
  connection_id VARCHAR(255) NOT NULL,
  client_id VARCHAR(255) NOT NULL,
  auto_ticket BIGINT NOT NULL DEFAULT 0,
  bound_by VARCHAR(255) NOT NULL,
  bound_at VARCHAR(255) NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  KEY ix_hs_binding_link (project_link_id, project_id),
  CONSTRAINT ck_hs_binding CHECK (auto_ticket IN (0,1) AND revision>0 AND CHAR_LENGTH(project_id)>0 AND CHAR_LENGTH(bound_by)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
