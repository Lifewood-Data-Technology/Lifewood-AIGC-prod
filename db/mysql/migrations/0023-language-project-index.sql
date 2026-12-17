ALTER TABLE language_projects ADD INDEX idx_language_projects_project (project_id), ALGORITHM=INPLACE, LOCK=NONE;
