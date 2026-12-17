ALTER TABLE orders ADD COLUMN cancellation_review TEXT CHECK (cancellation_review IS NULL OR json_valid(cancellation_review));

CREATE VIEW order_cancellation_commitments AS
SELECT o.corporation,o.id AS order_id,'legacy' AS kind,r.key AS line_id,r.key AS item,r.value AS quantity
FROM orders o CROSS JOIN json_each(o.reserved) r WHERE o.status NOT IN ('COMPLETE','CANCELLED')
UNION ALL
SELECT a.corporation,a.order_id,a.kind,a.id,a.stock_name,a.quantity
FROM resource_allocations a WHERE a.status='reserved' AND a.order_id IS NOT NULL
UNION ALL
SELECT a.corporation,w.order_id,a.kind,a.id,'Blueprint type '||a.type_id,a.quantity FROM work_proposals w
JOIN resource_allocations a ON a.corporation=w.corporation AND a.id=w.blueprint_allocation_id
WHERE w.order_id IS NOT NULL AND a.status='reserved';

CREATE TRIGGER require_cancellation_review BEFORE UPDATE OF status ON orders
WHEN NEW.status='CANCELLED' AND OLD.status NOT IN ('COMPLETE','CANCELLED') BEGIN
    SELECT RAISE(ABORT,'cancellation requires reconciliation')
    WHERE NEW.cancellation_review IS NULL
      AND (OLD.status NOT IN ('REQUESTED','APPROVED') OR EXISTS (
          SELECT 1 FROM json_each(OLD.history) WHERE value->>'label'='Release job' OR value->>'label' GLOB 'Release [0-9]*'))
      AND EXISTS (SELECT 1 FROM order_cancellation_commitments c WHERE c.corporation=OLD.corporation AND c.order_id=OLD.id);

    SELECT RAISE(ABORT,'cancellation commitments changed')
    WHERE NEW.cancellation_review IS NOT NULL AND (
      (SELECT count(*) FROM json_each(NEW.cancellation_review,'$.lines')) <>
        (SELECT count(*) FROM order_cancellation_commitments c WHERE c.corporation=OLD.corporation AND c.order_id=OLD.id)
      OR EXISTS (SELECT 1 FROM order_cancellation_commitments c WHERE c.corporation=OLD.corporation AND c.order_id=OLD.id
          AND 1<>(SELECT count(*) FROM json_each(NEW.cancellation_review,'$.lines') j
              WHERE j.value->>'kind'=c.kind AND j.value->>'id'=c.line_id AND j.value->>'quantity'=c.quantity
              AND typeof(j.value->>'consumed')='integer'
              AND j.value->>'consumed' BETWEEN 0 AND CASE c.kind WHEN 'original' THEN 0 ELSE c.quantity END)));
END;

DROP VIEW project_legacy_commitments;
CREATE VIEW project_legacy_commitments AS
SELECT o.corporation,t.project_id,o.id AS order_id,o.status,s.type_id,j.key AS item,CAST(j.value AS INTEGER) AS quantity
FROM project_tasks t JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
CROSS JOIN json_each(o.reserved) j CROSS JOIN sde_catalog c ON c.id=1
CROSS JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(j.key))
WHERE o.status<>'CANCELLED' AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1
UNION ALL
SELECT o.corporation,t.project_id,o.id,'CANCELLED',s.type_id,j.value->>'id',j.value->>'consumed'
FROM project_tasks t JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
CROSS JOIN json_each(o.cancellation_review,'$.lines') j CROSS JOIN sde_catalog c ON c.id=1
CROSS JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(j.value->>'id'))
WHERE o.status='CANCELLED' AND j.value->>'kind'='legacy' AND j.value->>'consumed'>0
AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1;

