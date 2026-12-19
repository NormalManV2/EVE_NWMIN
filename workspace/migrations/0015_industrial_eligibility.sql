CREATE VIEW industrial_jobs AS
SELECT p.corporation,p.id AS project_id,p.plan_revision,p.status AS project_status,p.approval,
    j.value AS job,j.value->>'id' AS job_id,j.value->>'activity' AS activity,
    j.value->>'blueprintTypeId' AS blueprint_type,j.value->>'runs' AS runs,
    t.id AS task_id,t.order_id,t.details
FROM corporate_projects p
JOIN project_plans s ON s.corporation=p.corporation AND s.project_id=p.id AND s.version=p.plan_revision
CROSS JOIN json_each(s.snapshot,'$.jobs') j
LEFT JOIN project_tasks t ON t.corporation=p.corporation AND t.project_id=p.id
    AND t.plan_revision=p.plan_revision AND t.source_job=j.value->>'id';

CREATE VIEW industrial_job_skills AS
SELECT j.corporation,j.project_id,j.job_id,lower(trim(s.value->>'name')) AS skill,s.value->>'level' AS level
FROM industrial_jobs j CROSS JOIN json_each(j.job,'$.requiredSkills') s WHERE s.value->>'level'>0
UNION ALL
SELECT j.corporation,j.project_id,j.job_id,lower(trim(s.key)),s.value
FROM industrial_jobs j CROSS JOIN json_each(j.job,'$.modifiers.skills') s WHERE s.value>0;

CREATE VIEW industrial_job_blueprint_holds AS
SELECT j.corporation,j.project_id,j.job_id,j.task_id,a.id AS allocation_id,a.blueprint_id,w.order_id
FROM industrial_jobs j
JOIN resource_allocations a ON a.corporation=j.corporation AND a.project_id=j.project_id
    AND a.plan_revision=j.plan_revision AND a.type_id=j.blueprint_type AND a.status='reserved'
    AND (a.task_id=j.task_id AND (a.job_id IS NULL OR a.job_id=j.job_id) OR a.task_id IS NULL AND a.job_id=j.job_id)
JOIN corporate_blueprints b ON b.corporation=a.corporation AND b.id=a.blueprint_id AND b.blueprint_type_id=a.type_id
    AND b.kind=a.kind AND b.status='available' AND b.archived_at IS NULL
    AND (a.kind='original' AND a.quantity=1 OR a.kind='copy' AND j.activity='manufacturing' AND a.quantity=j.runs
         AND b.remaining_runs-b.consumed_runs>=a.quantity)
    AND (j.activity='reaction' OR b.me=j.job->'blueprint'->>'me' AND b.te=j.job->'blueprint'->>'te')
LEFT JOIN work_proposals w ON w.corporation=a.corporation AND w.blueprint_allocation_id=a.id
WHERE (w.id IS NULL OR w.order_id=j.order_id);

CREATE VIEW industrial_job_facilities AS
SELECT j.corporation,j.project_id,j.job_id,f.id AS facility_id
FROM industrial_jobs j
CROSS JOIN json_each(j.job,'$.eligibleFacilityIds') candidate
JOIN production_facilities f ON f.corporation=j.corporation AND f.id=candidate.value
LEFT JOIN json_each(f.profile,'$.rigs') rig ON rig.value->>'activity'=j.activity
    AND j.blueprint_type IN (SELECT value FROM json_each(rig.value,'$.blueprintTypeIds'))
WHERE f.profile->>'operational'=1 AND json_type(f.profile,'$.activities.'||j.activity)='object'
    AND (j.job->>'capital' IS NOT 1 OR f.profile->>'capital'=1)
    AND (j.job->>'supercapital' IS NOT 1 OR f.profile->>'supercapital'=1)
    AND (json_extract(f.profile,'$.activities.'||j.activity||'.blueprintTypeIds') IS NULL OR
         j.blueprint_type IN (SELECT value FROM json_each(f.profile,'$.activities.'||j.activity||'.blueprintTypeIds')))
    AND NOT EXISTS (SELECT 1 FROM json_each('["materialReduction","timeReduction","indexReduction","tax"]') k
        WHERE CAST(coalesce(json_extract(f.profile,'$.activities.'||j.activity||'.'||k.value),0) AS NUMERIC) <>
            CAST(coalesce(json_extract(j.job,'$.modifiers.facility.'||k.value),0) AS NUMERIC))
    AND NOT EXISTS (SELECT 1 FROM json_each('["materialReduction","timeReduction","securityMultiplier"]') k
        WHERE CAST(coalesce(json_extract(rig.value,'$.'||k.value),0) AS NUMERIC) <>
            CAST(coalesce(json_extract(j.job,'$.modifiers.rig.'||k.value),0) AS NUMERIC));

