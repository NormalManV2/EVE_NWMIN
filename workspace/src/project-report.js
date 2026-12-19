import { formatDecimal, halfUp, SCALE } from "./industrial-math.js";
import { Problem } from "./http.js";
import { productionData } from "./production-data.js";
import { actions, readPlan } from "./projects.js";
import { blockedBy } from "./project-tasks.js";
import { actualStatus, closed, editor, key, taskCategories, tasksFor, unpackProject } from "./project-store.js";
import { eligibilityReason, industrialJobReferences, industrialReady, productionUnassigned } from "./industrial-eligibility.js";
import { budgetProjection, projectCommitments } from "./project-budget.js";
import { canViewProjectFinances } from "./financial-access.js";

const resourceTasks = new Set(["mining", "planetary", "procurement"]);
const asMoney = value => value === null ? null : formatDecimal(value);
export const recordedISK = value => {
    const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
    return (value.startsWith("-") ? -1n : 1n) * (BigInt(whole) * SCALE + BigInt(fraction.padEnd(8, "0")));
};
const signed = recordedISK;
const sum = (total, quantity) => {
    if (!Number.isSafeInteger(total + quantity)) throw new Problem(422, "A resource total exceeds the safe integer range.");
    return total + quantity;
};

function produced(task) {
    return task.order ? task.order.custody.produced ?? 0 : task.completedQuantity;
}

export function orderCost(actual) {
    return actual === null ? null : Object.entries(actual).reduce((total, [field, amount]) =>
        field === "Sale proceeds" ? total : total + signed(amount), 0n);
}

function presentTasks(tasks, now) {
    const byId = new Map(tasks.map(task => [task.id, task]));
    return tasks.map(task => {
        const actual = actualStatus(task);
        const blockers = ["completed", "cancelled"].includes(actual) ? [] : blockedBy(task, byId);
        const actualCost = task.order ? asMoney(orderCost(task.order.actual)) : task.actualCost;
        const outdated = task.due !== null && task.due < now && !["completed", "cancelled"].includes(actual);
        return { ...task, status: actual, progressStatus: blockers.length ? "blocked" : actual, completedQuantity: produced(task),
            fulfillmentQuantity: task.order ? Math.min(task.quantity, task.order.custody.fulfilled) : task.completedQuantity,
            actualCost, costSource: actualCost === null ? null : task.order ? "work_order" : "manual", blockers, overdue: outdated,
            assignee: task.order ? task.order.assignee : task.assignee };
    });
}

function groupProgress(tasks) {
    const included = tasks.filter(task => task.status !== "cancelled");
    const filled = included.reduce((total, task) => total + halfUp(BigInt(task.fulfillmentQuantity) * 10000n, BigInt(task.quantity)), 0n);
    return { total: included.length, completed: included.filter(task => task.status === "completed").length,
        percent: included.length ? Number(halfUp(filled, BigInt(included.length))) / 100 : null };
}

function taskProgress(tasks) {
    const parents = new Set(tasks.filter(task => task.parentId && task.status !== "cancelled").map(task => task.parentId));
    const leaves = tasks.filter(task => !parents.has(task.id));
    const open = tasks.filter(task => !["completed", "cancelled"].includes(task.status));
    return { overall: groupProgress(leaves), categories: Object.fromEntries(taskCategories.map(category =>
        [category, groupProgress(leaves.filter(task => task.category === category))])),
        acquisition: groupProgress(leaves.filter(task => resourceTasks.has(task.category))), remaining: open.length,
        blocked: open.filter(task => task.progressStatus === "blocked").length, overdue: open.filter(task => task.overdue).length,
        cancelled: tasks.filter(task => task.status === "cancelled").length };
}

