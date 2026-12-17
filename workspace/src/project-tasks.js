import { Problem } from "./http.js";
import { readPlan } from "./projects.js";
import { convertProposal } from "./work-proposals.js";
import { orderKinds } from "../public/job-types.js";
import { actualStatus, checkRevision, closed, commit, date, editOnly, guard, itemNames, key, managerOnly, money, pilots,
    planning, priorities, select, taskCategories, tasksFor, text, uuid, whole } from "./project-store.js";

const progressTransitions = { draft: ["ready", "cancelled"], ready: ["in_progress", "completed", "cancelled"],
    in_progress: ["completed", "cancelled"], completed: [], cancelled: [] };

const importedEdits = new Set(["revision", "title", "assignee", "department", "priority", "due", "parentId"]);

export function blockedBy(task, tasks) {
    return task.dependencies.filter(id => !tasks.has(id) || actualStatus(tasks.get(id)) !== "completed");
}

function validateGraph(tasks, label, edges) {
    const visiting = new Set();
    const visited = new Set();
    function visit(id) {
        if (visiting.has(id)) throw new Problem(409, `The task ${label} would form a cycle.`);
        if (visited.has(id)) return;
        if (!tasks.has(id)) throw new Problem(400, `The task ${label} must stay within this project.`);
        visiting.add(id);
        for (const next of edges(tasks.get(id))) visit(next);
        visiting.delete(id);
        visited.add(id);
    }
    for (const id of tasks.keys()) visit(id);
}

async function taskDetails(db, member, input, previous, checkMembership) {
    const get = (field, fallback) => input[field] === undefined ? previous?.[field] ?? fallback : input[field];
    const rawId = get("typeId", null);
    const typeId = rawId == null ? null : whole(rawId, "task type ID", 1, 2147483647);
    const assignee = get("assignee", null);
    if (assignee !== null && assignee !== previous?.assignee) await pilots(member, [assignee], checkMembership);
    const dependencies = get("dependencies", []);
    if (!Array.isArray(dependencies) || dependencies.length > 500) throw new Problem(400, "Enter up to 500 prerequisites.");
    const rawParent = get("parentId", null);
    const names = typeId !== null && typeId !== previous?.typeId ? await itemNames(db, [typeId]) : null;
    const category = select(get("category", "administrative"), taskCategories, "task category");
    const credit = get("creditsResource", ["procurement", "mining", "planetary"].includes(category));
    if (typeof credit !== "boolean") throw new Problem(400, "Choose whether this task fulfills a distinct resource requirement.");
    return { parentId: rawParent == null ? null : uuid(rawParent, "parent task ID"), details: {
        title: text(get("title", ""), "a task title", 160, true),
        category, typeId, creditsResource: credit && typeId !== null,
        item: typeId === null ? null : names?.get(typeId) ?? previous?.item ?? null,
        quantity: whole(get("quantity", 1), "required quantity"), assignee,
        department: text(get("department", ""), "a department", 100),
        priority: select(get("priority", "normal"), priorities, "task priority"), due: date(get("due", null), "the task deadline"),
        estimate: money(get("estimate", null), "task estimate"),
        durationSeconds: get("durationSeconds", null) == null ? null : whole(get("durationSeconds"), "estimated duration", 0),
        dependencies: [...new Set(dependencies.map(id => uuid(id, "prerequisite task ID")))],
        estimateBasis: previous?.estimateBasis === "installation" && input.estimate === undefined ? "installation" : "task"
    } };
}

