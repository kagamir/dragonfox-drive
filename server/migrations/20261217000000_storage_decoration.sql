-- The user preference is copied at creation, before the first resumable PUT.
-- NULL object_layout identifies chunks from the previous sharded layout.
ALTER TABLE users ADD COLUMN storage_decoration TEXT;
ALTER TABLE files ADD COLUMN storage_decoration TEXT;
ALTER TABLE file_chunks ADD COLUMN object_layout TEXT;
CREATE INDEX idx_legacy_chunks ON file_chunks(file_id, idx) WHERE object_layout IS NULL;

-- Only unpublished or retired generations are present here. A durable record
-- precedes writing any piece. Publishing removes it in the same transaction
-- that changes the visible layout. FK cascades on single and batch deletes
-- must also preserve the information needed to remove flat objects.
-- Empty layout is reserved for retiring a legacy chunk, addressed by UUID and index.
CREATE TABLE object_cleanup (
    file_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    layout TEXT NOT NULL,
    staging INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (file_id, idx, layout)
) WITHOUT ROWID;

CREATE TRIGGER retire_replaced_objects AFTER UPDATE OF object_layout ON file_chunks
WHEN OLD.object_layout IS NOT NEW.object_layout
BEGIN
    INSERT INTO object_cleanup(file_id, idx, layout)
    VALUES (OLD.file_id, OLD.idx, COALESCE(OLD.object_layout, ''));
END;

CREATE TRIGGER retire_deleted_objects AFTER DELETE ON file_chunks
BEGIN
    INSERT INTO object_cleanup(file_id, idx, layout)
    VALUES (OLD.file_id, OLD.idx, COALESCE(OLD.object_layout, ''));
END;
