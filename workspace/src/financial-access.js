export const canViewProjectFinances = (member, manager) => member.manager || member.pilot === manager;

export const canViewOrderFinances = (member, order, projectManager) => Boolean(member.manager ||
    member.pilot === projectManager || member.pilot === order.requester || member.pilot === order.assignee ||
    order.batches?.some(batch => batch.pilot === member.pilot));

export const orderProjectManager = (db, corporation, orderId) => db.prepare(`SELECT p.manager FROM project_tasks t
    JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id WHERE t.corporation=? AND t.order_id=?`)
    .bind(corporation, orderId).first();

function publicApproval(approval) {
    if (!approval) return approval;
    const { approvedBy, name, at, planRevision } = approval;
    return { approvedBy, name, at, planRevision };
}

export const privateActivity = new Set(["expense_recorded", "expense_voided", "task_cost_recorded"]);
const operationalFields = new Set(["id", "taskId", "orderId", "parentId", "from", "to", "status", "planRevision", "version",
    "basedOn", "quantity", "typeId", "title", "category", "priority", "due", "dependencies", "department", "assignee", "note",
    "count", "proposalIds", "generated", "updated", "superseded", "draftedTasks", "previous", "linkedExisting",
    "transferred", "blueprintAllocation", "completion", "requestId", "name"]);

export function viewFinancialActivity(row, allowed) {
    if (allowed) return row;
    if (privateActivity.has(row.kind)) return null;
    const { data, ...event } = row;
    const operational = Object.fromEntries(Object.entries(data).filter(([field]) => operationalFields.has(field)));
    if (data.approval && typeof data.approval === "object") operational.approval = publicApproval(data.approval);
    return { ...event, data: operational };
}

export function viewFinancialPlan(plan, allowed) {
    if (!plan || allowed) return plan;
    const { parameters, estimate, snapshot, ...record } = plan;
    const { costs, jobs, assumptions, ...operational } = snapshot;
    const { valuation, ...productionAssumptions } = assumptions ?? {};
    return { ...record, estimate: null, snapshot: { ...operational, assumptions: productionAssumptions, jobs: jobs.map(job => {
        const { installationCost, modifiers, ...operations } = job;
        return { ...operations, modifiers: { ...modifiers,
            facility: modifiers.facility ? { materialReduction: modifiers.facility.materialReduction,
                timeReduction: modifiers.facility.timeReduction } : null } };
    }) } };
}

function comparisonOperations(entry) {
    if (!entry) return null;
    const { installationCost, cost, ...operations } = entry;
    return operations;
}

export function viewProjectFinances(detail, member) {
    const allowed = canViewProjectFinances(member, detail.manager.id);
    if (allowed) return { ...detail, canViewFinances: true };
    const result = { ...detail, canViewFinances: false, approval: publicApproval(detail.approval), financial: null };
    if (!detail.tasks) return result;
    return { ...result, expenses: [], plan: viewFinancialPlan(detail.plan, false), lastApproval: publicApproval(detail.lastApproval),
        versions: detail.versions.map(row => ({ ...row, estimate: null })),
        candidate: detail.candidate ? { ...detail.candidate, estimate: null,
            comparison: { resources: detail.candidate.comparison.resources,
                before: comparisonOperations(detail.candidate.comparison.before),
                after: comparisonOperations(detail.candidate.comparison.after),
                jobs: detail.candidate.comparison.jobs.map(({ before, after, ...change }) =>
                    ({ ...change, before: comparisonOperations(before), after: comparisonOperations(after) })) } } : null,
        activity: { ...detail.activity, items: detail.activity.items.map(row => viewFinancialActivity(row, false)).filter(Boolean) },
        tasks: detail.tasks.map(task => task.order && canViewOrderFinances(member, task.order) ? task :
            { ...task, estimate: null, actualCost: null, costSource: null,
                order: task.order ? { ...task.order, actual: null, estimate: null } : null }) };
}

export function viewProposalFinances(row, allowed, ownOrder) {
    if (allowed) return row;
    const { budget, order_actual, facts, settings, ...operations } = row;
    const { estimate: factEstimate, ...publicFacts } = facts;
    const { estimate: settingEstimate, ...publicSettings } = settings;
    return { ...operations, facts: publicFacts, settings: publicSettings, estimate: ownOrder ? row.estimate : null,
        order_actual: ownOrder ? order_actual : null, budget: null };
}
