import { Problem } from "./http.js";
import { managerOnly, pilots, priorities, select, taskCategories, text, whole } from "./project-store.js";
import { eligibilityReason, industrialReady, productionUnassigned } from "./industrial-eligibility.js";
import { transferSelection } from "./material-transfers.js";

const defaults = [
    ["mining", "Mining and Extraction", ["mining"]], ["refining", "Refining and Resource Processing", ["refining"]],
    ["manufacturing", "Manufacturing", ["manufacturing"]], ["reactions", "Reactions", ["reaction"]],
    ["planetary", "Planetary Industry", ["planetary"]], ["procurement", "Procurement", ["procurement", "blueprint_acquisition"]],
    ["logistics", "Logistics", ["hauling"]], ["infrastructure", "Infrastructure", ["infrastructure"]],
    ["administration", "Administration", ["administrative"]]
];

export async function departments(db, corporation) {
    const { results } = await db.prepare("SELECT id,profile,revision FROM coordination_departments WHERE corporation=? ORDER BY id").bind(corporation).all();
    const configured = new Map(results.map(row => [row.id, { id: row.id, ...JSON.parse(row.profile), revision: row.revision }]));
    for (const [id, name, categories] of defaults) if (!configured.has(id)) configured.set(id, { id, name, categories, members: [], priority: "normal", revision: 0 });
    return [...configured.values()];
}

export async function saveDepartment(db, member, id, input, checkMembership) {
    managerOnly(member);
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(id)) throw new Problem(400, "Enter a department key using lowercase letters, numbers and hyphens.");
    const revision = whole(input.revision, "department revision", 0);
    if (!Array.isArray(input.categories) || !input.categories.length || input.categories.length > taskCategories.length) {
        throw new Problem(400, "Choose at least one supported work category.");
    }
    const profile = { name: text(input.name, "a department name", 100, true),
        categories: [...new Set(input.categories.map(kind => select(kind, taskCategories, "work category")))],
        members: await pilots(member, input.members ?? [], checkMembership), priority: select(input.priority ?? "normal", priorities, "priority") };
    const row = revision ? await db.prepare(`UPDATE coordination_departments SET profile=?,revision=revision+1
        WHERE corporation=? AND id=? AND revision=? RETURNING revision`).bind(JSON.stringify(profile), member.corporation, id, revision).first() :
        await db.prepare(`INSERT INTO coordination_departments (corporation,id,profile) SELECT ?,?,?
            WHERE (SELECT count(*) FROM coordination_departments WHERE corporation=?)<50 ON CONFLICT DO NOTHING RETURNING revision`)
            .bind(member.corporation, id, JSON.stringify(profile), member.corporation).first();
    if (!row) throw new Problem(409, "Department changed or the corporation reached its department limit.");
    return { id, ...profile, revision: row.revision };
}

export function routeDepartment(config, task, kind) {
    return config.find(department => department.id === task?.department && department.categories.includes(kind)) ??
        config.find(department => department.categories.includes(kind)) ?? config.find(department => department.id === "administration");
}

