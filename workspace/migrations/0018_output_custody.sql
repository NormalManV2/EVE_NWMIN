ALTER TABLE orders ADD COLUMN custody_tracked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN output_type_id INTEGER;
ALTER TABLE stock_adjustment_history ADD COLUMN receipt_id TEXT;

CREATE TRIGGER track_new_order_custody AFTER INSERT ON orders BEGIN
    UPDATE orders SET custody_tracked=1, output_type_id=(
        SELECT CASE WHEN count(*)=1 THEN min(t.type_id) END
        FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot
        WHERE c.id=1 AND t.name_key=lower(trim(NEW.item))
    ) WHERE corporation=NEW.corporation AND id=NEW.id;
END;

-- A conservative reversal fence. Any intervening decrease may have used the received stock.
CREATE TABLE stock_decrease_versions (
    corporation INTEGER NOT NULL, item TEXT NOT NULL COLLATE NOCASE, version INTEGER NOT NULL,
    PRIMARY KEY(corporation,item)
) WITHOUT ROWID;
CREATE TRIGGER track_stock_decrease AFTER UPDATE OF quantity ON stock WHEN NEW.quantity<OLD.quantity BEGIN
    INSERT INTO stock_decrease_versions VALUES(NEW.corporation,NEW.item,1)
    ON CONFLICT(corporation,item) DO UPDATE SET version=version+1;
END;

CREATE TABLE order_receipts (
    corporation INTEGER NOT NULL, id TEXT NOT NULL, order_id TEXT NOT NULL, request_id TEXT NOT NULL,
    request TEXT NOT NULL CHECK(json_valid(request)), order_revision INTEGER NOT NULL,
    project_id TEXT, task_id TEXT, plan_revision INTEGER,
    type_id INTEGER NOT NULL, item TEXT NOT NULL COLLATE NOCASE, expected INTEGER,
    received INTEGER NOT NULL, accepted INTEGER NOT NULL,
    classification TEXT NOT NULL CHECK(classification IN ('credit','custody','reconcile','dispute','correction','resolution')),
    discrepancy TEXT CHECK(discrepancy IN ('excess','missing','rejected','other')),
    adjustment_sequence INTEGER REFERENCES stock_adjustment_history(sequence),
    corrects TEXT, decrease_version INTEGER NOT NULL,
    actor INTEGER NOT NULL, actor_name TEXT NOT NULL, recorded_at TEXT NOT NULL,
    location TEXT NOT NULL, reason TEXT NOT NULL,
    PRIMARY KEY(corporation,id), UNIQUE(corporation,order_id,request_id),
    FOREIGN KEY(corporation,order_id) REFERENCES orders(corporation,id),
    FOREIGN KEY(corporation,corrects) REFERENCES order_receipts(corporation,id),
    CHECK((classification='correction' AND corrects IS NOT NULL AND received=accepted AND accepted<0) OR
        (classification='resolution' AND corrects IS NOT NULL AND received=0 AND accepted=0) OR
        (classification NOT IN ('correction','resolution') AND corrects IS NULL AND received>0 AND accepted BETWEEN 0 AND received)),
    CHECK((classification='reconcile')=(adjustment_sequence IS NOT NULL)),
    CHECK((classification='dispute')=(discrepancy IS NOT NULL)),
    CHECK(classification NOT IN ('custody','dispute') OR accepted=0),
    CHECK(classification NOT IN ('credit','reconcile') OR accepted>0)
);
CREATE INDEX order_receipt_output ON order_receipts(corporation,order_id,type_id);
CREATE INDEX order_receipt_adjustment ON order_receipts(adjustment_sequence) WHERE adjustment_sequence IS NOT NULL;
CREATE INDEX order_receipt_correction ON order_receipts(corporation,corrects) WHERE corrects IS NOT NULL;
CREATE UNIQUE INDEX order_receipt_resolution ON order_receipts(corporation,corrects) WHERE classification='resolution';
CREATE UNIQUE INDEX stock_adjustment_receipt ON stock_adjustment_history(corporation,receipt_id) WHERE receipt_id IS NOT NULL;

