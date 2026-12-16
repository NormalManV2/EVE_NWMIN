import { Problem } from "./http.js";
import { advancedProduction } from "./advanced-production.js";
import { calculateProduction } from "./production-planner.js";
import { productionData } from "./production-data.js";
import { activityStatement, actualStatus, categories, checkRevision, closed, commit, date, editOnly, guard, itemNames, key,
    managerOnly, money, pilots, planning, priorities, select, taskCategories, tasksFor, text, uuid, whole } from "./project-store.js";

const transitions = {
    draft: ["planning", "cancelled"], planning: ["pending_approval", "cancelled"],
    pending_approval: ["approved", "planning", "cancelled"], approved: ["active", "planning", "cancelled"],
    active: ["on_hold", "completed", "cancelled"], on_hold: ["active", "planning", "cancelled"],
    completed: ["archived"], cancelled: ["archived"], archived: []
};

export function actions(project, member) {
    if (member.manager) return transitions[project.status];
    if (project.manager !== member.pilot) return [];
    return transitions[project.status].filter(status => status === "pending_approval" ||
        (status === "planning" && ["draft", "pending_approval"].includes(project.status)));
}

function quantityList(rows, label) {
    if (!Array.isArray(rows) || rows.length > 100) throw new Problem(400, `Enter up to 100 ${label}.`);
    const result = rows.map(row => ({ typeId: whole(row?.typeId, "item type ID", 1, 2147483647), quantity: whole(row.quantity, "quantity") }));
    if (new Set(result.map(row => row.typeId)).size !== result.length) throw new Problem(400, `Use one line per item in ${label}.`);
    return result;
}

async function profile(db, member, input, current, checkMembership, industrial) {
    const previous = current?.profile ?? {};
    const manager = input.manager ?? current?.manager ?? member.pilot;
    if (manager !== (current?.manager ?? member.pilot)) {
        managerOnly(member);
        await pilots(member, [manager], checkMembership);
    }
    const participantIds = input.participants === undefined ? previous.participants ?? [] : await pilots(member, input.participants, checkMembership);
    const managerName = manager === member.pilot ? member.name : manager === current?.manager ? current.manager_name :
        (await db.prepare(`SELECT name FROM sessions WHERE corporation=? AND pilot=? AND kind<>'pair' ORDER BY verified DESC LIMIT 1`)
            .bind(member.corporation, manager).first())?.name ?? `Character ${manager}`;
    if (industrial && (input.targets !== undefined || input.resources !== undefined)) {
        throw new Problem(400, "Recalculate the industrial plan to change its target or material requirements.");
    }
    const targets = input.targets === undefined ? previous.targets ?? [] : quantityList(input.targets, "target products");
    const resources = input.resources === undefined ? previous.resources ?? [] : quantityList(input.resources, "resource requirements");
    const validated = [input.targets === undefined ? [] : targets, input.resources === undefined ? [] : resources].flat();
    const names = await itemNames(db, validated.map(row => row.typeId));
    const named = rows => rows.map(row => ({ ...row, name: names.get(row.typeId) ?? row.name }));
    const updated = { name: text(input.name ?? previous.name ?? "", "a project name", 120, true),
        description: text(input.description ?? previous.description ?? "", "a description", 3000),
        category: select(input.category ?? previous.category ?? "general_operations", categories, "project category"),
        priority: select(input.priority ?? previous.priority ?? "normal", priorities, "priority"),
        due: input.due === undefined ? previous.due ?? null : date(input.due, "the completion deadline"),
        participants: participantIds, targets: named(targets), resources: named(resources),
        notes: text(input.notes ?? previous.notes ?? "", "project notes", 4000) };
    return { manager, managerName, profile: updated };
}