export async function workload(db, member) {
    const [profiles, queue] = await Promise.all([departments(db, member.corporation),
        db.prepare(`SELECT w.project_id AS projectId,p.profile->>'name' AS project,w.id,w.department,w.kind,w.status,
            w.facts->>'item' AS item,w.facts->>'quantity' AS quantity,coalesce(w.settings->>'due',w.facts->>'due') AS due,
            w.approval_key IS NOT (coalesce(p.plan_revision,'manual')||'/'||(p.approval->>'at')) AS stale,
            p.status AS projectStatus,o.status AS orderStatus,o.id AS orderId,o.assignedTo AS assignedTo,w.task_id AS taskId,
            f.fulfilled AS fulfilled,f.received AS received,f.accepted AS accepted,f.disputed AS disputed,
            f.fulfilled_order AS custodyComplete,
            CASE WHEN o.id IS NULL THEN j.job->'materials' END AS jobMaterials,
            CASE WHEN o.id IS NULL AND w.facts->>'jobId' IS NOT NULL THEN CASE
                WHEN j.job_id IS NULL THEN 'plan_revision'
                WHEN w.facts->>'manual' IS NOT NULL THEN 'manual_planning'
                WHEN NOT EXISTS (SELECT 1 FROM industrial_job_facilities f WHERE f.corporation=w.corporation AND f.project_id=w.project_id
                    AND f.job_id=j.job_id AND f.facility_id=coalesce(w.settings->>'facilityId',w.facts->>'facilityId')) THEN 'facility'
                WHEN NOT EXISTS (SELECT 1 FROM industrial_job_blueprint_holds b WHERE b.corporation=w.corporation AND b.project_id=w.project_id
                    AND b.job_id=j.job_id AND b.task_id=w.task_id AND b.order_id IS NULL) THEN 'blueprint'
                WHEN NOT EXISTS (SELECT 1 FROM industrial_job_pools pool WHERE pool.corporation=w.corporation AND pool.project_id=w.project_id
                    AND pool.job_id=j.job_id AND pool.pool=coalesce(w.settings->>'pool',w.facts->>'pool') COLLATE NOCASE) THEN 'producer_pool'
                WHEN NOT EXISTS (SELECT 1 FROM industrial_pool_producers producer WHERE producer.corporation=w.corporation
                    AND producer.pool=coalesce(w.settings->>'pool',w.facts->>'pool') COLLATE NOCASE AND producer.blocker IS NULL) THEN 'producer_capacity'
            END END AS proposalBlocker,
            CASE WHEN ${productionUnassigned("o")} AND i.order_id IS NOT NULL
                THEN coalesce(i.blocker,CASE WHEN NOT ${industrialReady("o")} THEN 'producer_capacity' END)
            END AS dispatchBlocker,
            EXISTS (SELECT 1 FROM json_each(coalesce(t.details->'dependencies',w.facts->'dependencies')) d
                LEFT JOIN project_tasks r ON r.corporation=w.corporation AND r.project_id=w.project_id AND r.id=d.value
                LEFT JOIN order_fulfillment ro ON ro.corporation=r.corporation AND ro.id=r.order_id
                WHERE CASE WHEN ro.id IS NULL THEN coalesce(r.status,'missing')<>'completed' ELSE NOT ro.fulfilled_order END) AS waiting
            FROM work_proposals w JOIN corporate_projects p ON p.corporation=w.corporation AND p.id=w.project_id
            LEFT JOIN project_tasks t ON t.corporation=w.corporation AND t.project_id=w.project_id AND t.id=w.task_id
            LEFT JOIN orders o ON o.corporation=w.corporation AND o.id=w.order_id
            LEFT JOIN order_fulfillment f ON f.corporation=o.corporation AND f.id=o.id
            LEFT JOIN industrial_order_policy i ON i.corporation=o.corporation AND i.order_id=o.id
            LEFT JOIN industrial_jobs j ON j.corporation=w.corporation AND j.project_id=w.project_id
                AND j.task_id=w.task_id AND j.job_id=w.facts->>'jobId' AND j.plan_revision=w.plan_revision
            WHERE w.corporation=? AND (w.status IN ('draft','blocked','ready_for_review','approved') OR
                (w.status='converted' AND o.status<>'CANCELLED' AND NOT f.fulfilled_order))
            ORDER BY due IS NULL,due,w.id LIMIT 501`).bind(member.corporation).all()]);
    const rows = queue.results.slice(0, 500);
    const ids = [...new Set(rows.filter(row => row.jobMaterials && !row.proposalBlocker).map(row => row.projectId))];
    const allocations = new Map();
    let limited = false;
    if (ids.length) {
        const { results } = await db.prepare(`SELECT a.project_id AS projectId,a.id,a.task_id AS taskId,
                a.type_id AS typeId,a.quantity,a.kind,a.status,a.order_id AS orderId
            FROM json_each(?) selected CROSS JOIN resource_allocations a ON a.corporation=? AND a.project_id=selected.value
            WHERE a.kind='stock' AND a.status='reserved' AND a.order_id IS NULL LIMIT 10001`)
            .bind(JSON.stringify(ids), member.corporation).all();
        limited = results.length > 10000;
        if (!limited) for (const row of results) {
            if (!allocations.has(row.projectId)) allocations.set(row.projectId, []);
            allocations.get(row.projectId).push(row);
        }
    }
    const items = rows.map(({ jobMaterials, proposalBlocker, dispatchBlocker, ...row }) => {
        const code = dispatchBlocker ?? (!row.orderStatus ?
            (row.stale ? "plan_revision" : !["approved", "active"].includes(row.projectStatus) ? "project_inactive" :
                row.waiting ? "prerequisites" : proposalBlocker ??
                (jobMaterials && !limited && transferSelection(JSON.parse(jobMaterials), allocations.get(row.projectId) ?? [], row.taskId)
                    .shortages.length ? "materials" : null)) : null);
        const readiness = code ? "blocked" : row.orderStatus === "COMPLETE" && !row.custodyComplete ? "awaiting_receipt" :
            row.orderStatus ? row.orderStatus.toLowerCase() :
            jobMaterials && limited ? "review_required" : row.status;
        return { ...row, blockers: code ? [eligibilityReason(code)] : [], readiness };
    });
    return { departments: profiles, items, truncated: queue.results.length > 500, canManage: member.manager, categories: taskCategories };
}
