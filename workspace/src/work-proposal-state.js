import { Problem } from "./http.js";
import { decimal, formatDecimal } from "./industrial-math.js";
import { departments, routeDepartment } from "./coordination-departments.js";
import { previewAllocations } from "./project-allocations.js";
import { projectDetails } from "./project-report.js";
import { actualStatus } from "./project-store.js";
import { blockedBy, orderKinds } from "./project-tasks.js";
import { facilities } from "./production-facilities.js";
import { eligibility, producerCapacity } from "./production-schedule.js";
import { jobTypes } from "../public/job-types.js";

export const terminal = new Set(["rejected", "converted", "cancelled", "superseded"]);
export const canCoordinate = project => ["approved", "active"].includes(project.status) && project.approval?.planRevision === project.plan_revision;
export const approvalKey = project => project.approval ? `${project.plan_revision ?? "manual"}/${project.approval.at}` : null;
const manufacturing = new Set(["manufacturing", "reaction"]);

export function assertApproved(project) {
    if (!canCoordinate(project)) throw new Problem(409, "Use an approved or active project with its approved plan revision.");
}

export async function loadCoordination(db, project, member) {
    const [detail, resources, config, facilitiesNow, producers, poolRows, rows] = await Promise.all([
        projectDetails(db, project, member), previewAllocations(db, project), departments(db, project.corporation), facilities(db, project.corporation),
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
    const remaining = Math.max(0, task.quantity - task.completedQuantity);
    const previouslyWorked = [...state.tasks.values()].some(other => other.id !== task.id && other.planRevision !== null &&
        other.planRevision !== task.planRevision && other.typeId === task.typeId &&
        (other.completedQuantity > 0 || other.order && !["CANCELLED", "COMPLETE"].includes(other.order.status)));
    const reason = task.order?.status === "CANCELLED" ? "Review the cancelled order and any receipts before arranging replacement work." :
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
        ["mining", "refining", "planetary", "procurement", "hauling"].includes(task.category));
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
        if (!blueprint.unfulfilled || blueprint.entries.some(entry => entry.kind === "original" && entry.availableCapacity > 0)) continue;
        const missing = blueprint.entries.filter(entry => entry.kind === "copy").reduce((remaining, entry) =>
            Math.max(0, remaining - entry.availableCapacity), blueprint.unfulfilled);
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

function factoryMatches(facility, job) {
    const activity = facility?.activities[job.activity];
    if (!facility?.operational || !activity || !job.eligibleFacilityIds.includes(facility.id) ||
        job.capital && !facility.capital || job.supercapital && !facility.supercapital ||
        (activity.blueprintTypeIds && !activity.blueprintTypeIds.includes(job.blueprintTypeId))) return false;
    for (const key of ["materialReduction", "timeReduction", "indexReduction", "tax"]) {
        if (decimal(activity[key] ?? "0", key) !== decimal(job.modifiers.facility?.[key] ?? "0", key)) return false;
    }
    const rig = facility.rigs.find(row => row.activity === job.activity && row.blueprintTypeIds.includes(job.blueprintTypeId));
    return ["materialReduction", "timeReduction", "securityMultiplier"].every(key =>
        decimal(rig?.[key] ?? "0", key) === decimal(job.modifiers.rig?.[key] ?? "0", key));
}

export function transferSelection(state, facts, explicit) {
    const job = state.jobs.get(facts.jobId);
    const requested = (job?.materials ?? []).map(material => ({ typeId: material.typeId, quantity: material.quantity }));
    const candidates = state.resources.allocations.filter(row => row.kind === "stock" && row.status === "reserved" &&
        row.orderId === null && (row.taskId === null || row.taskId === facts.taskId));
    const picked = [];
    const shortages = [];
    for (const material of requested) {
        let needed = material.quantity;
        for (const row of candidates.filter(row => row.typeId === material.typeId && (explicit === undefined || explicit.includes(row.id)))
            .sort((a, b) => Number(b.taskId !== null) - Number(a.taskId !== null) || a.id.localeCompare(b.id))) {
            if (row.quantity > needed) continue;
            picked.push(row.id);
            needed -= row.quantity;
        }
        if (needed) shortages.push({ typeId: material.typeId, quantity: needed });
    }
    if (explicit && (new Set(explicit).size !== explicit.length || explicit.some(id => !picked.includes(id)))) {
        throw new Problem(409, "Choose whole, available reservations that fit this order's material quantities.");
    }
    return { picked, shortages };
}

export function evaluateProposal(state, proposal, member, explicitTransfers) {
    const { facts, settings } = proposal;
    const job = state.jobs.get(facts.jobId);
    const task = state.tasks.get(facts.taskId);
    const reasons = [];
    if (facts.manual) reasons.push({ code: "manual_planning", message: facts.manual });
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
    let materials = { picked: [], shortages: [] };
    if (job) {
        if (!factoryMatches(location, job)) reasons.push({ code: "facility", message: "Select an operational facility with the job's approved activity and modifiers." });
        const compatibleBlueprints = state.resources.blueprints.find(row => row.typeId === job.blueprintTypeId)?.entries ?? [];
        blueprintHold = state.resources.allocations.find(row => row.status === "reserved" && row.typeId === job.blueprintTypeId &&
            row.planRevision === state.detail.planRevision && !state.rows.some(existing => existing.blueprint_allocation_id === row.id) &&
            (row.kind === "original" && row.quantity === 1 || job.activity === "manufacturing" && row.kind === "copy" && row.quantity === job.runs) &&
            (row.taskId === facts.taskId || row.taskId === null && row.jobId === job.id) && compatibleBlueprints.some(record => record.id === row.blueprintId &&
                (job.activity === "reaction" || record.me === job.blueprint.me && record.te === job.blueprint.te)));
        if (!blueprintHold) reasons.push({ code: "blueprint", message: "Reserve one compatible original or exactly the required copy runs for this task or job." });
        materials = transferSelection(state, facts, explicitTransfers);
        if (materials.shortages.length) reasons.push({ code: "materials", message: "Commit all job inputs in whole allocation lines before conversion." });
        const requirements = Object.fromEntries(Object.entries(pools?.requirements ?? {}).map(([name, level]) => [name.toLowerCase(), level]));
        const requiredSkills = [...job.requiredSkills.map(skill => [skill.name, skill.level]), ...Object.entries(job.modifiers.skills)];
        if (!pools || requiredSkills.some(([name, level]) => level > 0 && (!name || (requirements[name.toLowerCase()] ?? 0) < level))) {
            reasons.push({ code: "producer_pool", message: "Choose an existing producer pool that covers the job skills." });
        }
        const eligible = eligibility(job, state.producers, pools?.requirements);
        recommendation = { ...eligible.counts, pool: pools?.name ?? null, candidates: member.manager ? eligible.candidates.map(({ pilot, name, jobs, free, untilUtc, base }) =>
            ({ pilot, name, jobs, free, untilUtc, base })).sort((a, b) => b.free - a.free || a.pilot - b.pilot) : [] };
        if (!eligible.candidates.length) reasons.push({ code: "producer_capacity", message: "No producer has confirmed skills and available capacity." });
    } else if (poolName && !pools) reasons.push({ code: "producer_pool", message: "The selected producer pool is unavailable." });
    return { ...proposal, orderKind, dependencies, pickup, destination, due, blockers: reasons, materials, blueprintHold, recommendation,
        estimate: settings.estimate ?? facts.estimate ?? null,
        readiness: terminal.has(proposal.status) ? proposal.status : reasons.some(reason => reason.code !== "routing") ? "blocked" :
            reasons.length ? "draft" : proposal.status === "approved" ? "approved" : "ready_for_review" };
}
