CREATE TABLE order_expenditure_events (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    project_id TEXT,
    order_revision INTEGER NOT NULL,
    request_id TEXT NOT NULL,
    classification TEXT NOT NULL CHECK (classification IN ('recorded','corrected')),
    previous TEXT CHECK (previous IS NULL OR json_valid(previous)),
    resulting TEXT NOT NULL CHECK (json_valid(resulting)),
    actor INTEGER NOT NULL,
    actor_name TEXT NOT NULL,
    reason TEXT CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 1 AND 1000),
    recorded_at TEXT NOT NULL,
    PRIMARY KEY (corporation,id),
    UNIQUE (corporation,order_id,request_id),
    UNIQUE (corporation,order_id,order_revision),
    FOREIGN KEY (corporation,order_id) REFERENCES orders(corporation,id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id),
    CHECK ((classification='recorded' AND previous IS NULL) OR
        (classification='corrected' AND previous IS NOT NULL AND reason IS NOT NULL))
) WITHOUT ROWID;

CREATE TRIGGER immutable_order_expenditure_update BEFORE UPDATE ON order_expenditure_events
BEGIN
    SELECT RAISE(ABORT,'order expenditure events are immutable');
END;

CREATE TRIGGER immutable_order_expenditure_delete BEFORE DELETE ON order_expenditure_events
BEGIN
    SELECT RAISE(ABORT,'order expenditure events are immutable');
END;

CREATE TRIGGER apply_order_expenditure AFTER INSERT ON order_expenditure_events
BEGIN
    UPDATE orders SET actual=NEW.resulting,revision=revision+1
        WHERE corporation=NEW.corporation AND id=NEW.order_id AND revision=NEW.order_revision AND actual IS NEW.previous;
    SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'order expenditure revision changed') END;
END;

CREATE TRIGGER require_order_expenditure_event BEFORE UPDATE OF actual ON orders
WHEN NEW.actual IS NOT OLD.actual AND NOT EXISTS (
    SELECT 1 FROM order_expenditure_events e WHERE e.corporation=OLD.corporation AND e.order_id=OLD.id
        AND e.order_revision=OLD.revision AND e.previous IS OLD.actual AND e.resulting IS NEW.actual)
BEGIN
    SELECT RAISE(ABORT,'order expenditure requires an audit event');
END;
