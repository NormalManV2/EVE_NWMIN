CREATE TABLE producers (
    corporation INTEGER NOT NULL,
    pilot INTEGER NOT NULL,
    name TEXT NOT NULL,
    skills TEXT NOT NULL,
    source TEXT NOT NULL,
    updated TEXT NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (corporation, pilot)
);

CREATE TABLE production_pools (
    corporation INTEGER NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    requirements TEXT NOT NULL,
    PRIMARY KEY (corporation, name)
);

CREATE VIEW eligible_producers AS
SELECT p.corporation, p.pilot, p.name, pool.name AS pool
FROM producers p JOIN production_pools pool USING (corporation)
WHERE NOT EXISTS (
    SELECT 1 FROM json_each(pool.requirements) required
    WHERE NOT EXISTS (
        SELECT 1 FROM json_each(p.skills) trained
        WHERE trained.key = required.key COLLATE NOCASE AND trained.value >= required.value
    )
);
