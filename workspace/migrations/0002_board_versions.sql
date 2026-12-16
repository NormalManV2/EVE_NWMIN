CREATE TABLE board_versions (
    corporation INTEGER PRIMARY KEY,
    version INTEGER NOT NULL
);

INSERT INTO board_versions SELECT DISTINCT corporation, 1 FROM orders;

CREATE TRIGGER on_order_created AFTER INSERT ON orders BEGIN
    INSERT INTO board_versions VALUES (NEW.corporation, 1)
    ON CONFLICT(corporation) DO UPDATE SET version = version + 1;
END;

CREATE TRIGGER on_order_changed AFTER UPDATE ON orders BEGIN
    UPDATE board_versions SET version = version + 1 WHERE corporation = NEW.corporation;
END;
