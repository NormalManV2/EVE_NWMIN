CREATE INDEX allocation_active_page ON resource_allocations(corporation,project_id,id)
    WHERE status IN ('reserved','proposed');

CREATE INDEX allocation_transfer_candidates ON resource_allocations(corporation,project_id,plan_revision,id)
    WHERE status='reserved' AND kind='stock' AND order_id IS NULL;

CREATE INDEX allocation_request_result ON resource_allocations(corporation,project_id,request_id)
    WHERE request_id IS NOT NULL;

-- Keep duplicate project reservations prohibited. Transferred whole lines retain their
-- identities even after they share the same task and order. The existing order guards
-- validate the sum of those lines together with legacy reservations.
DROP INDEX allocation_active_line;
CREATE UNIQUE INDEX allocation_active_line ON resource_allocations(corporation,project_id,kind,
    coalesce(stock_name COLLATE NOCASE,''),coalesce(blueprint_id,''),coalesce(task_id,''),coalesce(job_id,''))
    WHERE status IN ('proposed','reserved') AND order_id IS NULL;
