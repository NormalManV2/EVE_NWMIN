import { Problem } from "./http.js";
import { decimal, formatDecimal } from "./industrial-math.js";
import { departments, routeDepartment } from "./coordination-departments.js";
import { coordinationAllocations } from "./project-allocations.js";
import { projectDetails } from "./project-report.js";
import { actualStatus } from "./project-store.js";
import { blockedBy, matchesImportedJob } from "./project-tasks.js";
import { facilities } from "./production-facilities.js";
import { producerCapacity } from "./production-schedule.js";
import { eligibility, eligibilityReason, poolCoversJob } from "./industrial-eligibility.js";
import { transferSelection } from "./material-transfers.js";
import { jobTypes, orderKinds } from "../public/job-types.js";
export { approvalKey } from "./project-budget.js";

export const terminal = new Set(["rejected", "converted", "cancelled", "superseded"]);
export const canCoordinate = project => ["approved", "active"].includes(project.status) && project.approval?.planRevision === project.plan_revision;
const manufacturing = new Set(["manufacturing", "reaction"]);

export function assertApproved(project) {
    if (!canCoordinate(project)) throw new Problem(409, "Use an approved or active project with its approved plan revision.");
}

export async function loadCoordination(db, project, member, explicitTransfers) {
    const [detail, resources, config, facilitiesNow, producers, poolRows, rows] = await Promise.all([
        projectDetails(db, project, member), coordinationAllocations(db, project, explicitTransfers), departments(db, project.corporation), facilities(db, project.corporation),
        producerCapacity(db, project.corporation, {}, Date.now()),
        db.prepare("SELECT name,requirements FROM production_pools WHERE corporation=? ORDER BY name").bind(project.corporation).all(),
        db.prepare(`SELECT w.*,o.status AS order_status,o.assignee AS order_assignee,o.assignedTo AS order_assigned_to,o.actual AS order_actual
            FROM work_proposals w LEFT JOIN orders o ON o.corporation=w.corporation AND o.id=w.order_id
            WHERE w.corporation=? AND w.project_id=? ORDER BY w.updated_at DESC,w.id LIMIT 1501`).bind(project.corporation, project.id).all()
    ]);
    if (rows.results.length > 1500) throw new Problem(422, "This project exceeds the 1,500-proposal coordination limit.");
    return { detail, resources, config, facilities: facilitiesNow, producers: producers.producers,
        pools: new Map(poolRows.results.map(row => [row.name.toLowerCase(), { name: row.name, requirements: JSON.parse(row.requirements) }])),
        rows: rows.results.map(row => ({ ...row, facts: JSON.parse(row.facts), settings: JSON.parse(row.settings) })),
        tasks: new Map(detail.tasks.map(task => [task.id, task])), jobs: new Map((detail.plan?.snapshot.jobs ?? []).map(job => [job.id, job])) };
}

function taskFact(state, task) {
    const job = task.planRevision === state.detail.planRevision ? state.jobs.get(task.sourceJob) : null;
    const consistent = !task.sourceJob || matchesImportedJob(state.detail.plan?.snapshot, job, task, state.tasks, state.detail.planRevision);
    const remaining = Math.max(0, task.quantity - (task.fulfillmentQuantity ?? task.completedQuantity));
    const previouslyWorked = [...state.tasks.values()].some(other => other.id !== task.id && other.planRevision !== null &&
        other.planRevision !== task.planRevision && other.typeId === task.typeId &&
        (other.completedQuantity > 0 || other.order && !["CANCELLED", "COMPLETE"].includes(other.order.status)));
    const reason = !consistent ? "Recalculate and import the approved job. Its recorded task scope does not match the current plan." :
        task.order?.status === "CANCELLED" ? "Review the cancelled order and any receipts before arranging replacement work." :
        previouslyWorked && job ? "Reconcile prior-revision production for this item before committing additional work." :
        job && task.completedQuantity ? "Replan the partial output to establish the remaining runs and materials." :
        task.completedQuantity ? "Create a follow-up task for the unfulfilled quantity to preserve recorded progress." :
        manufacturing.has(task.category) && !job ? "Supply an approved advanced recipe and job before creating a production order." :
        !orderKinds[task.category] || !task.item ? "Manual planning is required for this activity or unnamed item." : null;
    const department = routeDepartment(state.config, task, task.category);
    return { taskId: task.id, typeId: task.typeId, item: task.item ?? task.title, quantity: remaining, manual: reason,
        jobId: job?.id ?? null, dependencies: task.dependencies,
        priority: job && task.priority === "normal" ? department.priority : task.priority, due: task.due,
        estimate: job?.installationCost ?? task.estimate, durationSeconds: job?.durationSeconds ?? task.durationSeconds,
        skills: job?.requiredSkills ?? [], facilityIds: job?.eligibleFacilityIds ?? [], facilityId: job?.facilityId ?? null,
        pool: job?.producers?.pool ?? "",
        rationale: job ? "Outstanding output from a job in the approved plan." : "Outstanding fulfillment from an existing project task." };
}