async function calculate(db, member, input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Problem(400, "Supply production planner inputs.");
    const result = input.advanced === undefined ? await calculateProduction(productionData(db, member.corporation), input) :
        await advancedProduction(db, member, input);
    const { facilityProfiles, jobs, costs, ...plan } = result;
    // Preserve the calculation but keep producer identities and facility profile details out of shared archives.
    const snapshot = { ...plan, jobs: (jobs ?? []).map(({ proposed, modifiers, ...job }) => ({ ...job,
        proposed: proposed ? { startSeconds: proposed.startSeconds, endSeconds: proposed.endSeconds } : null,
        modifiers: { facility: modifiers.facility ? { materialReduction: modifiers.facility.materialReduction,
            timeReduction: modifiers.facility.timeReduction, indexReduction: modifiers.facility.indexReduction, tax: modifiers.facility.tax } : null,
        rig: modifiers.rig ? { name: modifiers.rig.name, materialReduction: modifiers.rig.materialReduction,
            timeReduction: modifiers.rig.timeReduction, securityMultiplier: modifiers.rig.securityMultiplier } : null, skills: modifiers.skills } })),
        facilities: (facilityProfiles ?? []).map(({ id, name, structureType, systemId, operational }) => ({ id, name, structureType, systemId, operational })),
        costs: costs ? { complete: costs.complete, procurement: costs.procurement, projectedCash: costs.projectedCash,
            total: costs.total, inventoryBasis: costs.inventoryBasis, installationCosts: costs.installationCosts,
            grossSaleProceeds: costs.grossSaleProceeds, netSaleProceeds: costs.netSaleProceeds, profit: costs.profit,
            issues: costs.issues, profitIssues: costs.profitIssues, staleSources: costs.staleSources, assumptions: costs.assumptions,
            items: costs.items } : null };
    const serialized = JSON.stringify(snapshot);
    if (new TextEncoder().encode(serialized).length > 1500000) throw new Problem(422, "The production plan is too large to store as one project revision.");
    return { estimate: snapshot.costs?.total ?? null, release: snapshot.catalog.release, parameters: JSON.stringify(input), serialized };
}

function insertSnapshot(db, scope, version, plan, author, now, token) {
    return db.prepare(`INSERT INTO project_plans SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard}`)
        .bind(...scope, version, plan.parameters, plan.serialized, plan.estimate, plan.release, author, now, ...scope, token);
}

export async function readPlan(db, project, version) {
    const row = await db.prepare("SELECT * FROM project_plans WHERE corporation=? AND project_id=? AND version=?")
        .bind(...key(project), version).first();
    if (!row) throw new Problem(404, "Plan revision not found.");
    return { version, estimate: row.estimate, release: row.release, author: row.author, createdAt: row.created_at,
        snapshot: JSON.parse(row.snapshot), parameters: JSON.parse(row.parameters) };
}

export async function createProject(db, member, input, checkMembership) {
    const details = await profile(db, member, input, null, checkMembership, input.plan !== undefined);
    const plan = input.plan === undefined ? null : await calculate(db, member, input.plan);
    const estimate = input.estimatedBudget === undefined ? plan?.estimate ?? null : money(input.estimatedBudget, "estimated budget");
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const token = crypto.randomUUID();
    const revision = plan ? 1 : null;
    const scope = [member.corporation, id];
    const commands = [db.prepare(`INSERT INTO corporate_projects (corporation,id,manager,manager_name,profile,status,mutation,
        plan_revision,latest_plan,original_estimate,current_estimate,created_at,updated_at) VALUES (?,?,?,?,?,'draft',?,?,?,?,?,?,?)`)
        .bind(...scope, details.manager, details.managerName, JSON.stringify(details.profile), token, revision, revision, estimate, estimate, now, now)];
    if (plan) commands.push(insertSnapshot(db, scope, 1, plan, member.pilot, now, token));
    commands.push(activityStatement(db, scope, token, member, now, "created", { planRevision: revision, estimate }));
    await db.batch(commands);
    return { id, revision: 1, planRevision: revision };
}

