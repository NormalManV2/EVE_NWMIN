CREATE TABLE production_facilities (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    profile TEXT NOT NULL CHECK (json_valid(profile)),
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (corporation, id)
) WITHOUT ROWID;

CREATE TABLE industry_reference_cache (
    feed TEXT PRIMARY KEY,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    etag TEXT,
    source_at TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    retry_after TEXT
) WITHOUT ROWID;