function expenditure(project, tasks, expenses, snapshot, commitments = []) {
    let manual = 0n;
    let linked = 0n;
    const breakdown = new Map();
    const record = (category, cost, source) => {
        if (source === "work_order") linked += cost;
        else manual += cost;
        breakdown.set(category, (breakdown.get(category) ?? 0n) + cost);
    };
    for (const task of tasks) if (task.actualCost !== null) record(task.category, signed(task.actualCost), task.costSource);
    for (const expense of expenses) if (!expense.voided_at) record(expense.category, signed(expense.amount), "manual");
    const actual = manual + linked;
    const budget = project.approval ? signed(project.approval.budget) : null;
    const projection = budgetProjection(project, tasks, commitments, actual, orderCost);
    const projected = projection.projected === null ? null : signed(projection.projected);
    const projectedProceeds = snapshot?.costs?.netSaleProceeds ?? null;
    return { originalEstimate: project.original_estimate, revisedEstimate: project.current_estimate, approvedBudget: asMoney(budget),
        actualRecorded: asMoney(actual), manualRecorded: asMoney(manual), workOrderRecorded: asMoney(linked), verifiedWallet: null,
        remainingBudget: asMoney(budget === null ? null : budget - actual),
        utilizationPercent: budget > 0n ? formatDecimal(halfUp(actual * 100n * SCALE, budget)) : null,
        estimatedOutstanding: projection.outstanding, outstandingBasis: "known remaining commitments and forecast",
        budgetVariance: projection.variance, overBudget: projection.over, unknownCommitments: projection.unknownCommitments,
        approvedUnconverted: projection.approvedUnconverted, openConverted: projection.openConverted,
        uncommittedForecast: projection.uncommittedForecast, uncommittedBudget: projection.remaining,
        knownExposure: projection.knownExposure, missingActual: projection.missingActual, projectedTotal: projection.projected,
        estimatedProjectValue: snapshot?.costs?.grossSaleProceeds ?? null,
        plannedProfit: snapshot?.costs?.profit ?? null, projectedProfit: asMoney(projectedProceeds === null || projected === null ||
            snapshot?.costs?.profit == null ? null : signed(projectedProceeds) - projected),
        breakdown: [...breakdown].map(([category, amount]) => ({ category, amount: asMoney(amount) })) };
}

async function resourceReport(db, project, snapshot, tasks) {
    const requirements = snapshot ? snapshot.requirements.filter(row => row.typeId !== snapshot.target.typeId) : project.profile.resources;
    if (!requirements.length) return { items: [], warnings: [] };
    const data = productionData(db, project.corporation);
    const active = await db.prepare("SELECT snapshot FROM sde_catalog WHERE id=?").bind(1).first();
    const stockRows = active ? await data.scopedStock(active.snapshot, requirements.map(row => row.typeId)) : [];
    const reservations = tasks.filter(task => task.order && !["COMPLETE", "CANCELLED"].includes(task.order.status))
        .flatMap(task => Object.entries(task.order.reserved ?? {}));
    const { results: projectHolds } = await db.prepare(`SELECT type_id AS typeId,
        sum(CASE WHEN status='reserved' AND order_id IS NULL THEN quantity ELSE 0 END) AS held,
        sum(CASE WHEN status='consumed' THEN quantity ELSE 0 END) AS consumed
        FROM resource_allocations WHERE corporation=? AND project_id=? AND kind='stock' GROUP BY type_id`).bind(...key(project)).all();
    const { results: legacyUsed } = await db.prepare(`SELECT type_id AS typeId,sum(quantity) AS consumed FROM project_legacy_commitments
        WHERE corporation=? AND project_id=? AND status IN ('COMPLETE','CANCELLED') GROUP BY type_id`).bind(...key(project)).all();
    const holds = new Map(projectHolds.map(row => [row.typeId, row]));
    const used = new Map(legacyUsed.map(row => [row.typeId, row.consumed]));
    const labels = [...new Set([...stockRows.map(row => row.item), ...reservations.map(([name]) => name)].map(name => name.trim().toLowerCase()))];
    const warnings = [];
    const completeStock = Boolean(active) && stockRows.length <= 1000 && labels.length <= 2000;
    if (!completeStock) warnings.push("Current stock could not be resolved within the catalog and inventory limits.");
    const matches = completeStock ? new Map((await data.stockTypes(active.snapshot, labels)).map(row => [row.nameKey, row])) : new Map();
    const unknown = completeStock ? labels.filter(label => matches.get(label)?.matches !== 1) : [];
    if (unknown.length) warnings.push(`Excluded ${unknown.length} stock or reservation labels without a unique catalog match.`);
    const balances = new Map();
    const getBalance = id => {
        if (!balances.has(id)) balances.set(id, { stock: 0, reserved: 0, available: 0, confirmed: 0, incoming: 0, acquired: 0 });
        return balances.get(id);
    };
    for (const row of stockRows) {
        const found = matches.get(row.item.trim().toLowerCase());
        if (found?.matches !== 1) continue;
        const balance = getBalance(found.typeId);
        balance.stock = sum(balance.stock, row.quantity);
        balance.available = sum(balance.available, Math.max(0, row.available));
        balance.reserved = sum(balance.reserved, Math.max(0, row.quantity - row.available));
    }
    for (const [name, quantity] of reservations) {
        const found = matches.get(name.trim().toLowerCase());
        if (found?.matches !== 1) continue;
        const balance = getBalance(found.typeId);
        balance.confirmed = sum(balance.confirmed, quantity);
    }
    for (const task of tasks) {
        if (task.typeId === null || !task.creditsResource || ["hauling", "refining"].includes(task.category)) continue;
        const balance = getBalance(task.typeId);
        if (!task.order) {
            balance.acquired = sum(balance.acquired, task.completedQuantity);
            if (!task.order && task.status === "completed") for (const output of task.outputs ?? []) if (output.typeId !== task.typeId) {
                const coProduct = getBalance(output.typeId);
                coProduct.acquired = sum(coProduct.acquired, output.quantity);
            }
        }
        else if (!["CANCELLED", "REQUESTED"].includes(task.order.status)) balance.incoming = sum(balance.incoming, Math.max(0, task.quantity - task.fulfillmentQuantity));
    }
    const items = requirements.map(row => {
        const balance = getBalance(row.typeId);
        const required = row.grossRequired ?? row.quantity;
        const acquired = Math.min(required, balance.acquired);
        const consumed = sum(used.get(row.typeId) ?? 0, holds.get(row.typeId)?.consumed ?? 0);
        const remaining = Math.max(0, required - Math.max(acquired, consumed));
        const confirmed = completeStock ? Math.min(remaining, sum(balance.confirmed, holds.get(row.typeId)?.held ?? 0)) : null;
        const proposed = completeStock ? Math.min(remaining - confirmed, balance.available, row.stockAllocated ?? balance.available) : null;
        return { typeId: row.typeId, name: row.name, required, acquired, consumed, remaining,
            stock: completeStock ? balance.stock : null, reserved: completeStock ? balance.reserved : null,
            available: completeStock ? balance.available : null, proposed, confirmed,
            expectedIncoming: balance.incoming, shortage: completeStock ? Math.max(0, remaining - confirmed - proposed) : null,
            plannedProduction: row.proposedProduction ?? 0, plannedProcurement: row.proposedProcurement ?? 0 };
    });
    return { items, warnings };
}

