ALTER TABLE corporate_blueprints ADD COLUMN consumed_runs INTEGER NOT NULL DEFAULT 0 CHECK (consumed_runs >= 0);

CREATE TABLE resource_allocations (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    plan_revision INTEGER,
    task_id TEXT,
    job_id TEXT,
    order_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('stock','original','copy')),
    type_id INTEGER NOT NULL,
    stock_name TEXT COLLATE NOCASE,
    blueprint_id TEXT,
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    approved_limit INTEGER NOT NULL CHECK (approved_limit > 0),
    status TEXT NOT NULL CHECK (status IN ('proposed','reserved','released','consumed')),
    purpose TEXT NOT NULL,
    created_by INTEGER NOT NULL,
    actor INTEGER NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    request_id TEXT,
    PRIMARY KEY (corporation,id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id),
    FOREIGN KEY (corporation,project_id,plan_revision) REFERENCES project_plans(corporation,project_id,version),
    FOREIGN KEY (corporation,project_id,task_id) REFERENCES project_tasks(corporation,project_id,id),
    FOREIGN KEY (corporation,order_id) REFERENCES orders(corporation,id),
    FOREIGN KEY (corporation,stock_name) REFERENCES stock(corporation,item),
    FOREIGN KEY (corporation,blueprint_id) REFERENCES corporate_blueprints(corporation,id),
    CHECK ((kind='stock' AND stock_name IS NOT NULL AND blueprint_id IS NULL) OR
        (kind<>'stock' AND blueprint_id IS NOT NULL AND stock_name IS NULL AND order_id IS NULL))
) WITHOUT ROWID;

