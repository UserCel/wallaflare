-- Migration 0007: Add bookmark and indexed hashed_url columns to entries
ALTER TABLE entries ADD COLUMN bookmark TEXT;
ALTER TABLE entries ADD COLUMN hashed_url TEXT;
CREATE INDEX IF NOT EXISTS idx_entries_hashed_url ON entries(hashed_url);