export function plannedProposals(state) {
    const generated = [];
    for (const task of state.tasks.values()) {
        if (task.order && task.order.status !== "CANCELLED" || actualStatus(task) === "completed" || task.status === "cancelled" && !task.order ||
            task.planRevision !== null && (task.reviewedPlanRevision ?? task.planRevision) !== state.detail.planRevision) continue;
        const facts = taskFact(state, task);
        if (facts.quantity) generated.push({ source: `task/${task.id}${task.order ? "/cancelled" : ""}`, kind: task.category, facts,
            department: routeDepartment(state.config, task, task.category).id });
    }
    const planRequirements = new Map((state.detail.plan?.snapshot.requirements ?? []).map(row => [row.typeId, row]));
    const materialTasks = [...state.tasks.values()].filter(task => task.creditsResource &&
        (task.planRevision === null || (task.reviewedPlanRevision ?? task.planRevision) === state.detail.planRevision) &&
        ["mining", "planetary", "procurement"].includes(task.category));
    for (const row of state.resources.stock) {
        const planned = planRequirements.get(row.typeId);
        const linked = state.detail.resources.items.find(resource => resource.typeId === row.typeId);
        // Completed acquisitions can already be present in available stock. Only count the larger observation.
        const available = Math.max(row.available, Math.max(0, (linked?.acquired ?? 0) - row.consumed));
        const remainder = Math.max(0, row.unfulfilled - available - (linked?.expectedIncoming ?? 0));
        const outstanding = materialTasks.filter(task => task.typeId === row.typeId && (!task.order || task.order.status === "REQUESTED") &&
            !["completed", "cancelled"].includes(actualStatus(task))).reduce((remaining, task) =>
                Math.max(0, remaining - (task.quantity - task.completedQuantity)), remainder);
        if (!outstanding || (planned?.proposedProduction ?? 0) > 0 && !planned.proposedProcurement) continue;
        const mayBuy = row.matches === 1 && planned?.proposedProcurement > 0 && planned.strategy !== "inventory";
        const price = state.detail.plan?.snapshot.costs?.items?.find(price => price.typeId === row.typeId)?.quotedUnitPrice;
        const kind = mayBuy ? "procurement" : "administrative";
        const route = routeDepartment(state.config, null, kind);
        generated.push({ source: `resource/${row.typeId}`, kind, department: route.id, facts: { taskId: null, typeId: row.typeId,
                item: row.name ?? `Type ${row.typeId}`, quantity: outstanding, due: state.detail.due, priority: route.priority, dependencies: [], skills: [],
            facilityIds: [], estimate: price == null ? null : formatDecimal(decimal(price, "snapshot price") * BigInt(outstanding)), durationSeconds: null,
            manual: mayBuy ? null : "Confirm a sourcing method; stock and planned receipts do not cover this requirement.", rationale: "Residual after project and order commitments, available inventory, and expected incoming quantities." } });
    }
    for (const blueprint of state.resources.blueprints) {
        if (!blueprint.unfulfilled || blueprint.availableOriginals > 0) continue;
        const missing = Math.max(0, blueprint.unfulfilled - blueprint.availableRuns);
        if (!missing) continue;
        const route = routeDepartment(state.config, null, "blueprint_acquisition");
        generated.push({ source: `blueprint/${blueprint.typeId}`, kind: "blueprint_acquisition", department: route.id,
            facts: { typeId: blueprint.typeId, item: blueprint.name ?? `Type ${blueprint.typeId}`, quantity: missing,
                unit: "uncovered production runs", due: state.detail.due, priority: route.priority, dependencies: [], skills: [], facilityIds: [],
                estimate: null, durationSeconds: null, manual: "Confirm the required original or copy licenses and register the acquired blueprint.",
                rationale: "Recorded blueprint capacity falls short of the uncovered production runs." } });
    }
    const snapshot = state.detail.plan?.snapshot;
    if (snapshot && !snapshot.jobs?.length) for (const recipe of snapshot.production ?? []) {
        const route = routeDepartment(state.config, null, recipe.activity);
        const output = recipe.products[0];
        generated.push({ source: `recipe/${recipe.id}`, kind: recipe.activity, department: route.id, facts: {
            typeId: output.typeId, item: output.name ?? `Type ${output.typeId}`, quantity: recipe.runs, unit: "runs",
            due: state.detail.due, priority: route.priority, dependencies: [], skills: recipe.skills ?? [], facilityIds: [], estimate: null,
            durationSeconds: null, manual: "Save and approve an advanced plan with job sizes and modifiers before converting these runs.",
            rationale: "The approved dependency plan contains recipes without configured jobs." } });
    }
    return generated.sort((a, b) => a.source.localeCompare(b.source));
}