export async function updateProject(db, project, member, input, checkMembership) {
    checkRevision(project, input.revision);
    if (!planning(project.status)) throw new Problem(409, "Return this project to planning to change its scope.");
    editOnly(project, member);
    const details = await profile(db, member, input, project, checkMembership, project.plan_revision !== null);
    const estimate = input.estimatedBudget === undefined ? project.current_estimate : money(input.estimatedBudget, "estimated budget");
    const changesResourceScope = JSON.stringify(details.profile.resources) !== JSON.stringify(project.profile.resources);
    return commit(db, project, member, "scope_updated", { manager: details.manager, estimatedBudget: estimate,
        targets: details.profile.targets, resources: details.profile.resources, priority: details.profile.priority, due: details.profile.due },
    { profile: JSON.stringify(details.profile), manager: details.manager, manager_name: details.managerName,
        current_estimate: estimate, original_estimate: project.original_estimate ?? estimate }, undefined,
    changesResourceScope ? "AND NOT EXISTS (SELECT 1 FROM resource_allocations a WHERE a.corporation=corporate_projects.corporation AND a.project_id=corporate_projects.id AND a.status='reserved')" : "");
}

export async function transitionProject(db, project, member, input) {
    checkRevision(project, input.revision);
    const status = input.status;
    if (!transitions[project.status].includes(status)) throw new Problem(409, "That project status transition is not allowed.");
    if (!actions(project, member).includes(status)) throw new Problem(403, "A corporation manager is required for this transition.");
    const reason = text(input.reason ?? "", "a transition note", 2000);
    const changes = { status };
    let approval = project.approval;
    if (["pending_approval", "active"].includes(status)) {
        const tasks = await tasksFor(db, project.corporation, [project.id]);
        if (tasks.some(task => task.planRevision !== null && (task.reviewedPlanRevision ?? task.planRevision) !== project.plan_revision &&
            !["completed", "cancelled"].includes(actualStatus(task)))) {
            throw new Problem(409, "Reconcile unfinished task drafts from older plan revisions before proceeding.");
        }
    }
    if (status === "approved") {
        const budget = money(input.approvedBudget, "approved budget");
        if (budget === null || input.planRevision !== project.plan_revision) throw new Problem(400, "Approve an explicit budget and the current plan revision.");
        approval = { approvedBy: member.pilot, name: member.name, at: new Date().toISOString(), planRevision: project.plan_revision, budget };
        changes.approval = JSON.stringify(approval);
    }
    if (status === "active" && (!approval || approval.planRevision !== project.plan_revision)) throw new Problem(409, "The selected plan requires approval.");
    if (status === "planning") changes.approval = null;
    if (status === "completed") {
        const tasks = await tasksFor(db, project.corporation, [project.id]);
        if (tasks.some(task => !["completed", "cancelled"].includes(actualStatus(task)))) throw new Problem(409, "Complete or cancel all project tasks first.");
    }
    return commit(db, project, member, "status_changed", { from: project.status, to: status, reason,
        ...(approval ? { approval } : {}) }, changes);
}

export async function recalculateProject(db, project, member, input) {
    checkRevision(project, input.revision);
    editOnly(project, member);
    if (closed(project.status)) throw new Problem(409, "Closed projects cannot be recalculated.");
    const current = project.plan_revision === null ? null : await readPlan(db, project, project.plan_revision);
    const parameters = input.plan ?? (current ? { ...current.parameters, ...(input.quantity === undefined ? {} : { quantity: input.quantity }) } : null);
    const plan = await calculate(db, member, parameters);
    const version = (project.latest_plan ?? 0) + 1;
    const result = await commit(db, project, member, "plan_proposed", { version, basedOn: project.plan_revision, estimate: plan.estimate },
        { latest_plan: version }, (scope, now) => [insertSnapshot(db, scope.slice(0, 2), version, plan, member.pilot, now, scope[2])]);
    return { ...result, planRevision: version };
}