function comparison(before, after) {
    const old = before?.snapshot;
    const next = after.snapshot;
    const collect = (data, select) => new Map((data ?? []).map(row => [select(row), row]));
    const oldItems = collect(old?.requirements, row => row.typeId);
    const newItems = collect(next.requirements, row => row.typeId);
    const resources = [...new Set([...oldItems.keys(), ...newItems.keys()])].sort((a, b) => a - b).flatMap(typeId => {
        const left = oldItems.get(typeId), right = newItems.get(typeId);
        const was = { required: left?.grossRequired ?? 0, shortage: left?.shortage ?? 0, sourcing: left?.strategy ?? null };
        const is = { required: right?.grossRequired ?? 0, shortage: right?.shortage ?? 0, sourcing: right?.strategy ?? null };
        return JSON.stringify(was) === JSON.stringify(is) ? [] : [{ typeId, name: right?.name ?? left?.name, before: was, after: is }];
    });
    const oldJobs = collect(old?.jobs, row => row.id), newJobs = collect(next.jobs, row => row.id);
    const state = row => row ? { runs: row.runs, durationSeconds: row.durationSeconds, blueprint: row.blueprint.recordId,
        facility: row.facilityId, eligibleFacilities: row.eligibleFacilityIds, availableSlots: row.producers.availableSlots,
        eligibleProducers: row.producers.eligible, blocker: row.scheduleBlocker, installationCost: row.installationCost } : null;
    const jobs = [...new Set([...oldJobs.keys(), ...newJobs.keys()])].sort().flatMap(id => {
        const left = state(oldJobs.get(id)), right = state(newJobs.get(id));
        return JSON.stringify(left) === JSON.stringify(right) ? [] : [{ id, before: left, after: right }];
    });
    const selected = data => (data?.production ?? []).map(recipe => ({ id: recipe.id, runs: recipe.runs, uncovered: recipe.blueprint.uncoveredRuns }));
    const estimate = data => ({ cost: data?.costs?.total ?? null, projectedSeconds: data?.schedule?.projectedDurationSeconds ?? null,
        criticalPathSeconds: data?.schedule?.criticalPathSeconds ?? null, baseSeconds: data?.totalBaseDurationSeconds ?? null,
        release: data?.catalog.release ?? null, recipes: selected(data) });
    return { resources, jobs, before: estimate(old), after: estimate(next) };
}

function projectSummary(project, member, progress, financial) {
    return { id: project.id, ...project.profile, status: project.status, revision: project.revision,
        manager: { id: project.manager, name: project.manager_name }, approval: project.approval, createdAt: project.created_at, updatedAt: project.updated_at,
        planRevision: project.plan_revision, latestPlan: project.latest_plan, canEdit: editor(project, member), canManage: member.manager,
        transitions: actions(project, member), progress, financial };
}