CREATE VIEW order_custody_context AS
SELECT o.corporation,o.id,o.revision,o.status,o.quantity,o.item,o.destination,o.custody_tracked,o.output_type_id,
    coalesce(o.plan->>'kind','Manufacturing') AS kind,
    CASE WHEN o.status='CANCELLED' THEN coalesce(o.cancellation_review->>'priorStatus',(SELECT e.value->>'from' FROM json_each(o.history) e WHERE e.value->>'from' IS NOT NULL ORDER BY e.key DESC LIMIT 1))
        ELSE o.status END AS physical_stage,
    (SELECT coalesce(sum(b.value->>'quantity'),0) FROM json_each(o.batches) b WHERE b.value->>'done'=1) AS finished_batches,
    (SELECT coalesce(sum(b.value->>'quantity'),0) FROM json_each(o.batches) b WHERE b.value->>'done'=0) AS open_batches,
    (SELECT coalesce(sum(e.value->>'deliveryQuantity'),0) FROM json_each(o.history) e) AS partial_deliveries,
    o.assignee,t.project_id,t.id AS task_id,t.plan_revision,t.source_job,t.details,p.status AS project_status,
    p.plan_revision AS current_plan,p.approval->>'planRevision' AS approved_plan
FROM orders o LEFT JOIN project_tasks t ON t.corporation=o.corporation AND t.order_id=o.id
LEFT JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id;

CREATE VIEW order_receipt_scope AS
SELECT o.corporation,o.id AS order_id,t.type_id,t.name AS item,o.quantity AS expected,
    CASE WHEN o.kind='Hauling' AND o.physical_stage NOT IN ('DELIVERED','COMPLETE') THEN o.partial_deliveries
        WHEN o.physical_stage IN ('READY','TRANSIT','DELIVERED','COMPLETE') THEN o.quantity ELSE o.finished_batches END AS confirmed,
    t.type_id=o.output_type_id OR o.custody_tracked=0 AS identity_confirmed
