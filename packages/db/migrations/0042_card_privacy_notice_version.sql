-- migration: expand
-- The privacy notice each card's holder accepted at signup. Version 1 told them the café sees their card and name, not
-- their number; version 2 tells them the owner and the operator also see their number and recovery email (the Members
-- page). Cards made before this migration, and by an older release (which shows version 1), keep the default 1, so the
-- Members page never shows a number or email its holder was told the café does not see.
-- Runs as cl_owner with search_path = app. cl_app's table-wide INSERT on cards covers the new column; it is never updated.

ALTER TABLE cards
  ADD COLUMN privacy_notice_version smallint NOT NULL DEFAULT 1 CHECK (privacy_notice_version BETWEEN 1 AND 100);
