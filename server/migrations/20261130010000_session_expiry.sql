-- The server backfills existing devices using their original login time and the
-- configured session lifetime. A subsequent config change cannot extend them.
ALTER TABLE devices ADD COLUMN session_expires_at INTEGER;
