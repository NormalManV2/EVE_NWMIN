CREATE TABLE sde_catalog (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    build INTEGER NOT NULL,
    snapshot TEXT NOT NULL
);

CREATE TABLE sde_types (
    snapshot TEXT NOT NULL,
    build INTEGER NOT NULL,
    type_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL COLLATE NOCASE,
    group_id INTEGER NOT NULL,
    market_group_id INTEGER,
    published INTEGER NOT NULL CHECK (published IN (0, 1)),
    PRIMARY KEY (snapshot, type_id)
) WITHOUT ROWID;

CREATE INDEX sde_types_name ON sde_types (snapshot, name_key, type_id);
CREATE INDEX sde_types_build ON sde_types (build);