export async function saveTask(db, project, member, input, id, checkMembership) {
    checkRevision(project, input.revision);
    editOnly(project, member);
    if (!planning(project.status)) throw new Problem(409, "Edit task scope during planning.");
    const tasks = new Map((await tasksFor(db, project.corporation, [project.id])).map(task => [task.id, task]));
    const existing = id ? tasks.get(id) : null;
    if (id && !existing) throw new Problem(404, "Task not found.");
    if (existing && (existing.order || !["draft", "ready"].includes(existing.status) || existing.completedQuantity)) {
        throw new Problem(409, "Keep the existing work record and create a separate task for changed requirements.");
    }
    if (!id && tasks.size >= 1000) throw new Problem(422, "This project has reached its 1,000 task limit.");
    if (existing?.sourceJob && Object.keys(input).some(field => !importedEdits.has(field))) {
        throw new Problem(409, "Recalculate and approve a plan revision to change imported production scope.");
    }
    id ??= crypto.randomUUID();
    const { details, parentId } = await taskDetails(db, member, input, existing, checkMembership);
    if (existing?.sourceJob) {
        const { id, projectId, parentId, status, completedQuantity, actualCost, planRevision, reviewedPlanRevision,
            sourceJob, updatedAt, order, ...original } = existing;
        Object.assign(details, original, Object.fromEntries(Object.keys(input).filter(field =>
            field !== "revision" && field !== "parentId").map(field => [field, details[field]])));
    }
    tasks.set(id, { ...details, parentId });
    validateGraph(tasks, "dependencies", task => task.dependencies);
    validateGraph(tasks, "parent links", task => task.parentId ? [task.parentId] : []);
    return commit(db, project, member, existing ? "task_edited" : "task_created", { taskId: id, parentId, ...details }, {}, (scope, now) => [existing ?
        db.prepare(`UPDATE project_tasks SET parent_id=?, details=?, status='draft',updated_at=? WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
            .bind(parentId, JSON.stringify(details), now, ...key(project), id, ...scope) :
        db.prepare(`INSERT INTO project_tasks (corporation,project_id,id,parent_id,details,status,updated_at) SELECT ?,?,?,?,?,'draft',? WHERE ${guard}`)
            .bind(...key(project), id, parentId, JSON.stringify(details), now, ...scope)]).then(result => ({ ...result, taskId: id }));
}

export async function importTasks(db, project, member, input) {
    checkRevision(project, input.revision);
    editOnly(project, member);
    if (!planning(project.status) || project.plan_revision === null) throw new Problem(409, "Import job drafts from the selected plan during planning.");
    const existing = await tasksFor(db, project.corporation, [project.id]);
    const { snapshot } = await readPlan(db, project, project.plan_revision);
    if (!snapshot.jobs.length) throw new Problem(409, "The selected snapshot has no proposed jobs. Calculate an advanced plan first.");
    const rows = plannedTaskDrafts(project, snapshot, existing);
    if (!rows.length) return { id: project.id, revision: project.revision, imported: 0 };
    const result = await commit(db, project, member, "jobs_imported", { planRevision: project.plan_revision, count: rows.length }, {},
        (scope, now) => [insertPlannedTasks(db, project, rows, scope, now)]);
    return { ...result, imported: rows.length };
}

export function plannedTaskDrafts(project, snapshot, existing) {
    const group = new Map();
    const covered = new Map();
    for (const task of existing) if (task.sourceJob && (task.reviewedPlanRevision ?? task.planRevision) === project.plan_revision &&
        (task.planRevision !== project.plan_revision ? actualStatus(task) !== "cancelled" : true)) covered.set(task.sourceJob, task.id);
    const jobs = snapshot.jobs.map(job => {
        const id = covered.get(job.id) ?? crypto.randomUUID();
        const ids = group.get(job.recipeId) ?? [];
        ids.push(id);
        group.set(job.recipeId, ids);
        return { id, job };
    });
    const rows = jobs.filter(({ job }) => !covered.has(job.id)).map(({ id, job }) => {
        const output = plannedOutput(snapshot, job);
        return { id, job: job.id, details: { title: `${output.name ?? `Type ${output.typeId}`} · ${job.runs} runs`,
            category: job.activity, typeId: output.typeId, item: output.name, quantity: output.quantity, creditsResource: true,
            outputs: job.outputs, blueprintTypeId: job.blueprintTypeId, facilityId: job.facilityId, runs: job.runs,
            assignee: null, department: "", priority: project.profile.priority, due: project.profile.due,
            estimate: job.installationCost, estimateBasis: "installation", durationSeconds: job.durationSeconds,
            dependencies: job.prerequisiteRecipeIds.flatMap(recipe => group.get(recipe) ?? []) } };
    });
    if (existing.length + rows.length > 1000) throw new Problem(422, "This import would exceed 1,000 project tasks.");
    return rows;
}

function plannedOutput(snapshot, job) {
    return job.outputs.find(row => row.typeId === snapshot.target.typeId) ??
        job.outputs.find(row => snapshot.requirements.some(requirement => requirement.typeId === row.typeId &&
            requirement.productionId === job.recipeId)) ?? job.outputs[0];
}

export function matchesImportedJob(snapshot, job, task, tasks, planRevision) {
    if (!snapshot || !job || task?.sourceJob !== job.id || task.planRevision !== planRevision) return false;
    const output = plannedOutput(snapshot, job);
    if (task.typeId !== output.typeId || task.item !== output.name || task.quantity !== output.quantity ||
        task.category !== job.activity || task.blueprintTypeId !== job.blueprintTypeId ||
        task.facilityId !== job.facilityId || task.runs !== job.runs || task.durationSeconds !== job.durationSeconds ||
        task.creditsResource !== true || JSON.stringify(task.outputs) !== JSON.stringify(job.outputs)) return false;
    const required = snapshot.jobs.filter(candidate => job.prerequisiteRecipeIds.includes(candidate.recipeId));
    return task.dependencies.length === required.length && required.every(candidate =>
        task.dependencies.filter(id => {
            const prerequisite = tasks.get(id);
            return prerequisite?.sourceJob === candidate.id &&
                (prerequisite.reviewedPlanRevision ?? prerequisite.planRevision) === planRevision;
        }).length === 1);
}

export function insertPlannedTasks(db, project, rows, scope, now) {
    const payload = JSON.stringify(rows);
    if (new TextEncoder().encode(payload).length > 1500000) throw new Problem(422, "The job drafts are too large to import in one project.");
    return db.prepare(`INSERT INTO project_tasks (corporation,project_id,id,details,status,plan_revision,source_job,updated_at)
            SELECT ?,?,json_extract(value,'$.id'),json_extract(value,'$.details'),'draft',?,json_extract(value,'$.job'),?
            FROM json_each(?) WHERE ${guard}`).bind(...key(project), project.plan_revision, now, payload, ...scope);
}

export async function changeTask(db, project, member, id, input) {
    checkRevision(project, input.revision);
    const tasks = new Map((await tasksFor(db, project.corporation, [project.id])).map(task => [task.id, task]));
    const task = tasks.get(id);
    if (!task) throw new Problem(404, "Task not found.");
    const operation = input.operation;
    if (operation === "link_order") return linkOrder(db, project, member, task, tasks, input);
    if (operation === "carry_forward") {
        editOnly(project, member);
        if (!planning(project.status) || task.planRevision === null || project.plan_revision === null ||
            ["completed", "cancelled"].includes(actualStatus(task))) throw new Problem(409, "Only unfinished imported tasks can be carried forward during planning.");
        return commit(db, project, member, "task_carried_forward", { taskId: id, from: task.reviewedPlanRevision ?? task.planRevision,
            to: project.plan_revision, reason: text(input.reason, "a review note", 2000, true) }, {},
        (scope, now) => [db.prepare(`UPDATE project_tasks SET reviewed_plan_revision=?,updated_at=? WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
            .bind(project.plan_revision, now, ...key(project), id, ...scope)]);
    }
    if (task.order) throw new Problem(409, "Record fulfillment and actual costs on the linked work order.");
    if (operation === "cost") {
        managerOnly(member);
        if (project.status === "archived") throw new Problem(409, "Archived projects are read-only.");
        const cost = money(input.actualCost, "actual task cost");
        return commit(db, project, member, "task_cost_recorded", { taskId: id, from: task.actualCost, actualCost: cost }, {},
            (scope, now) => [db.prepare(`UPDATE project_tasks SET actual_cost=?,updated_at=? WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
                .bind(cost, now, ...key(project), id, ...scope)]);
    }
    if (operation !== "progress") throw new Problem(400, "Choose a task action.");
    if (!member.manager && member.pilot !== project.manager && member.pilot !== task.assignee) throw new Problem(403, "Only task assignees or project managers can record progress.");
    const status = input.status ?? task.status;
    if (closed(project.status) || (project.status !== "active" && !(planning(project.status) && status === "cancelled"))) {
        throw new Problem(409, "Activate the project to record task progress.");
    }
    if (status === "cancelled") editOnly(project, member);
    if (["completed", "cancelled"].includes(task.status) || (status !== task.status && !progressTransitions[task.status].includes(status))) {
        throw new Problem(409, "That task status transition is not allowed.");
    }
    if (status !== "cancelled" && blockedBy(task, tasks).length) throw new Problem(409, "Finish the task prerequisites before recording progress.");
    const quantity = whole(input.completedQuantity ?? task.completedQuantity, "completed quantity", task.completedQuantity, task.quantity);
    if ((status === "completed" && quantity !== task.quantity) || (["draft", "ready"].includes(status) && quantity !== 0)) {
        throw new Problem(400, "Record fulfillment while in progress and confirm the full quantity to complete the task.");
    }
    if (status === "cancelled" && quantity !== task.completedQuantity) throw new Problem(400, "Cancellation cannot change recorded fulfillment.");
    if (status === "cancelled" && (task.completedQuantity > 0 || task.status === "in_progress")) {
        throw new Problem(409, "Reconcile recorded task work before cancellation. Keep its material and blueprint commitments intact.");
    }
    return commit(db, project, member, "task_progress", { taskId: id, from: task.status, to: status, quantity,
        note: text(input.note ?? "", "a progress note", 2000) }, {}, (scope, now) => [db.prepare(`UPDATE project_tasks SET status=?,fulfilled=?,updated_at=?
            WHERE corporation=? AND project_id=? AND id=? AND ${guard}`).bind(status, quantity, now, ...key(project), id, ...scope)]);
}

async function linkOrder(db, project, member, task, tasks, input) {
    managerOnly(member);
    if (task.sourceJob) {
        if (!input.proposalId) throw new Problem(409, "Link imported production through its approved work proposal.");
        const { orderId } = await convertProposal(db, project, member, input, uuid(input.proposalId, "proposal ID"),
            { taskId: task.id, orderId: uuid(input.orderId, "order ID") });
        const current = await db.prepare("SELECT revision FROM corporate_projects WHERE corporation=? AND id=?").bind(...key(project)).first();
        return { id: project.id, revision: current.revision, orderId };
    }
    if (project.status !== "active" || !project.approval || project.approval.planRevision !== project.plan_revision) {
        throw new Problem(409, "Activate the approved project before linking work orders.");
    }
    if (task.order || task.completedQuantity || task.actualCost !== null || !["draft", "ready"].includes(task.status) || blockedBy(task, tasks).length) {
        throw new Problem(409, "Link an unused task with completed prerequisites and no separately recorded costs.");
    }
    const orderId = uuid(input.orderId, "order ID");
    const row = await db.prepare(`SELECT o.item,o.quantity,o.revision,o.status,coalesce(json_extract(o.plan,'$.kind'),'Manufacturing') AS kind,
        (SELECT count(*) FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot AND t.name_key=? WHERE c.id=1) AS matches,
        (SELECT t.name_key FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=? WHERE c.id=1) AS type_name
        FROM orders o WHERE o.corporation=? AND o.id=?`).bind(task.item?.trim().toLowerCase() ?? null, task.typeId, project.corporation, orderId).first();
    if (!row) throw new Problem(404, "Work order not found.");
    if (!task.typeId || row.matches !== 1 || row.type_name !== row.item.trim().toLowerCase() || row.quantity !== task.quantity ||
        row.kind !== orderKinds[task.category] || row.status === "CANCELLED") {
        throw new Problem(400, "Match an unambiguous catalog item, the exact quantity, and a compatible work order category.");
    }
    return commit(db, project, member, "order_linked", { taskId: task.id, orderId }, {},
        (scope, now) => [db.prepare(`UPDATE project_tasks SET order_id=?,updated_at=? WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
            .bind(orderId, now, ...key(project), task.id, ...scope)],
        `AND EXISTS (SELECT 1 FROM orders WHERE corporation=? AND id=? AND revision=?)
         AND NOT EXISTS (SELECT 1 FROM project_tasks WHERE corporation=? AND order_id=?)
         AND NOT EXISTS (SELECT 1 FROM orders o CROSS JOIN json_each(o.reserved) r
             LEFT JOIN sde_catalog c ON c.id=1 LEFT JOIN sde_types s ON s.snapshot=c.snapshot AND s.name_key=lower(trim(r.key))
             AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=s.name_key)=1
             WHERE o.corporation=? AND o.id=? AND o.status<>'COMPLETE' AND r.value >
               coalesce((SELECT required FROM project_resource_scope scope WHERE scope.corporation=o.corporation AND scope.project_id=? AND scope.type_id=s.type_id),0)
               -(SELECT coalesce(sum(quantity),0) FROM resource_allocations a WHERE a.corporation=o.corporation AND a.project_id=?
                 AND a.type_id=s.type_id AND a.kind='stock' AND a.status IN ('reserved','consumed'))
               -(SELECT coalesce(sum(quantity),0) FROM project_legacy_commitments l WHERE l.corporation=o.corporation AND l.project_id=? AND l.type_id=s.type_id))`,
        [project.corporation, orderId, row.revision, project.corporation, orderId, project.corporation, orderId, project.id, project.id, project.id]);
}
