ALTER TABLE sde_catalog ADD COLUMN release TEXT;

-- Protect the combined snapshot from older item-only import files and stale releases.
CREATE TRIGGER sde_catalog_release_order BEFORE UPDATE ON sde_catalog
WHEN OLD.release IS NOT NULL AND NEW.snapshot <> OLD.snapshot AND (NEW.release IS NULL OR NEW.release <= OLD.release)
BEGIN
    SELECT RAISE(IGNORE);
END;

CREATE TABLE sde_blueprints (
    snapshot TEXT NOT NULL,
    type_id INTEGER NOT NULL,
    max_production_limit INTEGER,
    PRIMARY KEY (snapshot, type_id)
) WITHOUT ROWID;

CREATE TABLE sde_blueprint_activities (
    snapshot TEXT NOT NULL,
    blueprint_type_id INTEGER NOT NULL,
    activity TEXT NOT NULL,
    duration_seconds INTEGER NOT NULL,
    PRIMARY KEY (snapshot, blueprint_type_id, activity),
    FOREIGN KEY (snapshot, blueprint_type_id) REFERENCES sde_blueprints ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE sde_blueprint_entries (
    snapshot TEXT NOT NULL,
    blueprint_type_id INTEGER NOT NULL,
    activity TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('materials', 'products', 'skills')),
    position INTEGER NOT NULL,
    type_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    probability REAL,
    PRIMARY KEY (snapshot, blueprint_type_id, activity, kind, position),
    FOREIGN KEY (snapshot, blueprint_type_id, activity) REFERENCES sde_blueprint_activities ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX sde_blueprint_products ON sde_blueprint_entries (snapshot, type_id, activity, blueprint_type_id)
    WHERE kind = 'products';

CREATE TABLE corporate_blueprints (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    blueprint_type_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('original', 'copy')),
    me INTEGER NOT NULL CHECK (me BETWEEN 0 AND 10),
    te INTEGER NOT NULL CHECK (te BETWEEN 0 AND 20),
    remaining_runs INTEGER,
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 2147483647),
    location TEXT NOT NULL,
    custodian INTEGER,
    status TEXT NOT NULL CHECK (status IN ('available', 'reserved', 'in_use', 'unavailable')),
    notes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    CHECK ((kind = 'original' AND remaining_runs IS NULL) OR
        (kind = 'copy' AND quantity = 1 AND remaining_runs IS NOT NULL AND remaining_runs BETWEEN 1 AND 2147483647)),
    PRIMARY KEY (corporation, id)
) WITHOUT ROWID;

CREATE INDEX corporate_blueprints_active ON corporate_blueprints (corporation, blueprint_type_id)
    WHERE archived_at IS NULL;
