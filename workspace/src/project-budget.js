import { decimal, formatDecimal } from "./industrial-math.js";
import { closed } from "./project-store.js";

export const approvalKey = project => project.approval ? `${project.plan_revision ?? "manual"}/${project.approval.at}` : null;
export const orderBudgetFence = `AND NOT EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN orders o
    ON o.corporation=corporate_projects.corporation AND o.id=j.value->>'id'
    WHERE o.revision IS NOT (j.value->>'revision'))`;
const amount = value => value == null ? null : decimal(value, "estimated expenditure");
const positive = value => value > 0n ? value : 0n;
const money = value => value === null ? null : formatDecimal(value);
const orderedEstimate = row => row.settings.estimate ?? row.facts.estimate ?? null;

export async function projectCommitments(db, corporation, projectIds) {
    const { results } = await db.prepare(`SELECT w.project_id,w.id,w.approval_key,w.source_key,w.task_id,w.order_id,w.status,
        json_object('estimate',w.facts->>'estimate') AS facts,json_object('estimate',w.settings->>'estimate') AS settings
        FROM json_each(?) projects CROSS JOIN work_proposals w
        ON w.corporation=? AND w.project_id=projects.value
        WHERE w.status IN ('approved','converted')`).bind(JSON.stringify(projectIds), corporation).all();
    const groups = new Map();
    for (const row of results) {
        if (!groups.has(row.project_id)) groups.set(row.project_id, []);
        groups.get(row.project_id).push({ ...row, facts: JSON.parse(row.facts), settings: JSON.parse(row.settings) });
    }
    return groups;
}

export function budgetProjection(project, tasks, rows, actual, orderCost, requested = [], pending = []) {
    const decisions = new Map(requested.map(row => [row.id, row]));
    const byTask = new Map(tasks.map(task => [task.id, task]));
    const work = new Map();
    const forecastCoverage = new Map();
    const coveredTasks = new Set();
    let approved = 0n;
    let converted = 0n;
    let additional = 0n;
    let unknownCommitments = 0;
    let uncommittedTasks = 0n;
    let missingActual = 0;
    const isClosed = closed(project.status);
    const cover = (key, value) => {
        if (value !== null && value > (forecastCoverage.get(key) ?? 0n)) forecastCoverage.set(key, value);
    };
    const committed = rows.filter(row => row.status === "converted" ||
        (row.approval_key === approvalKey(project) && (row.status === "approved" || decisions.has(row.id))));
    for (const row of committed) {
        const task = byTask.get(row.task_id);
        if (task) coveredTasks.add(task.id);
        const estimate = amount(orderedEstimate(row));
        // These are the estimates represented in the saved scope. A replacement for the same
        // task can add a new commitment, but it only covers the same forecast line once.
        cover(task?.id ?? row.source_key, amount(row.facts.estimate ?? task?.estimate));
        if (row.status === "converted") {
            if (task?.order?.id === row.order_id) work.set(task.id, estimate ?? orderCost(task.order.estimate ?? null));
            else unknownCommitments++;
        } else if (task?.order) {
            // An existing order manually linked to the same task represents the same obligation.
            if (!work.has(task.id)) work.set(task.id, estimate ?? orderCost(task.order.estimate ?? null));
        } else if (!isClosed) {
            if (estimate === null) unknownCommitments++;
            if (decisions.has(row.id) && row.status !== "approved") additional += estimate ?? 0n;
            else approved += estimate ?? 0n;
        }
    }
    for (const task of tasks) {
        const recorded = amount(task.actualCost) ?? 0n;
        const estimate = amount(task.estimate);
        if (task.order) {
            const closedOrder = task.order.status === "CANCELLED" || task.order.status === "COMPLETE";
            if (task.actualCost === null && (task.order.status === "COMPLETE" || task.order.status === "CANCELLED" &&
                (task.completedQuantity > 0 || task.order.statusAtCancellation &&
                    !["REQUESTED", "APPROVED"].includes(task.order.statusAtCancellation)))) missingActual++;
            const planned = work.get(task.id) ?? orderCost(task.order.estimate ?? null) ?? estimate;
            if (!coveredTasks.has(task.id)) cover(task.id, estimate ?? planned);
            if (!closedOrder || (task.order.status === "COMPLETE" && task.actualCost === null)) {
                if (planned === null) unknownCommitments++;
                else converted += positive(planned - recorded);
            }
        } else if (!coveredTasks.has(task.id)) {
            if (task.status === "completed" && task.actualCost === null) missingActual++;
            cover(task.id, estimate);
            if (!isClosed && !["cancelled", "completed"].includes(task.status)) {
                if (estimate === null) unknownCommitments++;
                else uncommittedTasks += positive(estimate - recorded);
            }
        }
    }
    const forecast = amount(project.current_estimate);
    const represented = [...forecastCoverage.values()].reduce((sum, value) => sum + value, 0n);
    const uncommitted = isClosed ? 0n : uncommittedTasks + (forecast === null ? 0n : positive(forecast - represented));
    const outstanding = approved + additional + converted + uncommitted;
    const exposure = actual + outstanding;
    const budget = amount(project.approval?.budget);
    const unknown = unknownCommitments > 0 || missingActual > 0 || (forecast === null && !isClosed);
    return { budget: money(budget), actual: money(actual), approvedUnconverted: money(approved + additional),
        openConverted: money(converted), uncommittedForecast: money(uncommitted),
        proposed: money(pending.reduce((sum, row) => sum + (amount(orderedEstimate(row)) ?? 0n), 0n)),
        pendingUnknown: pending.filter(row => orderedEstimate(row) === null).length,
        additional: money(additional), knownExposure: money(exposure), projected: unknown ? null : money(exposure),
        outstanding: money(outstanding), remaining: budget === null ? null : money(budget - actual - approved - additional - converted),
        variance: unknown || budget === null ? null : money(exposure - budget),
        unknown, unknownCommitments, missingActual, over: budget !== null && exposure > budget };
}