CREATE INDEX allocation_project ON resource_allocations(corporation,project_id,status,type_id,kind);
CREATE INDEX allocation_stock ON resource_allocations(corporation,stock_name) WHERE status='reserved' AND kind='stock';
CREATE INDEX allocation_blueprint ON resource_allocations(corporation,blueprint_id) WHERE status='reserved' AND kind<>'stock';
CREATE INDEX allocation_order ON resource_allocations(corporation,order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX allocation_copy_exclusive ON resource_allocations(corporation,blueprint_id) WHERE status='reserved' AND kind='copy';
CREATE UNIQUE INDEX allocation_job_blueprint ON resource_allocations(corporation,project_id,plan_revision,job_id)
    WHERE status='reserved' AND job_id IS NOT NULL AND kind<>'stock';
CREATE UNIQUE INDEX allocation_active_line ON resource_allocations(corporation,project_id,kind,coalesce(stock_name COLLATE NOCASE,''),
    coalesce(blueprint_id,''),coalesce(task_id,''),coalesce(job_id,''),coalesce(order_id,'')) WHERE status IN ('proposed','reserved');

CREATE TABLE allocation_requests (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    revision INTEGER NOT NULL,
    result TEXT NOT NULL CHECK (json_valid(result)),
    PRIMARY KEY (corporation,project_id,id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id)
) WITHOUT ROWID;

CREATE TABLE allocation_history (
    sequence INTEGER PRIMARY KEY,
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    allocation_id TEXT NOT NULL,
    actor INTEGER NOT NULL,
    actor_name TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL,
    previous TEXT,
    resulting TEXT NOT NULL,
    FOREIGN KEY (corporation,allocation_id) REFERENCES resource_allocations(corporation,id)
);
CREATE INDEX allocation_history_project ON allocation_history(corporation,project_id,sequence DESC);

CREATE TABLE stock_adjustment_history (
    sequence INTEGER PRIMARY KEY, corporation INTEGER NOT NULL, item TEXT NOT NULL, previous INTEGER NOT NULL,
    quantity INTEGER NOT NULL, actor INTEGER NOT NULL, actor_name TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX stock_adjustment_corporation ON stock_adjustment_history(corporation,sequence DESC);

CREATE VIEW project_resource_scope AS
SELECT p.corporation,p.id AS project_id,CAST(r.value->>'typeId' AS INTEGER) AS type_id,
    coalesce(r.value->>'grossRequired',r.value->>'quantity') AS required
FROM corporate_projects p LEFT JOIN project_plans s ON s.corporation=p.corporation AND s.project_id=p.id AND s.version=p.plan_revision
CROSS JOIN json_each(CASE WHEN p.plan_revision IS NULL THEN p.profile->'resources' ELSE s.snapshot->'requirements' END) r
WHERE p.plan_revision IS NULL OR r.value->>'typeId' <> s.snapshot->'target'->>'typeId';

CREATE VIEW project_legacy_commitments AS
SELECT o.corporation,t.project_id,o.id AS order_id,o.status,s.type_id,j.key AS item,CAST(j.value AS INTEGER) AS quantity
FROM project_tasks t JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
JOIN sde_catalog c ON c.id=1 CROSS JOIN json_each(o.reserved) j
JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(j.key))
WHERE o.status<>'CANCELLED' AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1;

DROP VIEW stock_balance;
CREATE VIEW stock_balance AS
SELECT s.*,s.quantity-coalesce(l.quantity,0)-coalesce(a.quantity,0) AS available,
    coalesce(l.quantity,0)+coalesce(a.transferred,0) AS order_reserved,
    coalesce(a.quantity,0)-coalesce(a.transferred,0) AS project_reserved
FROM stock s LEFT JOIN (
    SELECT corporation,j.key AS item,sum(j.value) AS quantity FROM orders CROSS JOIN json_each(reserved) j
    WHERE status NOT IN ('CANCELLED','COMPLETE') GROUP BY corporation,j.key COLLATE NOCASE
) l ON l.corporation=s.corporation AND s.item=l.item COLLATE NOCASE
LEFT JOIN (
    SELECT corporation,stock_name,sum(quantity) AS quantity,sum(CASE WHEN order_id IS NOT NULL THEN quantity ELSE 0 END) AS transferred
    FROM resource_allocations WHERE status='reserved' AND kind='stock' GROUP BY corporation,stock_name
) a ON a.corporation=s.corporation AND s.item=a.stock_name;

CREATE VIEW blueprint_capacity AS
SELECT b.*,coalesce(r.quantity,0) AS reserved_capacity,
    CASE WHEN b.kind='copy' THEN b.remaining_runs-b.consumed_runs ELSE b.quantity END AS remaining_capacity,
    CASE WHEN b.archived_at IS NOT NULL OR b.status<>'available' THEN 0
         WHEN b.kind='copy' AND coalesce(r.quantity,0)>0 THEN 0
         WHEN b.kind='copy' THEN b.remaining_runs-b.consumed_runs ELSE b.quantity-coalesce(r.quantity,0) END AS available_capacity
FROM corporate_blueprints b LEFT JOIN (
    SELECT corporation,blueprint_id,sum(quantity) AS quantity FROM resource_allocations WHERE status='reserved' AND kind<>'stock'
    GROUP BY corporation,blueprint_id
) r ON r.corporation=b.corporation AND r.blueprint_id=b.id;

CREATE VIEW orders_with_allocations AS
SELECT o.*,coalesce((SELECT json_group_object(name,total) FROM (
    SELECT name,sum(quantity) AS total FROM (
        SELECT key AS name,value AS quantity FROM json_each(o.reserved)
        UNION ALL
        SELECT coalesce((SELECT key FROM json_each(o.plan,'$.materials') WHERE key=a.stock_name COLLATE NOCASE),a.stock_name),a.quantity
        FROM resource_allocations a WHERE a.corporation=o.corporation AND a.order_id=o.id
            AND a.status=CASE o.status WHEN 'COMPLETE' THEN 'consumed' WHEN 'CANCELLED' THEN 'released' ELSE 'reserved' END
    ) GROUP BY name COLLATE NOCASE
)), '{}') AS combined_reserved
FROM orders o;

-- A shared check view is used by both insertion and amendment triggers. The row is already visible,
-- so the availability views include the proposed mutation and the SQL statement can abort atomically.
CREATE VIEW invalid_reservations AS
SELECT a.corporation,a.id FROM resource_allocations a
WHERE a.status='reserved' AND (
    (a.kind='stock' AND ((SELECT available FROM stock_balance WHERE corporation=a.corporation AND item=a.stock_name)<0 OR
        (SELECT coalesce(sum(x.quantity),0) FROM resource_allocations x WHERE x.corporation=a.corporation AND x.project_id=a.project_id
            AND x.type_id=a.type_id AND x.kind='stock' AND x.status IN ('reserved','consumed'))+
        (SELECT coalesce(sum(l.quantity),0) FROM project_legacy_commitments l WHERE l.corporation=a.corporation AND l.project_id=a.project_id
            AND l.type_id=a.type_id)>coalesce((SELECT required FROM project_resource_scope p WHERE p.corporation=a.corporation
            AND p.project_id=a.project_id AND p.type_id=a.type_id),0))) OR
    (a.kind<>'stock' AND (NOT EXISTS (SELECT 1 FROM blueprint_capacity b WHERE b.corporation=a.corporation AND b.id=a.blueprint_id
        AND b.blueprint_type_id=a.type_id AND b.kind=a.kind AND b.status='available' AND b.archived_at IS NULL AND b.reserved_capacity<=b.remaining_capacity) OR
        (SELECT coalesce(sum(x.quantity),0) FROM resource_allocations x WHERE x.corporation=a.corporation AND x.project_id=a.project_id
             AND x.kind=a.kind AND x.type_id=a.type_id AND (x.status='reserved' OR (x.kind='copy' AND x.status='consumed')))>a.approved_limit)) OR
    (a.order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders o JOIN project_tasks t ON t.corporation=o.corporation AND t.order_id=o.id
        WHERE o.corporation=a.corporation AND o.id=a.order_id AND t.project_id=a.project_id AND t.id=a.task_id
        AND o.status IN ('REQUESTED','APPROVED','PRODUCTION','BATCHES') AND
        (SELECT coalesce(sum(value),0) FROM json_each(o.reserved) WHERE key=a.stock_name COLLATE NOCASE)+
        (SELECT coalesce(sum(x.quantity),0) FROM resource_allocations x WHERE x.corporation=o.corporation AND x.order_id=o.id
            AND x.stock_name=a.stock_name AND x.status='reserved')<=coalesce((SELECT value FROM json_each(o.plan,'$.materials')
            WHERE key=a.stock_name COLLATE NOCASE),0)))
);

