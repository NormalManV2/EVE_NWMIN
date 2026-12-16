CREATE INDEX command_project_history ON project_activity(corporation,occurred_at DESC,project_id DESC,revision DESC);
CREATE INDEX command_allocation_history ON allocation_history(corporation,at DESC,sequence DESC);
CREATE INDEX command_order_deadline ON orders(corporation,due,id);
CREATE INDEX command_order_history ON orders(corporation,json_extract(history,'$[#-1].at') DESC,id DESC);
CREATE INDEX command_order_assignment ON orders(corporation,assignee,status);

-- Keep name resolution on the indexed catalog lookup after the scoped order reservation entries.
DROP VIEW project_legacy_commitments;
CREATE VIEW project_legacy_commitments AS
SELECT o.corporation,t.project_id,o.id AS order_id,o.status,s.type_id,j.key AS item,CAST(j.value AS INTEGER) AS quantity
FROM project_tasks t JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
CROSS JOIN json_each(o.reserved) j CROSS JOIN sde_catalog c ON c.id=1
CROSS JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(j.key))
WHERE o.status<>'CANCELLED' AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1;

CREATE VIEW command_orders AS
SELECT o.corporation,o.id,o.item,o.quantity,o.status,o.due,o.assignee,o.assignedTo,o.requester,o.batches,
    o.plan->>'pool' AS pool,o.plan->>'intervalDays' AS interval_days,t.project_id,t.id AS task_id,
    coalesce(w.department,t.details->>'department') AS department,
    coalesce(w.kind,t.details->>'category',CASE o.plan->>'kind'
        WHEN 'Reaction' THEN 'reaction' WHEN 'Mining' THEN 'mining' WHEN 'Refining' THEN 'refining'
        WHEN 'PI' THEN 'planetary' WHEN 'Procurement' THEN 'procurement' WHEN 'Hauling' THEN 'hauling' ELSE 'manufacturing' END) AS category,
    EXISTS (SELECT 1 FROM json_each(t.details,'$.dependencies') dep
        LEFT JOIN project_tasks prerequisite ON prerequisite.corporation=t.corporation AND prerequisite.project_id=t.project_id AND prerequisite.id=dep.value
        LEFT JOIN orders linked ON linked.corporation=prerequisite.corporation AND linked.id=prerequisite.order_id
        WHERE coalesce(linked.status,prerequisite.status,'missing') NOT IN ('COMPLETE','completed')) AS blocked,
    (o.assignee IS NOT NULL OR EXISTS (SELECT 1 FROM json_each(o.batches) b WHERE b.value->>'done'=0)) AS assigned
FROM orders o LEFT JOIN project_tasks t ON t.corporation=o.corporation AND t.order_id=o.id
LEFT JOIN work_proposals w ON w.corporation=o.corporation AND w.order_id=o.id;

CREATE VIEW command_proposals AS
SELECT w.corporation,w.id,w.project_id,w.task_id,w.department,w.kind,w.status,w.facts->>'item' AS item,
    coalesce(w.settings->>'due',w.facts->>'due') AS due,w.facts->>'manual' AS manual,
    EXISTS (SELECT 1 FROM json_each(coalesce(t.details->'dependencies',w.facts->'dependencies')) dep
        LEFT JOIN project_tasks prerequisite ON prerequisite.corporation=w.corporation AND prerequisite.project_id=w.project_id AND prerequisite.id=dep.value
        LEFT JOIN orders linked ON linked.corporation=prerequisite.corporation AND linked.id=prerequisite.order_id
        WHERE coalesce(linked.status,prerequisite.status,'missing') NOT IN ('COMPLETE','completed')) AS waiting
FROM work_proposals w JOIN corporate_projects p ON p.corporation=w.corporation AND p.id=w.project_id
LEFT JOIN project_tasks t ON t.corporation=w.corporation AND t.project_id=w.project_id AND t.id=w.task_id
WHERE w.status IN ('draft','blocked','ready_for_review','approved') AND p.status IN ('approved','active','on_hold')
    AND w.approval_key=(coalesce(p.plan_revision,'manual')||'/'||(p.approval->>'at'));

CREATE VIEW command_jobs AS
SELECT p.corporation,p.id AS project_id,j.value->>'id' AS id,j.value->>'activity' AS activity,
    j.value->>'blueprintTypeId' AS blueprint_type,j.value->>'runs' AS runs,j.value->>'facilityId' AS facility,
    j.value->'eligibleFacilityIds' AS eligible_facilities,j.value->'requiredSkills' AS required_skills,
    j.value->'modifiers'->'skills' AS timing_skills,j.value->'producers'->>'pool' AS pool,
    j.value->'outputs'->0->>'typeId' AS product_type,j.value->'outputs'->0->>'name' AS item,
    t.id AS task_id,coalesce(o.status,t.status,'draft') AS status,
    CASE WHEN coalesce(o.status,t.status,'draft') IN ('COMPLETE','completed','CANCELLED','cancelled') THEN 1
        ELSE EXISTS (SELECT 1 FROM resource_allocations a WHERE a.corporation=p.corporation AND a.project_id=p.id
            AND a.blueprint_id IS NOT NULL AND a.plan_revision=p.plan_revision AND a.type_id=j.value->>'blueprintTypeId'
            AND (a.job_id=j.value->>'id' OR a.job_id IS NULL AND a.task_id IS NULL AND a.kind='original')
            AND a.status='reserved' AND (a.kind='original' OR j.value->>'activity'='manufacturing' AND a.quantity>=j.value->>'runs'))
    END AS committed_blueprint,
    EXISTS (SELECT 1 FROM production_facilities f WHERE f.corporation=p.corporation
        AND f.id IN (SELECT value FROM json_each(j.value,'$.eligibleFacilityIds'))
        AND f.profile->>'operational'=1 AND json_type(f.profile,'$.activities.'||(j.value->>'activity'))='object'
        AND (j.value->>'capital' IS NOT 1 OR f.profile->>'capital'=1)
        AND (j.value->>'supercapital' IS NOT 1 OR f.profile->>'supercapital'=1)
        AND (j.value->>'facilityId' IS NULL OR f.id=j.value->>'facilityId')) AS operational_facility
FROM corporate_projects p JOIN project_plans s ON s.corporation=p.corporation AND s.project_id=p.id AND s.version=p.plan_revision
CROSS JOIN json_each(s.snapshot,'$.jobs') j
LEFT JOIN project_tasks t ON t.corporation=p.corporation AND t.project_id=p.id AND t.plan_revision=p.plan_revision AND t.source_job=j.value->>'id'
LEFT JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
WHERE p.status IN ('approved','active','on_hold');
