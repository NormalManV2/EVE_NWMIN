CREATE TABLE coordination_departments (
    corporation INTEGER NOT NULL,
    id TEXT NOT NULL,
    profile TEXT NOT NULL CHECK (json_valid(profile)),
    revision INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (corporation,id)
) WITHOUT ROWID;

CREATE TABLE work_proposals (
    corporation INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    id TEXT NOT NULL,
    approval_key TEXT NOT NULL,
    plan_revision INTEGER,
    source_key TEXT NOT NULL,
    task_id TEXT,
    order_id TEXT,
    blueprint_allocation_id TEXT,
    kind TEXT NOT NULL,
    department TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft','blocked','ready_for_review','approved','rejected','converted','superseded','cancelled')),
    facts TEXT NOT NULL CHECK (json_valid(facts)),
    settings TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (corporation,id),
    UNIQUE (corporation,project_id,approval_key,source_key),
    UNIQUE (corporation,order_id),
    FOREIGN KEY (corporation,project_id) REFERENCES corporate_projects(corporation,id),
    FOREIGN KEY (corporation,project_id,plan_revision) REFERENCES project_plans(corporation,project_id,version),
    FOREIGN KEY (corporation,project_id,task_id) REFERENCES project_tasks(corporation,project_id,id),
    FOREIGN KEY (corporation,order_id) REFERENCES orders(corporation,id),
    FOREIGN KEY (corporation,blueprint_allocation_id) REFERENCES resource_allocations(corporation,id),
    CHECK ((status='converted')=(order_id IS NOT NULL))
) WITHOUT ROWID;
CREATE INDEX work_proposals_queue ON work_proposals(corporation,department,status,project_id);

CREATE TRIGGER close_project_proposals AFTER INSERT ON project_activity
WHEN NEW.kind='status_changed' AND NEW.data->>'to' IN ('cancelled','completed') BEGIN
    UPDATE work_proposals SET status='cancelled',revision=revision+1,updated_at=NEW.occurred_at
    WHERE corporation=NEW.corporation AND project_id=NEW.project_id AND status IN ('draft','blocked','ready_for_review','approved');
END;

CREATE TRIGGER supersede_unapproved_proposals AFTER INSERT ON project_activity
WHEN (NEW.kind='status_changed' AND NEW.data->>'to'='planning') OR NEW.kind='plan_applied' BEGIN
    UPDATE work_proposals SET status='superseded',revision=revision+1,updated_at=NEW.occurred_at
    WHERE corporation=NEW.corporation AND project_id=NEW.project_id AND status IN ('draft','blocked','ready_for_review','approved');
END;

CREATE UNIQUE INDEX proposal_blueprint_commitment ON work_proposals(corporation,blueprint_allocation_id)
    WHERE blueprint_allocation_id IS NOT NULL;

CREATE TRIGGER lock_converted_blueprint BEFORE UPDATE ON resource_allocations
WHEN OLD.kind<>'stock' AND EXISTS (
    SELECT 1 FROM work_proposals p JOIN orders o ON o.corporation=p.corporation AND o.id=p.order_id
    WHERE p.corporation=OLD.corporation AND p.blueprint_allocation_id=OLD.id AND o.status NOT IN ('COMPLETE','CANCELLED'))
BEGIN
    SELECT RAISE(ABORT,'allocation conflict: blueprint assigned to an open work order');
END;

DROP TRIGGER release_closed_project_allocations;
CREATE TRIGGER release_closed_project_allocations AFTER INSERT ON project_activity
WHEN (NEW.kind='status_changed' AND NEW.data->>'to' IN ('completed','cancelled')) OR
    (NEW.kind='task_progress' AND NEW.data->>'to'='cancelled') BEGIN
    UPDATE resource_allocations SET status='released',action='lifecycle_release',actor=NEW.actor,actor_name=NEW.actor_name,
        reason=CASE NEW.kind WHEN 'task_progress' THEN 'Project task cancelled' ELSE 'Project '||(NEW.data->>'to') END,
        updated_at=NEW.occurred_at WHERE corporation=NEW.corporation AND project_id=NEW.project_id AND order_id IS NULL
        AND status IN ('reserved','proposed') AND (NEW.kind='status_changed' OR task_id=NEW.data->>'taskId')
        AND NOT EXISTS (SELECT 1 FROM work_proposals w JOIN orders o ON o.corporation=w.corporation AND o.id=w.order_id
            WHERE w.corporation=resource_allocations.corporation AND w.blueprint_allocation_id=resource_allocations.id
                AND o.status NOT IN ('COMPLETE','CANCELLED'));
END;

CREATE TRIGGER settle_order_blueprint AFTER UPDATE OF status ON orders
WHEN OLD.status NOT IN ('COMPLETE','CANCELLED') AND NEW.status IN ('COMPLETE','CANCELLED') BEGIN
    UPDATE resource_allocations SET status=CASE WHEN NEW.status='COMPLETE' AND kind='copy' THEN 'consumed' ELSE 'released' END,
        action=CASE NEW.status WHEN 'COMPLETE' THEN 'order_blueprint_fulfilled' ELSE 'order_blueprint_released' END,
        reason='Linked work order '||lower(NEW.status),
        actor=coalesce(NEW.history->'$[#-1]'->>'pilot',NEW.requester), actor_name=coalesce(NEW.history->'$[#-1]'->>'name',NEW.requestedBy),
        updated_at=coalesce(NEW.history->'$[#-1]'->>'at',strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        WHERE corporation=NEW.corporation AND status='reserved' AND id=(
            SELECT blueprint_allocation_id FROM work_proposals WHERE corporation=NEW.corporation AND order_id=NEW.id);
END;
