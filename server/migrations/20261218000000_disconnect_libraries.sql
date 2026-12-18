-- Keep the encrypted catalog, including file keys, when a mount is disconnected.
ALTER TABLE external_libraries ADD COLUMN disconnected INTEGER NOT NULL DEFAULT 0
    CHECK (disconnected IN (0, 1));