DROP TRIGGER settle_order_stock;
CREATE TRIGGER settle_order_stock AFTER UPDATE OF status ON orders
WHEN OLD.status NOT IN ('COMPLETE','CANCELLED') AND NEW.status IN ('COMPLETE','CANCELLED')
    AND NEW.cancellation_review IS NULL BEGIN
    UPDATE resource_allocations SET status=CASE NEW.status WHEN 'COMPLETE' THEN 'consumed' ELSE 'released' END,
        action=CASE NEW.status WHEN 'COMPLETE' THEN 'order_consumed' ELSE 'order_released' END, reason='Linked work order '||lower(NEW.status),
        actor=coalesce(NEW.history->'$[#-1]'->>'pilot',NEW.requester), actor_name=coalesce(NEW.history->'$[#-1]'->>'name',NEW.requestedBy),
        updated_at=coalesce(NEW.history->'$[#-1]'->>'at',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE corporation=NEW.corporation AND order_id=NEW.id AND status='reserved';
    UPDATE stock SET quantity=quantity-(SELECT sum(r.value) FROM json_each(NEW.reserved) r WHERE r.key=stock.item COLLATE NOCASE)
        WHERE NEW.status='COMPLETE' AND corporation=NEW.corporation AND item IN (SELECT key FROM json_each(NEW.reserved));
END;

DROP TRIGGER settle_order_blueprint;
CREATE TRIGGER settle_order_blueprint AFTER UPDATE OF status ON orders
WHEN OLD.status NOT IN ('COMPLETE','CANCELLED') AND NEW.status IN ('COMPLETE','CANCELLED')
    AND NEW.cancellation_review IS NULL BEGIN
    UPDATE resource_allocations SET status=CASE WHEN NEW.status='COMPLETE' AND kind='copy' THEN 'consumed' ELSE 'released' END,
        action=CASE NEW.status WHEN 'COMPLETE' THEN 'order_blueprint_fulfilled' ELSE 'order_blueprint_released' END,
        reason='Linked work order '||lower(NEW.status),
        actor=coalesce(NEW.history->'$[#-1]'->>'pilot',NEW.requester), actor_name=coalesce(NEW.history->'$[#-1]'->>'name',NEW.requestedBy),
        updated_at=coalesce(NEW.history->'$[#-1]'->>'at',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE corporation=NEW.corporation AND status='reserved' AND id=(
            SELECT blueprint_allocation_id FROM work_proposals WHERE corporation=NEW.corporation AND order_id=NEW.id);
END;

CREATE TRIGGER reconcile_cancelled_order AFTER UPDATE OF status ON orders
WHEN OLD.status NOT IN ('COMPLETE','CANCELLED') AND NEW.status='CANCELLED' AND NEW.cancellation_review IS NOT NULL BEGIN
    -- Keep the released portion as its own terminal line. The original line and its history retain the consumed portion.
    INSERT INTO resource_allocations
        (corporation,id,project_id,plan_revision,task_id,job_id,order_id,kind,type_id,stock_name,blueprint_id,quantity,
         approved_limit,status,purpose,created_by,actor,actor_name,action,reason,created_at,updated_at,request_id)
    SELECT a.corporation,j.value->>'splitId',a.project_id,a.plan_revision,a.task_id,a.job_id,a.order_id,a.kind,a.type_id,
        a.stock_name,a.blueprint_id,a.quantity-(j.value->>'consumed'),a.approved_limit,'released',a.purpose,a.created_by,
        NEW.cancellation_review->>'pilot',NEW.cancellation_review->>'name','cancellation_recovered',NEW.cancellation_review->>'reason',
        NEW.cancellation_review->>'at',NEW.cancellation_review->>'at',NEW.id
    FROM json_each(NEW.cancellation_review,'$.lines') j JOIN resource_allocations a
        ON a.corporation=NEW.corporation AND a.id=j.value->>'id' AND a.kind=j.value->>'kind'
    WHERE j.value->>'consumed' BETWEEN 1 AND a.quantity-1;

    UPDATE resource_allocations SET
        status=CASE WHEN j.value->>'consumed'>0 THEN 'consumed' ELSE 'released' END,
        quantity=CASE WHEN j.value->>'consumed'>0 THEN j.value->>'consumed' ELSE resource_allocations.quantity END,
        actor=NEW.cancellation_review->>'pilot',actor_name=NEW.cancellation_review->>'name',
        action=CASE WHEN j.value->>'consumed'>0 THEN 'cancellation_consumed' ELSE 'cancellation_recovered' END,
        reason=NEW.cancellation_review->>'reason',updated_at=NEW.cancellation_review->>'at',request_id=NEW.id
    FROM json_each(NEW.cancellation_review,'$.lines') j
    WHERE resource_allocations.corporation=NEW.corporation AND resource_allocations.id=j.value->>'id'
        AND resource_allocations.kind=j.value->>'kind' AND resource_allocations.status='reserved';

    UPDATE stock SET quantity=quantity-(j.value->>'consumed')
    FROM json_each(NEW.cancellation_review,'$.lines') j
    WHERE corporation=NEW.corporation AND item=j.value->>'id' COLLATE NOCASE
        AND j.value->>'kind'='legacy' AND j.value->>'consumed'>0;
END;