CREATE TRIGGER allocation_insert_guard AFTER INSERT ON resource_allocations WHEN NEW.status='reserved' BEGIN
    SELECT RAISE(ABORT,'allocation conflict') WHERE EXISTS (SELECT 1 FROM invalid_reservations WHERE corporation=NEW.corporation AND id=NEW.id);
END;
CREATE TRIGGER allocation_update_guard AFTER UPDATE OF quantity,status,order_id ON resource_allocations WHEN NEW.status='reserved' BEGIN
    SELECT RAISE(ABORT,'allocation conflict') WHERE EXISTS (SELECT 1 FROM invalid_reservations WHERE corporation=NEW.corporation AND id=NEW.id);
END;
CREATE TRIGGER allocation_transition_guard BEFORE UPDATE ON resource_allocations
WHEN OLD.status IN ('released','consumed') OR (OLD.status='proposed' AND NEW.status='consumed') OR
    (OLD.status='reserved' AND NEW.status='proposed') OR (OLD.order_id IS NOT NULL AND NEW.order_id IS NOT OLD.order_id)
BEGIN
    SELECT RAISE(ABORT,'allocation conflict');
END;
CREATE TRIGGER allocation_history_created AFTER INSERT ON resource_allocations BEGIN
    INSERT INTO allocation_history(corporation,project_id,allocation_id,actor,actor_name,action,reason,at,previous,resulting)
    VALUES(NEW.corporation,NEW.project_id,NEW.id,NEW.actor,NEW.actor_name,NEW.action,NEW.reason,NEW.updated_at,NULL,
        json_object('status',NEW.status,'quantity',NEW.quantity,'orderId',NEW.order_id,'kind',NEW.kind,'typeId',NEW.type_id,'taskId',NEW.task_id,'planRevision',NEW.plan_revision));
END;
CREATE TRIGGER allocation_history_changed AFTER UPDATE ON resource_allocations BEGIN
    INSERT INTO allocation_history(corporation,project_id,allocation_id,actor,actor_name,action,reason,at,previous,resulting)
    VALUES(NEW.corporation,NEW.project_id,NEW.id,NEW.actor,NEW.actor_name,NEW.action,NEW.reason,NEW.updated_at,
        json_object('status',OLD.status,'quantity',OLD.quantity,'orderId',OLD.order_id),
        json_object('status',NEW.status,'quantity',NEW.quantity,'orderId',NEW.order_id,'kind',NEW.kind,'typeId',NEW.type_id,'taskId',NEW.task_id,'planRevision',NEW.plan_revision));
END;

CREATE TRIGGER stock_commitment_guard BEFORE UPDATE OF quantity ON stock
WHEN NEW.quantity<OLD.quantity-(SELECT available FROM stock_balance WHERE corporation=OLD.corporation AND item=OLD.item) BEGIN
    SELECT RAISE(ABORT,'stock below commitments');
