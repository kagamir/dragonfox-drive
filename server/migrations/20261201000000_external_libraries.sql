-- Each active row contains a client-encrypted configuration and file catalog.
-- A deleted ID is retained to reject a replayed create against the same ID.
CREATE TABLE external_libraries (
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id          TEXT NOT NULL,
    revision    INTEGER NOT NULL CHECK (revision > 0),
    nonce       TEXT,
    ciphertext  TEXT,
    PRIMARY KEY (user_id, id),
    CHECK ((nonce IS NULL) = (ciphertext IS NULL))
) WITHOUT ROWID;

CREATE INDEX idx_external_libraries_active ON external_libraries(user_id, id)
    WHERE ciphertext IS NOT NULL;
