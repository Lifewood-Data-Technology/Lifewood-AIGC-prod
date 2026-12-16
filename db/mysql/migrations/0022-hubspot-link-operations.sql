-- Link operations (2026-12-16, many-to-one Spec design 3.6/6.5): the server records each attempt to link AIGC projects to a
-- HubSpot Project before the link is sent, so any page can find an attempt whose result is unknown and void it. One row per
-- project of an attempt. An ended attempt is kept and never opened again; rows go only with their project.
CREATE TABLE hubspot_link_operations (
  operation_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(255) NOT NULL,
  project_link_id VARCHAR(255) NOT NULL,
  connection_id VARCHAR(255) NOT NULL,
  actor_email VARCHAR(255) NOT NULL,
  project_count BIGINT NOT NULL,
  projects_digest VARCHAR(64) NOT NULL,
  request_digest VARCHAR(64) NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'open',
  opened_ms BIGINT NOT NULL,
  expires_ms BIGINT NOT NULL,
  ended_ms BIGINT NULL,
  __uq_open BINARY(32) GENERATED ALWAYS AS (IF(state='open',UNHEX(SHA2(CAST(JSON_ARRAY(project_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)) STORED,
  PRIMARY KEY (operation_id, project_id),
  UNIQUE KEY uq_hs_link_op_open (__uq_open),
  KEY ix_hs_link_op_project (project_id, opened_ms),
  CONSTRAINT ck_hs_link_op CHECK (state IN ('open','linked','refused','voided') AND CHAR_LENGTH(operation_id)>=8 AND CHAR_LENGTH(operation_id)<=64 AND CHAR_LENGTH(project_id)>0 AND CHAR_LENGTH(actor_email)>0 AND project_count>=1 AND project_count<=20 AND CHAR_LENGTH(projects_digest)=64 AND (request_digest IS NULL OR CHAR_LENGTH(request_digest)=64) AND expires_ms>opened_ms AND (state='open')=(ended_ms IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
