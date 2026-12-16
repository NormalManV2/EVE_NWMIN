import { Problem } from "./http.js";
import { managerOnly, pilots, priorities, select, taskCategories, text, whole } from "./project-store.js";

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
            p.status AS projectStatus,o.status AS orderStatus,o.assignedTo AS assignedTo,
            EXISTS (SELECT 1 FROM json_each(coalesce(t.details->'dependencies',w.facts->'dependencies')) d
                LEFT JOIN project_tasks r ON r.corporation=w.corporation AND r.project_id=w.project_id AND r.id=d.value
                LEFT JOIN orders ro ON ro.corporation=r.corporation AND ro.id=r.order_id
                WHERE coalesce(ro.status,r.status,'missing') NOT IN ('COMPLETE','completed')) AS waiting
            FROM work_proposals w JOIN corporate_projects p ON p.corporation=w.corporation AND p.id=w.project_id
            LEFT JOIN project_tasks t ON t.corporation=w.corporation AND t.project_id=w.project_id AND t.id=w.task_id
            LEFT JOIN orders o ON o.corporation=w.corporation AND o.id=w.order_id
            WHERE w.corporation=? AND (w.status IN ('draft','blocked','ready_for_review','approved') OR
                (w.status='converted' AND o.status NOT IN ('COMPLETE','CANCELLED')))
            ORDER BY due IS NULL,due,w.id LIMIT 501`).bind(member.corporation).all()]);
    const items = queue.results.slice(0, 500).map(row => ({ ...row, readiness: row.orderStatus ? row.orderStatus.toLowerCase() :
        row.stale || !["approved", "active"].includes(row.projectStatus) || row.waiting ? "blocked" : row.status }));
    return { departments: profiles, items, truncated: queue.results.length > 500, canManage: member.manager, categories: taskCategories };
}
