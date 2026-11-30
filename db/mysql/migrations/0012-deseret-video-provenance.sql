ALTER TABLE deseret_project_links
  ADD COLUMN imported_video_ids LONGTEXT NULL,
  ADD COLUMN pending_aspect_video_ids LONGTEXT NULL;