CREATE VIEW industrial_job_pools AS
SELECT j.corporation,j.project_id,j.job_id,p.name AS pool
FROM industrial_jobs j JOIN production_pools p ON p.corporation=j.corporation
WHERE NOT EXISTS (SELECT 1 FROM industrial_job_skills s
    WHERE s.corporation=j.corporation AND s.project_id=j.project_id AND s.job_id=j.job_id
    AND NOT EXISTS (SELECT 1 FROM json_each(p.requirements) r WHERE r.key=s.skill COLLATE NOCASE AND r.value>=s.level));

CREATE VIEW industrial_pool_producers AS
SELECT p.corporation,p.pilot,pool.name AS pool,
    CASE
        WHEN julianday(p.updated) IS NULL OR julianday(p.updated)<julianday('now','-30 days') THEN 'stale_skills'
        WHEN NOT EXISTS (SELECT 1 FROM eligible_producers e WHERE e.corporation=p.corporation AND e.pool=pool.name AND e.pilot=p.pilot)
            THEN 'required_skills'
        WHEN p.slots IS NULL OR p.untilUtc IS NULL THEN 'availability_missing'
        WHEN julianday(p.untilUtc) IS NULL OR julianday(p.untilUtc)<=julianday('now') THEN 'availability_expired'
        WHEN p.jobs>=p.slots THEN 'capacity_exhausted'
    END AS blocker
FROM producer_load p JOIN production_pools pool ON pool.corporation=p.corporation;

CREATE VIEW industrial_order_policy AS
SELECT o.corporation,o.id AS order_id,t.project_id,t.source_job AS job_id,o.plan->>'pool' AS pool,
    CASE
        WHEN p.status IS NOT 'active' THEN 'project_inactive'
        WHEN j.job_id IS NULL OR j.approval IS NULL OR j.approval->>'planRevision' IS NOT j.plan_revision
            OR w.plan_revision IS NOT j.plan_revision OR w.facts->>'jobId' IS NOT j.job_id
            OR w.task_id IS NOT t.id OR w.kind IS NOT j.activity THEN 'plan_revision'
        WHEN EXISTS (SELECT 1 FROM json_each(t.details,'$.dependencies') d
            LEFT JOIN project_tasks prerequisite ON prerequisite.corporation=t.corporation
                AND prerequisite.project_id=t.project_id AND prerequisite.id=d.value
            LEFT JOIN orders linked ON linked.corporation=prerequisite.corporation AND linked.id=prerequisite.order_id
            WHERE coalesce(linked.status,prerequisite.status,'missing') NOT IN ('COMPLETE','completed'))
            OR EXISTS (SELECT 1 FROM industrial_jobs required
                WHERE required.corporation=j.corporation AND required.project_id=j.project_id
                AND required.job->>'recipeId' IN (SELECT value FROM json_each(j.job,'$.prerequisiteRecipeIds'))
                AND NOT EXISTS (SELECT 1 FROM json_each(t.details,'$.dependencies') d
                    JOIN project_tasks task ON task.corporation=t.corporation AND task.project_id=t.project_id AND task.id=d.value
                    WHERE task.source_job=required.job_id AND coalesce(task.reviewed_plan_revision,task.plan_revision)=j.plan_revision))
            THEN 'prerequisites'
        WHEN NOT EXISTS (SELECT 1 FROM industrial_job_facilities f WHERE f.corporation=o.corporation AND f.project_id=t.project_id
            AND f.job_id=j.job_id AND f.facility_id=coalesce(w.settings->>'facilityId',w.facts->>'facilityId')) THEN 'facility'
        WHEN NOT EXISTS (SELECT 1 FROM industrial_job_blueprint_holds b WHERE b.corporation=o.corporation
            AND b.project_id=t.project_id AND b.job_id=j.job_id AND b.order_id=o.id) THEN 'blueprint'
        WHEN EXISTS (SELECT 1 FROM json_each(j.job,'$.materials') m
            WHERE m.value->>'quantity' IS NOT (SELECT sum(a.quantity) FROM resource_allocations a
                WHERE a.corporation=o.corporation AND a.order_id=o.id AND a.task_id=t.id
                AND a.kind='stock' AND a.status='reserved' AND a.type_id=m.value->>'typeId')) THEN 'materials'
        WHEN NOT EXISTS (SELECT 1 FROM industrial_job_pools pool WHERE pool.corporation=o.corporation
            AND pool.project_id=t.project_id AND pool.job_id=j.job_id AND pool.pool=o.plan->>'pool' COLLATE NOCASE) THEN 'producer_pool'
    END AS blocker