export async function listProjects(db, member, { offset, status }) {
    const { results } = await db.prepare(`SELECT * FROM corporate_projects WHERE corporation=? AND
        (status=? OR (?='' AND status<>'archived')) ORDER BY updated_at DESC,id LIMIT 21 OFFSET ?`)
        .bind(member.corporation, status, status, offset).all();
    const page = results.slice(0, 20).map(unpackProject);
    const ids = page.map(project => project.id);
    const [tasks, expenses, commitments] = await Promise.all([tasksFor(db, member.corporation, ids),
        readExpenses(db, member.corporation, ids), projectCommitments(db, member.corporation, ids)]);
    const now = new Date().toISOString();
    return { canManage: member.manager, nextOffset: results.length > 20 ? offset + 20 : null, items: page.map(project => {
        const own = presentTasks(tasks.filter(task => task.projectId === project.id), now);
        return projectSummary(project, member, taskProgress(own), expenditure(project, own,
            expenses.filter(row => row.project_id === project.id), null, commitments.get(project.id)));
    }) };
}

export async function commandProjectReports(db, member, projects, now) {
    const ids = projects.map(project => project.id);
    const financeIds = projects.filter(project => canViewProjectFinances(member, project.manager)).map(project => project.id);
    const [tasks, expenses, plans, commitments] = await Promise.all([tasksFor(db, member.corporation, ids, { reservations: false }),
        financeIds.length ? readExpenses(db, member.corporation, financeIds) : [],
        db.prepare(`SELECT p.id, json_extract(s.snapshot,'$.costs.netSaleProceeds') AS netSaleProceeds,
            json_extract(s.snapshot,'$.costs.profit') AS profit, json_array_length(s.snapshot,'$.jobs') AS jobs
            FROM json_each(?) ids CROSS JOIN corporate_projects p ON p.corporation=? AND p.id=ids.value
            LEFT JOIN project_plans s ON s.corporation=p.corporation AND s.project_id=p.id AND s.version=p.plan_revision`)
            .bind(JSON.stringify(ids), member.corporation).all(),
        financeIds.length ? projectCommitments(db, member.corporation, financeIds) : new Map()]);
    const group = (rows, select) => {
        const groups = new Map();
        for (const row of rows) {
            const id = select(row);
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(row);
        }
        return groups;
    };
    const byProject = group(tasks, row => row.projectId);
    const expensesByProject = group(expenses, row => row.project_id);
    const estimates = new Map(plans.results.map(row => [row.id, row]));
    return projects.map(project => {
        const own = presentTasks(byProject.get(project.id) ?? [], now);
        const estimate = estimates.get(project.id);
        const progress = taskProgress(own);
        const financial = canViewProjectFinances(member, project.manager) ?
            expenditure(project, own, expensesByProject.get(project.id) ?? [], { costs: estimate }, commitments.get(project.id)) : null;
        return { id: project.id, name: project.profile.name, category: project.profile.category, status: project.status, due: project.profile.due,
            manager: project.manager_name, progress, financial, plannedJobs: estimate?.jobs ?? null,
            activeOrders: own.filter(task => task.order && !["COMPLETE", "CANCELLED"].includes(task.order.status)).length,
            blockers: own.filter(task => task.blockers.length).slice(0, 3).map(task => ({ id: task.id, title: task.title })) };
    });
}

async function readExpenses(db, corporation, ids) {
    const { results } = await db.prepare(`SELECT e.project_id,e.id,e.category,e.amount,e.description,e.recorded_at,e.voided_at FROM json_each(?) selected
        CROSS JOIN project_expenses e ON e.corporation=? AND e.project_id=selected.value ORDER BY e.recorded_at DESC,e.id`)
        .bind(JSON.stringify(ids), corporation).all();
    return results;
}

export async function projectBudgetBasis(db, project) {
    const ids = [project.id];
    const [tasks, expenses, commitments] = await Promise.all([
        tasksFor(db, project.corporation, ids, { reservations: false }),
        readExpenses(db, project.corporation, ids), projectCommitments(db, project.corporation, ids)
    ]);
    const orders = tasks.flatMap(task => task.order ? [{ id: task.order.id, revision: task.order.revision }] : []);
    return { finances: expenditure(project, presentTasks(tasks, new Date().toISOString()), expenses, null, commitments.get(project.id)), orders };
}