export async function applyProjectPlan(db, project, member, input) {
    checkRevision(project, input.revision);
    editOnly(project, member);
    if (!planning(project.status)) throw new Problem(409, "Return this project to planning before applying a candidate plan.");
    const version = whole(input.planRevision, "plan revision");
    if (version === project.plan_revision || version !== project.latest_plan) throw new Problem(409, "Review and apply the latest candidate plan.");
    const candidate = await readPlan(db, project, version);
    const held = await db.prepare(`SELECT 1 FROM resource_allocations WHERE corporation=? AND project_id=? AND status='reserved' LIMIT 1`).bind(...key(project)).first();
    if (held) managerOnly(member);
    return commit(db, project, member, "plan_applied", { from: project.plan_revision, to: version, estimate: candidate.estimate,
        review: text(input.reason ?? "", "a review note", 2000) }, { plan_revision: version, approval: null,
        current_estimate: candidate.estimate, original_estimate: project.original_estimate ?? candidate.estimate }, undefined,
    `AND NOT EXISTS (SELECT 1 FROM resource_allocations a WHERE a.corporation=corporate_projects.corporation AND a.project_id=corporate_projects.id
        AND a.status='reserved' AND (a.kind<>'stock' OR coalesce((SELECT r.value->>'grossRequired' FROM project_plans s
            CROSS JOIN json_each(s.snapshot,'$.requirements') r WHERE s.corporation=a.corporation AND s.project_id=a.project_id AND s.version=?
            AND r.value->>'typeId'=a.type_id AND r.value->>'typeId'<>s.snapshot->'target'->>'typeId'),0)<
            (SELECT sum(x.quantity) FROM resource_allocations x WHERE x.corporation=a.corporation AND x.project_id=a.project_id
             AND x.kind='stock' AND x.type_id=a.type_id AND x.status IN ('reserved','consumed'))+
            (SELECT coalesce(sum(l.quantity),0) FROM project_legacy_commitments l WHERE l.corporation=a.corporation
             AND l.project_id=a.project_id AND l.type_id=a.type_id)))`, [version]);
}

export async function recordNote(db, project, member, input) {
    checkRevision(project, input.revision);
    if (closed(project.status)) throw new Problem(409, "This project is closed.");
    if (!member.manager && member.pilot !== project.manager && !project.profile.participants.includes(member.pilot)) {
        throw new Problem(403, "Only project participants can add notes.");
    }
    return commit(db, project, member, "note", { note: text(input.note, "a project note", 4000, true) });
}

export async function recordExpense(db, project, member, input) {
    checkRevision(project, input.revision);
    managerOnly(member);
    if (project.status === "archived") throw new Problem(409, "Archived projects are read-only.");
    if (input.voidId !== undefined) {
        const id = uuid(input.voidId, "expense ID");
        const exists = await db.prepare("SELECT 1 FROM project_expenses WHERE corporation=? AND project_id=? AND id=? AND voided_at IS NULL")
            .bind(...key(project), id).first();
        if (!exists) throw new Problem(404, "Active expense not found.");
        return commit(db, project, member, "expense_voided", { id, reason: text(input.reason, "a correction reason", 2000, true) }, {},
            (scope, now) => [db.prepare(`UPDATE project_expenses SET voided_at=? WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
                .bind(now, ...key(project), id, ...scope)]);
    }
    const expense = { id: crypto.randomUUID(), amount: money(input.amount, "expense amount"),
        category: select(input.category ?? "administrative", taskCategories, "expense category"),
        description: text(input.description, "an expense description", 1000, true) };
    if (expense.amount === null || expense.amount === "0.00") throw new Problem(400, "Enter a positive expense amount.");
    return commit(db, project, member, "expense_recorded", expense, {}, (scope, now) => [db.prepare(`INSERT INTO project_expenses
        SELECT ?,?,?,?,?,?,?,NULL WHERE ${guard}`).bind(...key(project), expense.id, expense.category, expense.amount, expense.description, now, ...scope)]);
}
