ALTER TABLE `share_links`
  ADD `scope_type` LONGTEXT NOT NULL DEFAULT ('file'),
  ADD `language_project_id` VARCHAR(255) NULL,
  ADD `prefill_contact` BIGINT NOT NULL DEFAULT (0),
  ADD KEY `idx_share_task` (`language_project_id`),
  ADD CONSTRAINT `share_review_scope` CHECK ((scope_type = 'file' AND language_project_id IS NULL) OR (scope_type = 'language_task' AND language_project_id IS NOT NULL)),
  ADD CONSTRAINT `share_review_prefill` CHECK (prefill_contact = 0 OR (prefill_contact = 1 AND password_hash IS NOT NULL AND scope_type = 'language_task'));
--> statement-breakpoint
CREATE TABLE `share_review_releases` (
  `file_version_id` VARCHAR(255) NOT NULL PRIMARY KEY,
  `project_id` VARCHAR(255) NOT NULL,
  `language_project_id` VARCHAR(255) NOT NULL,
  `client_release_notes` LONGTEXT NOT NULL,
  `revision` BIGINT NOT NULL,
  `updated_by` VARCHAR(255) NOT NULL,
  `updated_at` VARCHAR(255) NOT NULL,
  KEY `idx_review_release_task` (`language_project_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE `share_review_comments` (
  `id` VARCHAR(255) NOT NULL PRIMARY KEY,
  `project_id` VARCHAR(255) NOT NULL,
  `language_project_id` VARCHAR(255) NOT NULL,
  `file_version_id` VARCHAR(255) NOT NULL,
  `parent_comment_id` VARCHAR(255) NULL,
  `share_link_id` VARCHAR(255) NULL,
  `author_type` LONGTEXT NOT NULL,
  `author_account_email` VARCHAR(254) NULL,
  `author_display_name` LONGTEXT NOT NULL,
  `author_contact_email` VARCHAR(254) NULL,
  `visibility` LONGTEXT NOT NULL DEFAULT ('public'),
  `timecode_seconds` BIGINT NULL,
  `body` LONGTEXT NOT NULL,
  `created_at` VARCHAR(255) NOT NULL,
  `updated_at` VARCHAR(255) NOT NULL,
  `deleted_at` VARCHAR(255) NULL,
  KEY `idx_review_task_visibility` (`language_project_id`, `visibility`(191), `created_at`),
  KEY `idx_review_version_time` (`file_version_id`, `created_at`),
  KEY `idx_review_parent` (`parent_comment_id`),
  CONSTRAINT `review_comment_visibility` CHECK (visibility IN ('public','internal')),
  CONSTRAINT `review_comment_author` CHECK ((author_type='customer' AND author_account_email IS NULL AND share_link_id IS NOT NULL AND visibility='public') OR (author_type IN ('sales','pm') AND author_account_email IS NOT NULL AND share_link_id IS NULL AND author_contact_email IS NULL)),
  CONSTRAINT `review_time_positive` CHECK (timecode_seconds IS NULL OR timecode_seconds >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TABLE `share_review_receipts` (
  `id` VARCHAR(255) NOT NULL PRIMARY KEY,
  `project_id` VARCHAR(255) NOT NULL,
  `language_project_id` VARCHAR(255) NOT NULL,
  `file_version_id` VARCHAR(255) NULL,
  `share_link_id` VARCHAR(255) NULL,
  `actor_hash` VARCHAR(255) NOT NULL,
  `request_hash` VARCHAR(255) NOT NULL,
  `action` LONGTEXT NOT NULL,
  `result_id` VARCHAR(255) NOT NULL,
  `result_revision` BIGINT NULL,
  `created_at` VARCHAR(255) NOT NULL,
  KEY `idx_review_receipt_task` (`language_project_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
--> statement-breakpoint
CREATE TRIGGER trg_share_links_review_insert BEFORE INSERT ON share_links FOR EACH ROW
BEGIN
  IF NEW.scope_type='language_task' THEN
    IF NOT EXISTS (SELECT 1 FROM language_projects lp
    JOIN projects p ON p.id=lp.project_id
    JOIN clients c ON c.id=p.client_id
    WHERE lp.id=NEW.language_project_id AND p.id=NEW.project_id
      AND p.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'Disabled'
      AND lp.status<>'已终止' AND p.status<>'已终止'
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',c.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Task review is unavailable';
  END IF;
    IF NOT EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=NEW.file_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review version is unavailable';
  END IF;
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_links_review_update BEFORE UPDATE ON share_links FOR EACH ROW
BEGIN
  IF (NOT (NEW.scope_type <=> OLD.scope_type) OR
     NOT (NEW.language_project_id <=> OLD.language_project_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review identity cannot be changed';
  END IF;
  IF (OLD.scope_type='language_task') AND (NOT (NEW.id <=> OLD.id) OR
     NOT (NEW.project_id <=> OLD.project_id) OR
     NOT (NEW.file_id <=> OLD.file_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review identity cannot be changed';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_releases_review_insert BEFORE INSERT ON share_review_releases FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM language_projects lp
    JOIN projects p ON p.id=lp.project_id
    JOIN clients c ON c.id=p.client_id
    WHERE lp.id=NEW.language_project_id AND p.id=NEW.project_id
      AND p.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'Disabled'
      AND lp.status<>'已终止' AND p.status<>'已终止'
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',c.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Task review is unavailable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=NEW.file_version_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review version is unavailable';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_releases_review_update BEFORE UPDATE ON share_review_releases FOR EACH ROW
BEGIN
  IF (NOT (NEW.project_id <=> OLD.project_id) OR
     NOT (NEW.language_project_id <=> OLD.language_project_id) OR
     NOT (NEW.file_version_id <=> OLD.file_version_id)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review identity cannot be changed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM language_projects lp
    JOIN projects p ON p.id=lp.project_id
    JOIN clients c ON c.id=p.client_id
    WHERE lp.id=NEW.language_project_id AND p.id=NEW.project_id
      AND p.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'Disabled'
      AND lp.status<>'已终止' AND p.status<>'已终止'
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',c.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Task review is unavailable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=NEW.file_version_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review version is unavailable';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_comments_review_insert BEFORE INSERT ON share_review_comments FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM language_projects lp
    JOIN projects p ON p.id=lp.project_id
    JOIN clients c ON c.id=p.client_id
    WHERE lp.id=NEW.language_project_id AND p.id=NEW.project_id
      AND p.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'Disabled'
      AND lp.status<>'已终止' AND p.status<>'已终止'
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',c.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Task review is unavailable';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=NEW.file_version_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review version is unavailable';
  END IF;
  IF NEW.share_link_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM share_links sl
    WHERE sl.id=NEW.share_link_id AND sl.scope_type='language_task'
      AND sl.project_id=NEW.project_id AND sl.language_project_id=NEW.language_project_id
      AND sl.enabled=1 AND sl.expires_at>CONCAT(DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.'),LEFT(DATE_FORMAT(UTC_TIMESTAMP(3),'%f'),3),'Z')
      AND EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=sl.file_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Source share is unavailable';
  END IF;
  IF NEW.parent_comment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM share_review_comments parent WHERE parent.id=NEW.parent_comment_id
      AND parent.parent_comment_id IS NULL AND parent.deleted_at IS NULL
      AND parent.project_id=NEW.project_id AND parent.language_project_id=NEW.language_project_id
      AND parent.file_version_id=NEW.file_version_id AND parent.visibility=NEW.visibility) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review parent is unavailable';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_comments_review_update BEFORE UPDATE ON share_review_comments FOR EACH ROW
BEGIN
  IF (NOT (NEW.id <=> OLD.id) OR
     NOT (NEW.project_id <=> OLD.project_id) OR
     NOT (NEW.language_project_id <=> OLD.language_project_id) OR
     NOT (NEW.file_version_id <=> OLD.file_version_id) OR
     NOT (NEW.parent_comment_id <=> OLD.parent_comment_id) OR
     NOT (NEW.share_link_id <=> OLD.share_link_id) OR
     NOT (NEW.author_type <=> OLD.author_type) OR
     NOT (NEW.author_account_email <=> OLD.author_account_email) OR
     NOT (NEW.author_display_name <=> OLD.author_display_name) OR
     NOT (NEW.author_contact_email <=> OLD.author_contact_email) OR
     NOT (NEW.visibility <=> OLD.visibility) OR
     NOT (NEW.body <=> OLD.body) OR
     NOT (NEW.timecode_seconds <=> OLD.timecode_seconds) OR
     NOT (NEW.created_at <=> OLD.created_at)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review identity cannot be changed';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_receipts_review_insert BEFORE INSERT ON share_review_receipts FOR EACH ROW
BEGIN
  IF NOT EXISTS (SELECT 1 FROM language_projects lp
    JOIN projects p ON p.id=lp.project_id
    JOIN clients c ON c.id=p.client_id
    WHERE lp.id=NEW.language_project_id AND p.id=NEW.project_id
      AND p.deleted_at IS NULL AND c.deleted_at IS NULL AND c.status<>'Disabled'
      AND lp.status<>'已终止' AND p.status<>'已终止'
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',c.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Task review is unavailable';
  END IF;
  IF NEW.file_version_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM project_files pf JOIN aigc_file_versions v ON v.id=pf.id
    JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=pf.language_project_id
    JOIN aigc_folders d ON d.id=f.folder_id AND d.language_project_id=pf.language_project_id
    WHERE pf.id=NEW.file_version_id AND pf.project_id=NEW.project_id
      AND pf.language_project_id=NEW.language_project_id AND pf.deleted_at IS NULL
      AND pf.status<>'deleted' AND f.deleted_at IS NULL AND f.status<>'deleted' AND d.deleted_at IS NULL
      AND (d.project_id IS NULL OR d.project_id=pf.project_id)
      AND EXISTS (
        WITH RECURSIVE ancestors(id,parent_folder_id,deleted_at) AS (
          SELECT leaf.id,leaf.parent_folder_id,leaf.deleted_at FROM aigc_folders leaf WHERE leaf.id=f.folder_id
          UNION DISTINCT
          SELECT parent.id,parent.parent_folder_id,parent.deleted_at
          FROM aigc_folders parent JOIN ancestors child ON parent.id=child.parent_folder_id
        )
        SELECT COUNT(*) FROM ancestors
        HAVING MAX(deleted_at IS NOT NULL)=0 AND MAX(parent_folder_id IS NULL)=1
      )
      AND NOT EXISTS (SELECT 1 FROM business_deletion_locks dl
        WHERE dl.scope_id IN (CONCAT('version:',pf.id),CONCAT('file:',f.id)) FOR SHARE)
    FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review version is unavailable';
  END IF;
  IF NEW.share_link_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM share_links sl
    WHERE sl.id=NEW.share_link_id AND sl.scope_type='language_task'
      AND sl.project_id=NEW.project_id AND sl.language_project_id=NEW.language_project_id FOR SHARE) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Source share is unavailable';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER trg_share_review_receipts_review_update BEFORE UPDATE ON share_review_receipts FOR EACH ROW
BEGIN
  IF (NOT (NEW.id <=> OLD.id) OR
     NOT (NEW.project_id <=> OLD.project_id) OR
     NOT (NEW.language_project_id <=> OLD.language_project_id) OR
     NOT (NEW.file_version_id <=> OLD.file_version_id) OR
     NOT (NEW.share_link_id <=> OLD.share_link_id) OR
     NOT (NEW.actor_hash <=> OLD.actor_hash) OR
     NOT (NEW.request_hash <=> OLD.request_hash) OR
     NOT (NEW.action <=> OLD.action) OR
     NOT (NEW.result_id <=> OLD.result_id) OR
     NOT (NEW.result_revision <=> OLD.result_revision) OR
     NOT (NEW.created_at <=> OLD.created_at)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Review identity cannot be changed';
  END IF;
END;
