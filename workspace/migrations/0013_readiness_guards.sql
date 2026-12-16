CREATE TABLE workspace_request_limits (
    scope TEXT PRIMARY KEY,
    window INTEGER NOT NULL,
    requests INTEGER NOT NULL CHECK (requests > 0)
) WITHOUT ROWID;

CREATE INDEX stock_resolved_name ON stock(corporation,lower(trim(item)));

-- Keep older order clients inside the same caps when they reserve against a linked order.
-- Unchanged and reduced legacy commitments remain editable after catalog reconciliation.
CREATE TRIGGER linked_legacy_reservation_guard AFTER UPDATE OF reserved ON orders
WHEN NEW.status NOT IN ('COMPLETE','CANCELLED') BEGIN
    SELECT RAISE(ABORT,'legacy reservation exceeds project scope') WHERE EXISTS (
        SELECT 1 FROM project_tasks t JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id
        CROSS JOIN json_each(NEW.reserved) r
        LEFT JOIN sde_catalog c ON c.id=1
        LEFT JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(r.key))
            AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1
        WHERE t.corporation=NEW.corporation AND t.order_id=NEW.id
        AND r.value>coalesce((SELECT value FROM json_each(OLD.reserved) WHERE key=r.key COLLATE NOCASE),0)
        AND (
            p.status NOT IN ('approved','active') OR p.approval IS NULL OR p.approval->>'planRevision' IS NOT p.plan_revision
            OR r.value+coalesce((SELECT sum(a.quantity) FROM resource_allocations a
                WHERE a.corporation=NEW.corporation AND a.order_id=NEW.id AND a.kind='stock'
                AND a.status='reserved' AND a.stock_name=r.key COLLATE NOCASE),0)
                >coalesce((SELECT value FROM json_each(NEW.plan,'$.materials') WHERE key=r.key COLLATE NOCASE),0)
            OR r.value+coalesce((SELECT sum(a.quantity) FROM resource_allocations a WHERE a.corporation=p.corporation
                AND a.project_id=p.id AND a.type_id=s.type_id AND a.kind='stock' AND a.status IN ('reserved','consumed')),0)
                +coalesce((SELECT sum(l.quantity) FROM project_legacy_commitments l WHERE l.corporation=p.corporation
                    AND l.project_id=p.id AND l.type_id=s.type_id AND l.order_id<>NEW.id),0)
                >coalesce((SELECT required FROM project_resource_scope x WHERE x.corporation=p.corporation
                    AND x.project_id=p.id AND x.type_id=s.type_id),0)
        )
    );
END;
