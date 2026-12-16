CREATE TABLE industry_market_quotes (
    region INTEGER NOT NULL,
    type_id INTEGER NOT NULL,
    bid TEXT,
    ask TEXT,
    pages INTEGER NOT NULL DEFAULT 0,
    etag TEXT,
    source_at TEXT NOT NULL,
    checked_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    retry_after TEXT,
    PRIMARY KEY (region, type_id)
) WITHOUT ROWID;