export function evaluateProposal(state, proposal, member, explicitTransfers) {
    const { facts, settings } = proposal;
    const job = state.jobs.get(facts.jobId);
    const task = state.tasks.get(facts.taskId);
    const reasons = [];
    if (facts.manual) reasons.push({ code: "manual_planning", message: facts.manual });
    if ((job || task?.sourceJob || facts.jobId) &&
        (!matchesImportedJob(state.detail.plan?.snapshot, job, task, state.tasks, state.detail.planRevision) ||
            facts.typeId !== task.typeId || facts.item !== task.item || facts.quantity !== task.quantity || proposal.kind !== task.category)) {
        reasons.push({ code: "imported_scope", message: "Resolve the imported task against the approved job before conversion." });
    }
    const dependencies = (task?.dependencies ?? facts.dependencies ?? []).map(id => ({ id, status: state.tasks.get(id)?.status ?? "missing",
        title: state.tasks.get(id)?.title ?? id }));
    if (blockedBy({ dependencies: dependencies.map(row => row.id) }, state.tasks).length) reasons.push({ code: "prerequisites", message: "Complete prerequisite tasks before this work." });
    if (task?.order && proposal.order_id !== task.order.id) reasons.push({ code: "linked_order", message: "The task already has a work order." });
    if (task?.actualCost != null && !task.order) {
        reasons.push({ code: "recorded_cost", message: "Use a follow-up task to preserve separately recorded actual costs." });
    }
    if (task && (task.completedQuantity >= task.quantity || ["completed", "cancelled"].includes(actualStatus(task))) && !proposal.order_id) {
        reasons.push({ code: "task_closed", message: "The associated task is no longer open." });
    }
    const orderKind = orderKinds[proposal.kind];
    const pools = state.pools.get((settings.pool ?? facts.pool ?? "").toLowerCase());
    const poolName = settings.pool ?? facts.pool ?? "";
    const location = state.facilities.find(f => f.id === (settings.facilityId ?? facts.facilityId));
    const pickup = settings.pickup ?? (job ? location?.name : null) ?? "";
    const destination = settings.destination ?? (job ? location?.name : null) ?? "";
    const due = settings.due ?? facts.due;
    if (orderKind && (!pickup || !destination || !due || (settings.intervalDays ?? 0) !== 0)) {
        reasons.push({ code: "routing", message: "Enter pickup, destination and deadline. Project orders use a single delivery." });
    }
    if (orderKind && jobTypes[orderKind].fields.some(field => !settings.fields?.[field])) {
        reasons.push({ code: "routing", message: "Enter the required details for this work type." });
    }
    if (orderKind && (!facts.typeId || !Number.isInteger(facts.quantity) || facts.quantity > 999999999 || facts.item.length > 100)) {
        reasons.push({ code: "order_scope", message: "Review the catalog item and split quantities outside the work order limits." });
    }
    let recommendation = null;
    let blueprintHold = null;
    const materials = transferSelection(job?.materials ?? [], job ? state.resources.allocations : [], facts.taskId, explicitTransfers,
        state.detail.planRevision, state.resources.candidatesTruncated);
    reasons.push(...materials.issues);
    if (job) {
        const readiness = state.resources.jobs.find(row => row.id === job.id);
        if (!readiness?.facilityIds.includes(location?.id)) reasons.push(eligibilityReason("facility"));
        const hold = readiness?.compatibleHolds.find(row => row.taskId === facts.taskId && row.orderId === (proposal.order_id ?? null));
        blueprintHold = hold ? { id: hold.allocationId } : null;
        if (!blueprintHold) reasons.push(eligibilityReason("blueprint"));
        const poolApproved = poolCoversJob(job, pools?.requirements);
        if (!poolApproved) reasons.push(eligibilityReason("producer_pool"));
        const eligible = eligibility(job, state.producers, pools?.requirements);
        recommendation = { ...eligible.counts, blockers: eligible.blockers, pool: pools?.name ?? null, candidates: member.manager && poolApproved ? eligible.candidates.map(({ pilot, name, jobs, free, untilUtc, base }) =>
            ({ pilot, name, jobs, free, untilUtc, base })).sort((a, b) => b.free - a.free || a.pilot - b.pilot) : [] };
        if (!eligible.candidates.length) reasons.push({ code: "producer_capacity", message: "No producer has confirmed skills and available capacity." });
    } else if (poolName && !pools) reasons.push({ code: "producer_pool", message: "The selected producer pool is unavailable." });
    return { ...proposal, orderKind, dependencies, pickup, destination, due, blockers: reasons, materials, blueprintHold, recommendation,
        estimate: settings.estimate ?? facts.estimate ?? null,
        readiness: terminal.has(proposal.status) ? proposal.status : reasons.some(reason => reason.code !== "routing") ? "blocked" :
            reasons.length ? "draft" : proposal.status === "approved" ? "approved" : "ready_for_review" };
}
