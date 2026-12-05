CREATE TABLE hubspot_connections (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  portal_id VARCHAR(255) NOT NULL,
  pipeline_id VARCHAR(255) NOT NULL,
  mode VARCHAR(32) NOT NULL,
  outbound_milestones TINYINT UNSIGNED NOT NULL DEFAULT 1,
  cursor_json LONGTEXT NOT NULL,
  lease_owner VARCHAR(255) NULL,
  lease_until_ms BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  completion_revoked_revision BIGINT NOT NULL DEFAULT 0,
  singleton TINYINT NOT NULL DEFAULT 1,
  UNIQUE KEY uq_hs_singleton (singleton),
  CHECK (singleton=1),
  CHECK (mode IN ('off','readonly_poll','controlled_bidirectional')),
  CHECK (outbound_milestones BETWEEN 0 AND 7),
  CHECK (JSON_VALID(cursor_json) AND revision>0 AND completion_revoked_revision>=0),
  CHECK ((lease_owner IS NULL) = (lease_until_ms IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_object_links (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_type VARCHAR(32) NOT NULL DEFAULT 'ticket',
  external_object_id VARCHAR(255) NULL,
  hs_merged_object_ids LONGTEXT NOT NULL DEFAULT ('[]'),
  client_id VARCHAR(255) NULL,
  request_id VARCHAR(255) NULL,
  project_id VARCHAR(255) NULL,
  language_project_id VARCHAR(255) NULL,
  head_sequence_no BIGINT NULL,
  binding_mode VARCHAR(32) NOT NULL,
  sync_state VARCHAR(32) NOT NULL,
  external_due_date VARCHAR(255) NULL,
  raw_snapshot_json LONGTEXT NOT NULL,
  conflict_snapshot_json LONGTEXT NULL,
  intake_flags_json LONGTEXT NOT NULL,
  inbound_sync_hash BINARY(32) NULL,
  last_outbound_hash BINARY(32) NULL,
  remote_modified_ms BIGINT NULL,
  base_request_revision BIGINT NULL,
  base_plan_version BIGINT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  __uq_scope BINARY(32) GENERATED ALWAYS AS
    (IF(project_id IS NULL,NULL,UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,project_id,language_project_id) AS CHAR CHARACTER SET utf8mb4),256)))) STORED,
  __uq_origin BINARY(32) GENERATED ALWAYS AS
    (IF(binding_mode='aigc_origin',UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,request_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  UNIQUE KEY uq_hs_scope (__uq_scope),
  UNIQUE KEY uq_hs_origin (__uq_origin),
  UNIQUE KEY uq_hs_request (request_id),
  KEY ix_hs_project_scope (project_id,language_project_id),
  KEY ix_hs_head (head_sequence_no),
  KEY ix_hs_links (connection_id,sync_state,id),
  KEY ix_hs_customer (client_id),
  CHECK (external_object_type='ticket' AND revision>0),
  CHECK (external_object_id IS NOT NULL OR (binding_mode='aigc_origin' AND request_id IS NOT NULL)),
  CHECK (language_project_id IS NULL OR project_id IS NOT NULL),
  CHECK (head_sequence_no IS NULL OR head_sequence_no>0),
  CHECK (sync_state<>'staging' OR (request_id IS NULL AND project_id IS NULL)),
  CHECK (binding_mode<>'aigc_origin' OR request_id IS NOT NULL),
  CHECK (binding_mode IN ('auto_intake','manual_bind','aigc_origin')),
  CHECK (sync_state IN ('synced','pending_review','paused_scope_mismatch','outbox_pending','error','history_only','paused_recycled','staging')),
  CHECK (JSON_VALID(raw_snapshot_json) AND JSON_VALID(intake_flags_json) AND JSON_VALID(hs_merged_object_ids)),
  CHECK (conflict_snapshot_json IS NULL OR JSON_VALID(conflict_snapshot_json)),
  CHECK (sync_state<>'history_only' OR (binding_mode='manual_bind' AND project_id IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_object_aliases (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_type VARCHAR(32) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  link_id VARCHAR(255) NOT NULL,
  alias_kind VARCHAR(32) NOT NULL,
  __uq_alias BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,external_object_type,external_object_id) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  __uq_primary BINARY(32) GENERATED ALWAYS AS
    (IF(alias_kind='primary',UNHEX(SHA2(CAST(JSON_ARRAY(link_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  UNIQUE KEY uq_hs_alias (__uq_alias),
  UNIQUE KEY uq_hs_primary (__uq_primary),
  KEY ix_hs_alias_link (link_id,alias_kind),
  CHECK (alias_kind IN ('primary','merged') AND external_object_type='ticket' AND CHAR_LENGTH(external_object_id)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_sync_jobs (
  sequence_no BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  link_id VARCHAR(255) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  operation VARCHAR(32) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  expected_revision BIGINT NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'pending',
  attempts BIGINT NOT NULL DEFAULT 0,
  next_ms BIGINT NOT NULL,
  lease_owner VARCHAR(255) NULL,
  lease_until_ms BIGINT NULL,
  dispatched_ms BIGINT NULL,
  remote_object_id VARCHAR(255) NULL,
  result_code VARCHAR(64) NULL,
  CHECK (dispatched_ms IS NULL OR dispatched_ms>=0),
  CHECK (remote_object_id IS NULL OR (dispatched_ms IS NOT NULL AND CHAR_LENGTH(remote_object_id)>0)),
  CHECK (result_code IS NULL OR CHAR_LENGTH(result_code)>0),
  CHECK (state NOT IN ('uncertain','applied','not_applied') OR (dispatched_ms IS NOT NULL AND result_code IS NOT NULL)),
  CHECK (state NOT IN ('pending','retry','blocked','superseded') OR dispatched_ms IS NULL),
  __uq_job BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(link_id,idempotency_key) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  UNIQUE KEY uq_hs_job (__uq_job),
  KEY ix_hs_job_due (state,next_ms,sequence_no),
  KEY ix_hs_job_order (link_id,sequence_no),
  CHECK (operation IN ('create','patch','note')),
  CHECK (state IN ('pending','running','retry','applied','superseded','uncertain','blocked','not_applied')),
  CHECK ((state='running') = (lease_owner IS NOT NULL) AND (lease_owner IS NULL) = (lease_until_ms IS NULL)),
  CHECK (expected_revision>0 AND attempts>=0 AND JSON_VALID(payload_json))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_webhook_events (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  event_key VARCHAR(255) NOT NULL,
  payload_hash BINARY(32) NOT NULL,
  received_ms BIGINT NOT NULL,
  next_ms BIGINT NOT NULL,
  attempts BIGINT NOT NULL DEFAULT 0,
  state VARCHAR(32) NOT NULL,
  __uq_delivery BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,event_key) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  UNIQUE KEY uq_hs_delivery (__uq_delivery),
  KEY ix_hs_event_due (connection_id,state,next_ms),
  KEY ix_hs_event_ticket (connection_id,external_object_id),
  CHECK (attempts>=0 AND state IN ('received','applied','ignored_echo','ignored_scope','ignored_tombstone','conflict','failed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_deleted_tombstones (
  external_object_type VARCHAR(32) NOT NULL,
  external_object_id VARCHAR(255) NOT NULL,
  deleted_at VARCHAR(255) NOT NULL,
  PRIMARY KEY (external_object_type,external_object_id),
  CHECK (external_object_type='ticket' AND CHAR_LENGTH(external_object_id)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE hubspot_action_receipts (
  id VARCHAR(255) NOT NULL PRIMARY KEY,
  action VARCHAR(64) NOT NULL,
  actor_email VARCHAR(255) NOT NULL,
  receipt_id VARCHAR(255) NOT NULL,
  details_json LONGTEXT NOT NULL,
  created_at VARCHAR(64) NOT NULL,
  __uq_receipt BINARY(32) GENERATED ALWAYS AS
    (UNHEX(SHA2(CAST(JSON_ARRAY(action,actor_email,receipt_id) AS CHAR CHARACTER SET utf8mb4),256))) STORED,
  UNIQUE KEY uq_hs_action_receipt (__uq_receipt),
  CHECK (CHAR_LENGTH(action)>0 AND CHAR_LENGTH(actor_email)>0 AND CHAR_LENGTH(receipt_id)>0 AND JSON_VALID(details_json))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
