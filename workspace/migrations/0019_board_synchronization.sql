CREATE TABLE board_sync_heads (
    corporation INTEGER PRIMARY KEY,
    sequence INTEGER NOT NULL
);

CREATE TABLE board_sync_changes (
    corporation INTEGER NOT NULL,
    sequence INTEGER NOT NULL,
    order_id TEXT NOT NULL,
    PRIMARY KEY(corporation, sequence)
) WITHOUT ROWID;

CREATE INDEX board_sync_dataset ON orders(corporation, (status IN ('COMPLETE','CANCELLED')), id);

CREATE TRIGGER board_sync_created AFTER INSERT ON orders BEGIN
    INSERT INTO board_sync_heads VALUES (NEW.corporation,1)
    ON CONFLICT(corporation) DO UPDATE SET sequence=sequence+1;
    INSERT INTO board_sync_changes SELECT corporation,sequence,NEW.id FROM board_sync_heads WHERE corporation=NEW.corporation;
    DELETE FROM board_sync_changes WHERE corporation=NEW.corporation AND sequence<=
        (SELECT sequence-2048 FROM board_sync_heads WHERE corporation=NEW.corporation);
END;

CREATE TRIGGER board_sync_changed AFTER UPDATE ON orders
WHEN NEW.revision IS NOT OLD.revision OR NEW.status IS NOT OLD.status OR NEW.assignee IS NOT OLD.assignee
    OR NEW.batches IS NOT OLD.batches OR NEW.due IS NOT OLD.due OR NEW.item IS NOT OLD.item
    OR NEW.pickup IS NOT OLD.pickup OR NEW.destination IS NOT OLD.destination OR NEW.quantity IS NOT OLD.quantity
    OR NEW.assignedTo IS NOT OLD.assignedTo OR NEW.requestedBy IS NOT OLD.requestedBy OR NEW.requester IS NOT OLD.requester
    OR NEW.plan IS NOT OLD.plan BEGIN
    INSERT INTO board_sync_heads VALUES (NEW.corporation,1)
    ON CONFLICT(corporation) DO UPDATE SET sequence=sequence+1;
    INSERT INTO board_sync_changes SELECT corporation,sequence,NEW.id FROM board_sync_heads WHERE corporation=NEW.corporation;
    DELETE FROM board_sync_changes WHERE corporation=NEW.corporation AND sequence<=
        (SELECT sequence-2048 FROM board_sync_heads WHERE corporation=NEW.corporation);
END;

CREATE TRIGGER board_sync_removed AFTER DELETE ON orders BEGIN
    INSERT INTO board_sync_heads VALUES (OLD.corporation,1)
    ON CONFLICT(corporation) DO UPDATE SET sequence=sequence+1;
    INSERT INTO board_sync_changes SELECT corporation,sequence,OLD.id FROM board_sync_heads WHERE corporation=OLD.corporation;
    DELETE FROM board_sync_changes WHERE corporation=OLD.corporation AND sequence<=
        (SELECT sequence-2048 FROM board_sync_heads WHERE corporation=OLD.corporation);
END;
