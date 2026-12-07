ALTER TABLE hubspot_object_links DROP CHECK hubspot_object_links_chk_2, DROP CHECK hubspot_object_links_chk_6,
  ADD CONSTRAINT ck_hs_origin_target CHECK (external_object_id IS NOT NULL OR (binding_mode='aigc_origin' AND (request_id IS NOT NULL OR language_project_id IS NOT NULL))),
  ADD CONSTRAINT ck_hs_origin_owner CHECK (binding_mode<>'aigc_origin' OR request_id IS NOT NULL OR language_project_id IS NOT NULL);
--> statement-breakpoint
ALTER TABLE hubspot_object_links DROP INDEX uq_hs_origin, DROP COLUMN __uq_origin;
--> statement-breakpoint
ALTER TABLE hubspot_object_links ADD COLUMN __uq_origin BINARY(32) GENERATED ALWAYS AS
    (IF(binding_mode='aigc_origin',UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,request_id,IF(request_id IS NULL,language_project_id,NULL)) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  ADD UNIQUE KEY uq_hs_origin (__uq_origin);
--> statement-breakpoint
ALTER TABLE hubspot_project_links ADD COLUMN op VARCHAR(32) NULL, ADD COLUMN op_state VARCHAR(32) NULL, ADD COLUMN op_payload_json LONGTEXT NULL,
  ADD COLUMN op_attempts BIGINT NOT NULL DEFAULT 0, ADD COLUMN op_next_ms BIGINT NULL, ADD COLUMN op_lease_owner VARCHAR(255) NULL,
  ADD COLUMN op_lease_until_ms BIGINT NULL, ADD COLUMN op_dispatched_ms BIGINT NULL, ADD COLUMN op_result_code VARCHAR(64) NULL,
  ADD COLUMN released_ticket_ids LONGTEXT NOT NULL DEFAULT ('[]'), ADD COLUMN base_request_revision BIGINT NULL, ADD COLUMN base_plan_version BIGINT NULL,
  ADD CONSTRAINT ck_hs_project_released CHECK (JSON_VALID(released_ticket_ids)),
  ADD CONSTRAINT ck_hs_project_op CHECK ((op IS NULL) = (op_state IS NULL) AND (op IS NULL OR op IN ('project_create','project_complete'))),
  ADD CONSTRAINT ck_hs_project_op_state CHECK (op_state IS NULL OR op_state IN ('pending','running','retry','applied','uncertain','blocked')),
  ADD CONSTRAINT ck_hs_project_op_lease CHECK ((op_lease_owner IS NULL) = (op_lease_until_ms IS NULL) AND (op_state='running') = (op_lease_owner IS NOT NULL)),
  ADD CONSTRAINT ck_hs_project_op_dispatch CHECK (op_state IS NULL OR op_state<>'uncertain' OR op_dispatched_ms IS NOT NULL),
  ADD CONSTRAINT ck_hs_project_op_payload CHECK (op_payload_json IS NULL OR JSON_VALID(op_payload_json));
