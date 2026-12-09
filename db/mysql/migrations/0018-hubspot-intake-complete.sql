CREATE TABLE hubspot_company_clients (
  company_id VARCHAR(255) NOT NULL PRIMARY KEY,
  connection_id VARCHAR(255) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  client_id VARCHAR(255) NULL,
  outbound_primary BIGINT NOT NULL DEFAULT 0,
  company_name VARCHAR(255) NULL,
  source VARCHAR(32) NOT NULL,
  created_by VARCHAR(255) NOT NULL,
  created_at VARCHAR(255) NOT NULL,
  updated_by VARCHAR(255) NULL,
  updated_at VARCHAR(255) NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  KEY ix_hs_company_client (client_id),
  CONSTRAINT ck_hs_company_client CHECK (kind IN ('customer','shared') AND (kind='shared') = (client_id IS NULL) AND outbound_primary IN (0,1)
    AND (kind='customer' OR outbound_primary=0) AND source IN ('settings','intake','env_import') AND revision>0 AND CHAR_LENGTH(company_id)>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
ALTER TABLE hubspot_project_links ADD COLUMN client_source VARCHAR(32) NULL, ADD COLUMN confirmed_company_id VARCHAR(255) NULL,
  ADD COLUMN planned_due_date VARCHAR(32) NULL,
  ADD CONSTRAINT ck_hs_project_confirmation CHECK ((client_source IS NULL OR client_source IN ('mapping','project')) AND (confirmed_company_id IS NULL OR client_id IS NOT NULL));