FROM order_custody_context o JOIN sde_catalog c ON c.id=1
JOIN sde_types t ON t.snapshot=c.snapshot AND t.name_key=lower(trim(o.item))
WHERE (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1
UNION ALL
SELECT o.corporation,o.id,t.type_id,t.name,output.value->>'quantity',
    CASE WHEN o.physical_stage IN ('READY','TRANSIT','DELIVERED','COMPLETE') THEN output.value->>'quantity' ELSE 0 END,1
FROM order_custody_context o CROSS JOIN json_each(o.details,'$.outputs') output
JOIN sde_catalog c ON c.id=1 JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=output.value->>'typeId'
WHERE o.source_job IS NOT NULL AND o.plan_revision=o.approved_plan AND o.kind IN ('Manufacturing','Reaction')
    AND t.name_key<>lower(trim(o.item))
    AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1;

CREATE VIEW unresolved_order_receipts AS
SELECT r.corporation,r.order_id,r.id,r.type_id,r.received-r.accepted AS disputed,coalesce(r.discrepancy,'rejected') AS discrepancy
FROM order_receipts r WHERE (r.classification='dispute' OR (r.classification='credit' AND r.received>r.accepted))
AND NOT EXISTS (SELECT 1 FROM order_receipts x WHERE x.corporation=r.corporation AND x.corrects=r.id AND x.classification='resolution');

CREATE VIEW order_custody_summary AS
SELECT o.corporation,o.id AS order_id,o.custody_tracked,o.kind,
    CASE WHEN o.kind IN ('Manufacturing','Reaction','Mining','Refining') THEN
        CASE WHEN o.physical_stage IN ('READY','TRANSIT','DELIVERED','COMPLETE') AND o.kind<>'Refining' THEN o.quantity
          WHEN o.kind<>'Refining' THEN o.finished_batches END END AS produced,
    CASE WHEN o.physical_stage='PRODUCTION' THEN o.quantity
        WHEN o.kind IN ('Manufacturing','Reaction','Mining','Refining') AND o.physical_stage='BATCHES' THEN o.open_batches+o.finished_batches ELSE 0 END AS assigned,
    CASE WHEN o.physical_stage='READY' THEN o.quantity-o.partial_deliveries ELSE 0 END AS awaiting_pickup,
    CASE WHEN o.physical_stage='TRANSIT' THEN o.quantity-o.partial_deliveries ELSE 0 END AS in_transit,
    CASE WHEN o.physical_stage IN ('DELIVERED','COMPLETE') THEN o.quantity ELSE o.partial_deliveries END AS delivered,
    coalesce(sum(r.received) FILTER (WHERE r.classification<>'dispute'),0) AS received,
    coalesce(sum(r.accepted),0) AS accepted,
    (SELECT coalesce(sum(q.disputed),0) FROM unresolved_order_receipts q
        WHERE q.corporation=o.corporation AND q.order_id=o.id) AS disputed,
    CASE WHEN o.kind='Hauling' THEN coalesce(sum(r.received) FILTER (WHERE r.classification='custody'),0)
        ELSE coalesce(sum(r.accepted),0) END AS fulfilled
FROM order_custody_context o LEFT JOIN order_receipts r ON r.corporation=o.corporation AND r.order_id=o.id
    AND r.type_id=coalesce(o.output_type_id,(SELECT s.type_id FROM order_receipt_scope s
        WHERE s.corporation=o.corporation AND s.order_id=o.id AND s.item=o.item COLLATE NOCASE))
GROUP BY o.corporation,o.id;

CREATE TRIGGER validate_order_receipt BEFORE INSERT ON order_receipts BEGIN
    SELECT RAISE(ABORT,'receipt scope changed') WHERE NOT EXISTS (
        SELECT 1 FROM order_custody_context o WHERE o.corporation=NEW.corporation AND o.id=NEW.order_id
            AND o.revision=NEW.order_revision AND o.project_id IS NEW.project_id AND o.task_id IS NEW.task_id
            AND coalesce(o.plan_revision,o.approved_plan) IS NEW.plan_revision
            AND (NEW.classification IN ('reconcile','dispute','resolution') OR o.project_status IS NULL OR o.project_status IN ('active','on_hold'))
            AND (NEW.classification IN ('reconcile','dispute','correction','resolution') OR o.plan_revision IS NULL OR o.plan_revision=o.approved_plan)
            AND CASE NEW.classification
                WHEN 'credit' THEN o.custody_tracked=1 AND o.kind IN ('Manufacturing','Reaction','Procurement','Mining','PI')
                WHEN 'custody' THEN o.kind='Hauling' AND (o.physical_stage IN ('DELIVERED','COMPLETE') OR o.partial_deliveries>0)
                WHEN 'reconcile' THEN o.kind<>'Hauling' AND o.physical_stage IN ('READY','TRANSIT','DELIVERED','COMPLETE','BATCHES')
                WHEN 'dispute' THEN o.physical_stage IN ('BATCHES','READY','TRANSIT','DELIVERED','COMPLETE')
                ELSE 1 END
    );
    SELECT RAISE(ABORT,'receipt quantity or output outside authorized scope') WHERE
        NEW.classification IN ('credit','custody','reconcile') AND NOT EXISTS (
            SELECT 1 FROM order_receipt_scope s WHERE s.corporation=NEW.corporation AND s.order_id=NEW.order_id
                AND s.type_id=NEW.type_id AND s.item=NEW.item AND s.expected=NEW.expected AND s.identity_confirmed
                AND NEW.received+(SELECT coalesce(sum(CASE WHEN r.classification='credit' AND EXISTS (
                    SELECT 1 FROM order_receipts x WHERE x.corporation=r.corporation AND x.corrects=r.id AND x.classification='resolution'
                    ) THEN r.accepted ELSE r.received END),0) FROM order_receipts r WHERE r.corporation=NEW.corporation
                    AND r.order_id=NEW.order_id AND r.type_id=NEW.type_id AND r.classification<>'dispute')<=s.confirmed
                AND (NEW.classification<>'reconcile' OR NEW.accepted=NEW.received)
        ) AND NOT (NEW.classification='reconcile' AND NEW.expected IS NULL AND EXISTS (
            SELECT 1 FROM order_custody_context o WHERE o.corporation=NEW.corporation AND o.id=NEW.order_id AND o.kind='Refining'
        ));
    SELECT RAISE(ABORT,'receipt stock adjustment unavailable') WHERE NEW.classification='reconcile' AND NOT EXISTS (
        SELECT 1 FROM stock_adjustment_history h WHERE h.sequence=NEW.adjustment_sequence AND h.corporation=NEW.corporation
            AND lower(trim(h.item))=lower(trim(NEW.item)) AND h.receipt_id IS NULL
            AND h.quantity-h.previous>=NEW.accepted+(SELECT coalesce(sum(r.accepted),0) FROM order_receipts r
                WHERE r.adjustment_sequence=h.sequence)
    );
    SELECT RAISE(ABORT,'receipt reversal requires manual reconciliation') WHERE NEW.classification='correction' AND NOT EXISTS (
        SELECT 1 FROM order_receipts r JOIN stock_balance s ON s.corporation=r.corporation AND s.item=r.item
        WHERE r.corporation=NEW.corporation AND r.id=NEW.corrects AND r.order_id=NEW.order_id AND r.classification='credit'
            AND r.type_id=NEW.type_id AND r.item=NEW.item AND r.expected=NEW.expected AND s.available>=-NEW.accepted
            AND s.quantity=s.available AND r.decrease_version+(SELECT count(*) FROM order_receipts x
                WHERE x.corporation=r.corporation AND x.corrects=r.id AND x.classification='correction')=coalesce((SELECT version FROM stock_decrease_versions
                WHERE corporation=r.corporation AND item=r.item),0)
            AND r.accepted+NEW.accepted+(SELECT coalesce(sum(x.accepted),0) FROM order_receipts x
                WHERE x.corporation=r.corporation AND x.corrects=r.id)>=0
    );
    SELECT RAISE(ABORT,'receipt requires an unresolved discrepancy for this item') WHERE NEW.classification='resolution'
        AND NOT EXISTS (SELECT 1 FROM unresolved_order_receipts r WHERE r.corporation=NEW.corporation
            AND r.order_id=NEW.order_id AND r.id=NEW.corrects AND r.type_id=NEW.type_id);
    SELECT RAISE(ABORT,'receipt requires a single stock name and representable balance')
    WHERE NEW.classification='credit' AND (
        (SELECT count(*) FROM stock WHERE corporation=NEW.corporation AND lower(trim(item))=lower(trim(NEW.item)))>1
        OR coalesce((SELECT quantity FROM stock WHERE corporation=NEW.corporation AND item=NEW.item),0)+NEW.accepted>999999999
        OR EXISTS (SELECT 1 FROM stock WHERE corporation=NEW.corporation AND lower(trim(item))=lower(trim(NEW.item)) AND item<>NEW.item)
    );
END;

CREATE TRIGGER apply_order_receipt AFTER INSERT ON order_receipts BEGIN
    INSERT INTO stock_adjustment_history(corporation,item,previous,quantity,actor,actor_name,reason,at,receipt_id)
    SELECT NEW.corporation,NEW.item,count_before,count_before+NEW.accepted,NEW.actor,NEW.actor_name,NEW.reason,NEW.recorded_at,NEW.id
    FROM (SELECT coalesce((SELECT quantity FROM stock WHERE corporation=NEW.corporation AND item=NEW.item),0) AS count_before)
    WHERE NEW.classification IN ('credit','correction');
    INSERT INTO stock(corporation,item,quantity)
        SELECT NEW.corporation,NEW.item,NEW.accepted WHERE NEW.classification='credit'
        ON CONFLICT(corporation,item) DO UPDATE SET quantity=stock.quantity+excluded.quantity;
    UPDATE stock SET quantity=quantity+NEW.accepted
    WHERE NEW.classification='correction' AND corporation=NEW.corporation AND item=NEW.item;
    UPDATE orders SET revision=revision+1,
        history=json_insert(history,'$[#]',json_object('pilot',NEW.actor,'name',NEW.actor_name,'at',NEW.recorded_at,
            'label','Output receipt: '||NEW.classification,'receiptId',NEW.id))
    WHERE corporation=NEW.corporation AND id=NEW.order_id;
END;

CREATE TRIGGER immutable_order_receipt_update BEFORE UPDATE ON order_receipts BEGIN
    SELECT RAISE(ABORT,'receipt history is immutable');
END;
CREATE TRIGGER immutable_order_receipt_delete BEFORE DELETE ON order_receipts BEGIN
    SELECT RAISE(ABORT,'receipt history is immutable');
END;

CREATE VIEW order_fulfillment AS
WITH custody AS (
SELECT o.corporation,o.id,o.status,c.produced,c.assigned,c.awaiting_pickup,c.in_transit,c.delivered,c.received,c.accepted,
    c.disputed,CASE WHEN c.kind='Refining' THEN 0 ELSE c.fulfilled END AS fulfilled,
    CASE WHEN c.kind<>'Refining' AND c.fulfilled>=o.quantity AND c.disputed=0
        AND NOT EXISTS (SELECT 1 FROM order_receipt_scope s WHERE s.corporation=o.corporation AND s.order_id=o.id
            AND s.item<>o.item COLLATE NOCASE AND s.expected>(SELECT coalesce(sum(r.accepted),0) FROM order_receipts r
                WHERE r.corporation=s.corporation AND r.order_id=s.order_id AND r.type_id=s.type_id))
    THEN 1 ELSE 0 END AS custody_confirmed
FROM orders o JOIN order_custody_summary c ON c.corporation=o.corporation AND c.order_id=o.id
)
SELECT *,status='COMPLETE' AND custody_confirmed AS fulfilled_order FROM custody;