END;
CREATE TRIGGER blueprint_commitment_guard BEFORE UPDATE ON corporate_blueprints
WHEN NEW.consumed_runs>coalesce(NEW.remaining_runs,0) OR EXISTS (
    SELECT 1 FROM blueprint_capacity b WHERE b.corporation=OLD.corporation AND b.id=OLD.id AND b.reserved_capacity>0
    AND (NEW.kind<>OLD.kind OR NEW.status<>'available' OR NEW.archived_at IS NOT NULL OR NEW.location<>OLD.location OR
        NEW.custodian IS NOT OLD.custodian OR NEW.me<>OLD.me OR NEW.te<>OLD.te OR
        CASE WHEN NEW.kind='copy' THEN NEW.remaining_runs-NEW.consumed_runs ELSE NEW.quantity END < b.reserved_capacity)
) BEGIN
    SELECT RAISE(ABORT,'blueprint has committed capacity');
END;

CREATE TRIGGER allocation_consume AFTER UPDATE OF status ON resource_allocations WHEN NEW.status='consumed' AND OLD.status='reserved' BEGIN
    UPDATE stock SET quantity=quantity-NEW.quantity WHERE NEW.kind='stock' AND corporation=NEW.corporation AND item=NEW.stock_name;
    UPDATE corporate_blueprints SET consumed_runs=consumed_runs+NEW.quantity,revision=revision+1,updated_at=NEW.updated_at
        WHERE NEW.kind='copy' AND corporation=NEW.corporation AND id=NEW.blueprint_id;
END;

CREATE TRIGGER allocation_transfer_version AFTER UPDATE OF order_id ON resource_allocations
WHEN NEW.order_id IS NOT NULL AND OLD.order_id IS NULL BEGIN
    UPDATE orders SET revision=revision+1 WHERE corporation=NEW.corporation AND id=NEW.order_id;
END;

CREATE TRIGGER legacy_reservation_guard AFTER UPDATE OF reserved ON orders
WHEN NEW.status NOT IN ('COMPLETE','CANCELLED') BEGIN
    SELECT RAISE(ABORT,'stock below commitments') WHERE EXISTS (SELECT 1 FROM json_each(NEW.reserved) j
        JOIN stock_balance s ON s.corporation=NEW.corporation AND s.item=j.key COLLATE NOCASE WHERE s.available<0);
END;

DROP TRIGGER use_reserved_stock;
CREATE TRIGGER settle_order_stock AFTER UPDATE OF status ON orders
WHEN OLD.status NOT IN ('COMPLETE','CANCELLED') AND NEW.status IN ('COMPLETE','CANCELLED') BEGIN
    UPDATE resource_allocations SET status=CASE NEW.status WHEN 'COMPLETE' THEN 'consumed' ELSE 'released' END,
        action=CASE NEW.status WHEN 'COMPLETE' THEN 'order_consumed' ELSE 'order_released' END, reason='Linked work order '||lower(NEW.status),
        actor=coalesce(NEW.history->'$[#-1]'->>'pilot',NEW.requester), actor_name=coalesce(NEW.history->'$[#-1]'->>'name',NEW.requestedBy),
        updated_at=coalesce(NEW.history->'$[#-1]'->>'at',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE corporation=NEW.corporation AND order_id=NEW.id AND status='reserved';
    UPDATE stock SET quantity=quantity-(SELECT sum(r.value) FROM json_each(NEW.reserved) r WHERE r.key=stock.item COLLATE NOCASE)
        WHERE NEW.status='COMPLETE' AND corporation=NEW.corporation AND item IN (SELECT key FROM json_each(NEW.reserved));
END;

CREATE TRIGGER release_closed_project_allocations AFTER INSERT ON project_activity
WHEN (NEW.kind='status_changed' AND NEW.data->>'to' IN ('completed','cancelled')) OR
    (NEW.kind='task_progress' AND NEW.data->>'to'='cancelled') BEGIN
    UPDATE resource_allocations SET status='released',action='lifecycle_release',actor=NEW.actor,actor_name=NEW.actor_name,
        reason=CASE NEW.kind WHEN 'task_progress' THEN 'Project task cancelled' ELSE 'Project '||(NEW.data->>'to') END,
        updated_at=NEW.occurred_at WHERE corporation=NEW.corporation AND project_id=NEW.project_id AND order_id IS NULL
        AND status IN ('reserved','proposed') AND (NEW.kind='status_changed' OR task_id=NEW.data->>'taskId');
END;
