-- Retain one retry receipt on each current grant. A later exchange or device
-- revocation deletes the row and its receipt together.
ALTER TABLE refresh_tokens ADD COLUMN previous_exchange_hash TEXT;
ALTER TABLE refresh_tokens ADD COLUMN previous_expires_at INTEGER;
CREATE UNIQUE INDEX idx_refresh_previous_exchange ON refresh_tokens(previous_exchange_hash)
    WHERE previous_exchange_hash IS NOT NULL;