export async function activityFor(db, project, before, taskId) {
    const { results } = await db.prepare(`SELECT revision,actor,actor_name AS name,occurred_at AS at,kind,data FROM project_activity
        WHERE corporation=? AND project_id=? AND revision<? AND (? IS NULL OR json_extract(data,'$.taskId')=?)
        ORDER BY revision DESC LIMIT 51`).bind(...key(project), before, taskId, taskId).all();
    return { items: results.slice(0, 50).map(row => ({ ...row, data: JSON.parse(row.data) })), nextBefore: results.length > 50 ? results[49].revision : null };
}

export async function projectDetails(db, project, member) {
    const candidateVersion = project.latest_plan === project.plan_revision ? null : project.latest_plan;
    const [tasks, expenses, plan, candidate, versions, activity, priorApproval, closure, references, dispatch, commitments] = await Promise.all([
        tasksFor(db, project.corporation, [project.id]), readExpenses(db, project.corporation, [project.id]),
        project.plan_revision === null ? null : readPlan(db, project, project.plan_revision),
        candidateVersion === null ? null : readPlan(db, project, candidateVersion),
        db.prepare(`SELECT version,estimate,release,author,created_at AS createdAt FROM project_plans WHERE corporation=? AND project_id=?
            ORDER BY version DESC LIMIT 100`).bind(...key(project)).all(), activityFor(db, project, Number.MAX_SAFE_INTEGER, null),
        db.prepare(`SELECT json_extract(data,'$.approval') AS approval FROM project_activity WHERE corporation=? AND project_id=?
            AND kind='status_changed' AND json_extract(data,'$.to')='approved' ORDER BY revision DESC LIMIT 1`).bind(...key(project)).first(),
        closed(project.status) ? db.prepare(`SELECT data->'completion' AS completion FROM project_activity
            WHERE corporation=? AND project_id=? AND kind='status_changed' AND data->>'to'='completed'
            ORDER BY revision DESC LIMIT 1`).bind(...key(project)).first() : null,
        project.plan_revision === null ? null : industrialJobReferences(db, ...key(project)),
        project.plan_revision === null ? null : db.prepare(`SELECT o.id,i.blocker,${industrialReady("o")} AS eligible
            FROM industrial_order_policy i JOIN orders o ON o.corporation=i.corporation AND o.id=i.order_id
            WHERE i.corporation=? AND i.project_id=? AND ${productionUnassigned("o")}`).bind(...key(project)).all(),
        projectCommitments(db, project.corporation, [project.id])
    ]);
    const now = new Date().toISOString();
    const progress = presentTasks(tasks, now);
    const assigned = new Map(dispatch?.results.map(row => [row.id, row]));
    for (const task of progress) if (task.sourceJob && !["completed", "cancelled"].includes(task.status)) {
        const row = assigned.get(task.order?.id);
        const current = task.planRevision === project.plan_revision && project.approval?.planRevision === project.plan_revision;
        const blueprintReady = Boolean(current && references?.holds.some(hold => hold.jobId === task.sourceJob &&
            hold.taskId === task.id && hold.orderId === (task.order?.id ?? null)));
        const code = row?.blocker ?? (row && !row.eligible ? "producer_capacity" : null);
        task.industrial = { blueprintReady, assignment: row ? { eligible: Boolean(row.eligible),
            blockers: code ? [eligibilityReason(code)] : [] } : null };
        if (code) task.progressStatus = "blocked";
    }
    const schedule = plan?.snapshot.schedule;
    const projectedSeconds = schedule?.projectedDurationSeconds ?? null;
    const forecast = projectedSeconds === null ? null : Date.parse(schedule.asOf) + 1000 * projectedSeconds;
    return { ...projectSummary(project, member, taskProgress(progress), expenditure(project, progress, expenses, plan?.snapshot, commitments.get(project.id))),
        targets: plan ? [plan.snapshot.target] : project.profile.targets, tasks: progress, expenses, plan, candidate: candidate ?
            { version: candidate.version, release: candidate.release, estimate: candidate.estimate, comparison: comparison(plan, candidate) } : null,
        versions: versions.results, activity, lastApproval: priorApproval ? JSON.parse(priorApproval.approval) : null,
        completion: closure ? JSON.parse(closure.completion) : null,
        resources: await resourceReport(db, project, plan?.snapshot, progress),
        forecast: { asOf: schedule?.asOf ?? null, projectedSeconds, criticalPathSeconds: schedule?.criticalPathSeconds ?? null,
            modeledCompletion: Number.isFinite(forecast) && Math.abs(forecast) < 8640000000000000 ? new Date(forecast).toISOString() : null,
            blockers: closed(project.status) ? [] : schedule?.blockers ?? [] } };
}
