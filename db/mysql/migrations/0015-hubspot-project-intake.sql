ALTER TABLE hubspot_connections ADD COLUMN project_cursor_json LONGTEXT NOT NULL DEFAULT ('{}'),
  ADD CONSTRAINT ck_hs_project_cursor CHECK (JSON_VALID(project_cursor_json));
--> statement-breakpoint
CREATE TABLE hubspot_project_links (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_project_id VARCHAR(255) NULL,
  origin VARCHAR(32) NOT NULL,
  client_id VARCHAR(255) NULL,
  request_id VARCHAR(255) NULL,
  project_id VARCHAR(255) NULL,
  sync_state VARCHAR(32) NOT NULL,
  raw_snapshot_json LONGTEXT NOT NULL,
  conflict_snapshot_json LONGTEXT NULL,
  intake_flags_json LONGTEXT NOT NULL,
  inbound_sync_hash BINARY(32) NULL,
  last_outbound_hash BINARY(32) NULL,
  remote_modified_ms BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  __uq_external BINARY(32) GENERATED ALWAYS AS
    (IF(external_project_id IS NULL,NULL,UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,external_project_id) AS CHAR CHARACTER SET utf8mb4),256)))) STORED,
  UNIQUE KEY uq_hs_project_external (__uq_external),
  UNIQUE KEY uq_hs_project_request (request_id),
  UNIQUE KEY uq_hs_project_local (project_id),
  KEY ix_hs_project_links (connection_id,sync_state,id),
  CHECK (origin IN ('hubspot','aigc_origin') AND revision>0),
  CHECK (external_project_id IS NOT NULL OR (origin='aigc_origin' AND project_id IS NOT NULL)),
  CHECK (sync_state IN ('synced','pending_review','paused_scope_mismatch','outbox_pending','error','history_only','paused_recycled','staging')),
  CHECK (sync_state<>'staging' OR (request_id IS NULL AND project_id IS NULL)),
  CHECK (JSON_VALID(raw_snapshot_json) AND JSON_VALID(intake_flags_json)),
  CHECK (conflict_snapshot_json IS NULL OR JSON_VALID(conflict_snapshot_json))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
