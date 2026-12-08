ALTER TABLE aigc_folders ADD INDEX idx_explorer_folder_parent (parent_folder_id, deleted_at), ALGORITHM=INPLACE, LOCK=NONE;
--> statement-breakpoint
ALTER TABLE aigc_files ADD INDEX idx_explorer_file_folder (folder_id, deleted_at), ALGORITHM=INPLACE, LOCK=NONE;
--> statement-breakpoint
ALTER TABLE aigc_file_versions ADD INDEX idx_explorer_version_file (file_id, version_number), ALGORITHM=INPLACE, LOCK=NONE;