FROM orders o
LEFT JOIN project_tasks t ON t.corporation=o.corporation AND t.order_id=o.id
LEFT JOIN work_proposals w ON w.corporation=o.corporation AND w.order_id=o.id
LEFT JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id
LEFT JOIN industrial_jobs j ON j.corporation=t.corporation AND j.project_id=t.project_id AND j.task_id=t.id
WHERE t.source_job IS NOT NULL OR w.facts->>'jobId' IS NOT NULL;

CREATE VIEW industrial_order_producers AS
SELECT i.corporation,i.order_id,p.pilot,p.blocker
FROM industrial_order_policy i JOIN industrial_pool_producers p ON p.corporation=i.corporation AND p.pool=i.pool COLLATE NOCASE
WHERE i.blocker IS NULL;

DROP VIEW command_jobs;
CREATE VIEW command_jobs AS
SELECT j.corporation,j.project_id,j.job_id AS id,j.activity,j.blueprint_type,j.runs,j.job->>'facilityId' AS facility,
    j.job->'eligibleFacilityIds' AS eligible_facilities,j.job->'requiredSkills' AS required_skills,
    j.job->'modifiers'->'skills' AS timing_skills,j.job->'producers'->>'pool' AS pool,
    j.job->'outputs'->0->>'typeId' AS product_type,j.job->'outputs'->0->>'name' AS item,
    j.task_id,coalesce(o.status,t.status,'draft') AS status,
    coalesce(o.status,t.status,'draft') IN ('COMPLETE','completed') OR EXISTS (
        SELECT 1 FROM industrial_job_blueprint_holds h WHERE h.corporation=j.corporation AND h.project_id=j.project_id
            AND h.job_id=j.job_id AND h.task_id IS j.task_id) AS committed_blueprint,
    EXISTS (SELECT 1 FROM industrial_job_facilities f WHERE f.corporation=j.corporation AND f.project_id=j.project_id
        AND f.job_id=j.job_id AND f.facility_id=coalesce(w.settings->>'facilityId',j.job->>'facilityId')) AS operational_facility
FROM industrial_jobs j
LEFT JOIN project_tasks t ON t.corporation=j.corporation AND t.project_id=j.project_id AND t.id=j.task_id
LEFT JOIN orders o ON o.corporation=j.corporation AND o.id=j.order_id
LEFT JOIN work_proposals w ON w.corporation=j.corporation AND w.order_id=j.order_id
WHERE j.project_status IN ('approved','active','on_hold');

-- These guards also apply when older handlers mutate an industrial order.
CREATE TRIGGER enforce_industrial_production_start BEFORE UPDATE OF status,assignee,batches ON orders
WHEN NEW.status IN ('PRODUCTION','BATCHES')
    AND EXISTS (SELECT 1 FROM industrial_order_policy i WHERE i.corporation=OLD.corporation AND i.order_id=OLD.id)
BEGIN
    SELECT RAISE(ABORT,'industrial eligibility changed')
    WHERE (NEW.status='PRODUCTION' AND (OLD.status<>NEW.status OR NEW.assignee IS NOT OLD.assignee)
        AND NOT EXISTS (SELECT 1 FROM industrial_order_producers p WHERE p.corporation=OLD.corporation
            AND p.order_id=OLD.id AND p.pilot=NEW.assignee AND p.blocker IS NULL))
    OR (NEW.status='BATCHES' AND EXISTS (
        SELECT 1 FROM json_each(NEW.batches) b WHERE b.value->>'done'=0 AND NOT EXISTS (
            SELECT 1 FROM json_each(OLD.batches) previous WHERE previous.value=b.value AND previous.key=b.key)
        AND (SELECT count(*) FROM json_each(NEW.batches) n WHERE n.value->>'pilot'=b.value->>'pilot' AND n.value->>'done'=0)
            > (SELECT count(*) FROM json_each(OLD.batches) n WHERE n.value->>'pilot'=b.value->>'pilot' AND n.value->>'done'=0)
        AND NOT EXISTS (SELECT 1 FROM industrial_order_producers p WHERE p.corporation=OLD.corporation
            AND p.order_id=OLD.id AND p.pilot=b.value->>'pilot' AND p.blocker IS NULL)));
END;
