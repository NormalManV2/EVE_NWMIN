import { Problem } from "./http.js";
import { budgetProjection, orderBudgetFence as orderFence } from "./project-budget.js";
import { orderCost, recordedISK } from "./project-report.js";
import { insertOrder, prepareOrder } from "./orders.js";
import { checkRevision, commit, date, guard, key, managerOnly, money, priorities, select, text, uuid, whole } from "./project-store.js";
import { insertPlannedTasks, plannedTaskDrafts } from "./project-tasks.js";
import { approvalKey, assertApproved, canCoordinate, evaluateProposal, loadCoordination, plannedProposals, terminal } from "./work-proposal-state.js";
import { jobTypes } from "../public/job-types.js";
import { canViewOrderFinances, canViewProjectFinances, viewProposalFinances } from "./financial-access.js";

const open = "('draft','blocked','ready_for_review','approved')";
const liveOrders = state => state.detail.tasks.flatMap(task => task.order ? [{ id: task.order.id, revision: task.order.revision }] : []);

function budget(project, state, pending, decisions = []) {
    return budgetProjection(project, state.detail.tasks, state.rows, recordedISK(state.detail.financial.actualRecorded),
        orderCost, decisions, pending.filter(row => row.status !== "approved"));
}

function decisionBudget(project, state, rows, input) {
    const report = budget(project, state, [], rows);
    const reason = text(input.budgetReason ?? "", "a budget review note", 1000);
    if ((report.over || report.unknown) && !reason) throw new Problem(409, "Record a budget review reason for an over-budget or incomplete estimate.");
    return { report, reason };
}

function proposalFor(state, id) {
    const row = state.rows.find(item => item.id === id);
    if (!row) throw new Problem(404, "Work proposal not found.");
    return row;
}

function checkProposal(project, row, revision) {
    if (terminal.has(row.status) || row.approval_key !== approvalKey(project) ||
        row.revision !== whole(revision, "proposal revision")) throw new Problem(409, "Review the latest proposal in the approved revision.");
}

function reflectsDemand(row, current) {
    const candidate = current.get(row.source_key);
    return candidate && candidate.facts.quantity === row.facts.quantity && candidate.kind === row.kind;
}

function view(project, state, row, member, current) {
    const result = evaluateProposal(state, row, member);
    const order = state.tasks.get(row.task_id)?.order;
    const custody = order?.id === row.order_id ? order.custody : null;
    if (canCoordinate(project) && !terminal.has(row.status) && row.approval_key === approvalKey(project) && !reflectsDemand(row, current)) {
        result.blockers.push({ code: "demand_changed", message: "Outstanding demand changed. Regenerate and review this proposal." });
        result.readiness = "blocked";
    }
    return { ...result, custody, stale: row.approval_key !== approvalKey(project) };
}

export async function readProposals(db, project, member, id) {
    const state = await loadCoordination(db, project, member);
    const demand = new Map(plannedProposals(state).map(candidate => [candidate.source, candidate]));
    const allowed = canViewProjectFinances(member, project.manager);
    const visible = (row, totals) => {
        const order = state.tasks.get(row.task_id)?.order;
        return viewProposalFinances({ ...row, budget: totals }, allowed, order?.id === row.order_id && Boolean(order) && canViewOrderFinances(member, order));
    };
    if (id) {
        const row = view(project, state, proposalFor(state, id), member, demand);
        return visible(row, allowed ? budget(project, state, row.order_id || row.stale ? [] : [row]) : null);
    }
    const items = state.rows.map(row => view(project, state, row, member, demand));
    const current = items.filter(row => !terminal.has(row.status) && !row.stale);
    const operational = { readyForReview: 0, approved: 0, blocked: 0, converted: 0, assigned: 0, inProgress: 0,
        awaitingReceipt: 0, completed: 0, cancelled: 0 };
    for (const row of current) {
        if (row.readiness === "ready_for_review") operational.readyForReview++;
        if (row.readiness === "approved") operational.approved++;
        if (row.readiness === "blocked") operational.blocked++;
    }
    for (const row of items.filter(row => row.order_id)) {
        operational.converted++;
        if (row.order_status === "COMPLETE") {
            if (row.custody?.complete) operational.completed++;
            else operational.awaitingReceipt++;
        }
        else if (row.order_status === "CANCELLED") operational.cancelled++;
        else {
            if (row.order_assignee) operational.assigned++;
            if (!["REQUESTED", "APPROVED"].includes(row.order_status)) operational.inProgress++;
        }
    }
    const totals = allowed ? budget(project, state, current) : null;
    return { items: items.map(row => visible(row, totals)), departments: state.config, pools: [...state.pools.values()].map(pool => pool.name),
        facilities: state.facilities.map(({ id, name }) => ({ id, name })), revision: project.revision, planRevision: project.plan_revision,
        eligible: canCoordinate(project), canManage: member.manager, budget: totals, operational,
        resources: { stock: state.resources.stock.filter(row => row.unfulfilled).map(({ typeId, name, available, unfulfilled }) =>
            ({ typeId, name, available, unfulfilled })), blueprints: state.resources.blueprints.filter(row => row.unfulfilled) } };
}

export async function proposalHistory(db, project, id) {
    const { results } = await db.prepare(`SELECT revision,actor,actor_name AS actorName,occurred_at AS at,kind,data FROM project_activity
        WHERE corporation=? AND project_id=? AND kind GLOB 'proposal_*' AND (? IS NULL OR EXISTS
            (SELECT 1 FROM json_each(data,'$.proposalIds') WHERE value=?))
        ORDER BY revision DESC LIMIT 50`).bind(...key(project), id ?? null, id ?? null).all();
    return results.map(row => ({ ...row, data: JSON.parse(row.data) }));
}

export async function generateProposals(db, project, member, input) {
    managerOnly(member);
    assertApproved(project);
    if (input.planRevision !== project.plan_revision) throw new Problem(409, "Select the current approved plan revision.");
    const state = await loadCoordination(db, project, member);
    const snapshot = state.detail.plan?.snapshot;
    const drafts = snapshot?.jobs?.length ? plannedTaskDrafts(project, snapshot, [...state.tasks.values()]) : [];
    for (const row of drafts) state.tasks.set(row.id, { id: row.id, ...row.details, completedQuantity: 0, status: "draft",
        planRevision: project.plan_revision, reviewedPlanRevision: null, sourceJob: row.job, order: null });
    const approval = approvalKey(project);
    const old = new Map(state.rows.filter(row => row.approval_key === approval).map(row => [row.source_key, row]));
    const candidates = plannedProposals(state);
    const sources = new Set(candidates.map(row => row.source));
    const superseded = state.rows.filter(row => !terminal.has(row.status) &&
        (row.approval_key !== approval || !sources.has(row.source_key))).map(row => row.id);
    const updates = candidates.flatMap(({ source, kind, department, facts }) => {
        const previous = old.get(source);
        if (previous && terminal.has(previous.status) && previous.status !== "superseded") return [];
        const id = previous?.id ?? crypto.randomUUID();
        const changed = !previous || previous.status === "superseded" || previous.kind !== kind ||
            JSON.stringify(previous.facts) !== JSON.stringify(facts);
        const settings = { ...previous?.settings };
        if (previous && previous.facts.quantity !== facts.quantity) delete settings.estimate;
        const draft = { id, kind, facts, settings, status: changed ? "draft" : previous.status };
        const status = !changed && previous.status === "approved" ? "approved" : evaluateProposal(state, draft, member).readiness;
        if (!changed && previous.status === status && previous.department === (settings.department ?? department)) return [];
        return [{ id, source, kind, task: facts.taskId ?? null, department: settings.department ?? department, status,
            facts, settings, previous: previous?.revision ?? null }];
    });
    if (!updates.length && !superseded.length && !drafts.length) return { revision: project.revision, generated: 0, updated: 0, superseded: 0 };
    checkRevision(project, input.revision);
    const payload = JSON.stringify(updates);
    if (state.rows.length + updates.filter(row => row.previous === null).length > 1500 || new TextEncoder().encode(payload).length > 1500000) {
        throw new Problem(422, "The generated queue exceeds its size limit.");
    }
    const generated = updates.filter(row => row.previous === null).length;
    const event = { approval, baseRevision: project.revision, proposalIds: [...updates.map(row => row.id), ...superseded], generated, updated: updates.length - generated,
        superseded: superseded.length, draftedTasks: drafts.length };
    try {
        const result = await commit(db, project, member, "proposal_generation", event, {}, (scope, now) => [
            ...(drafts.length ? [insertPlannedTasks(db, project, drafts, scope, now)] : []),
            db.prepare(`UPDATE work_proposals SET status='superseded',revision=revision+1,updated_at=?
                WHERE corporation=? AND project_id=? AND id IN (SELECT value FROM json_each(?)) AND ${guard}`)
                .bind(now, ...key(project), JSON.stringify(superseded), ...scope),
            db.prepare(`INSERT INTO work_proposals (corporation,project_id,id,approval_key,plan_revision,source_key,task_id,kind,department,status,facts,settings,created_at,updated_at)
                SELECT ?,?,value->>'id',?,?,value->>'source',value->>'task',value->>'kind',value->>'department',value->>'status',
                    value->'facts',value->'settings',?,? FROM json_each(?) WHERE ${guard}
                ON CONFLICT (corporation,project_id,approval_key,source_key) DO UPDATE SET kind=excluded.kind,task_id=excluded.task_id,
                    department=excluded.department,status=excluded.status,facts=excluded.facts,settings=excluded.settings,
                    revision=work_proposals.revision+1,updated_at=excluded.updated_at`)
                .bind(...key(project), approval, project.plan_revision, now, now, payload, ...scope)
        ], orderFence, [JSON.stringify(liveOrders(state))]);
        return { ...event, revision: result.revision };
    } catch (error) {
        if (error.status !== 409) throw error;
        const prior = await db.prepare(`SELECT revision,data FROM project_activity WHERE corporation=? AND project_id=? AND revision=?
            AND kind='proposal_generation' AND data->>'approval'=?`).bind(...key(project), project.revision + 1, approval).first();
        if (prior) return { ...JSON.parse(prior.data), revision: prior.revision };
        throw error;
    }
}

function editSettings(state, row, input) {
    const result = { ...row.settings };
    for (const field of ["pickup", "destination", "pool"]) if (Object.hasOwn(input, field)) result[field] = text(input[field], field, 100);
    if (Object.hasOwn(input, "notes")) result.notes = text(input.notes, "work order notes", 500);
    if (Object.hasOwn(input, "due")) result.due = date(input.due, "deadline") ?? "";
    if (Object.hasOwn(input, "estimate")) {
        const estimate = money(input.estimate, "work estimate");
        if (estimate === null) delete result.estimate;
        else result.estimate = estimate;
    }
    if (Object.hasOwn(input, "priority")) result.priority = select(input.priority, priorities, "priority");
    if (Object.hasOwn(input, "department")) {
        if (!state.config.some(rowConfig => rowConfig.id === input.department && rowConfig.categories.includes(row.kind))) {
            throw new Problem(400, "Select a department that handles this work category.");
        }
        result.department = input.department;
    }
    if (Object.hasOwn(input, "facilityId")) {
        result.facilityId = input.facilityId ? uuid(input.facilityId, "facility ID") : null;
        if (result.facilityId && !state.facilities.some(row => row.id === result.facilityId)) throw new Problem(400, "Choose a corporate facility.");
    }
    if (Object.hasOwn(input, "fields")) {
        const { orderKind } = evaluateProposal(state, row, { manager: false });
        result.fields = Object.fromEntries((orderKind ? jobTypes[orderKind].fields : []).map(field =>
            [field, text(input.fields?.[field] ?? "", field, 100)]));
    }
    return result;
}

function readTransferIds(ids) {
    if (ids === undefined) return undefined;
    if (!Array.isArray(ids) || ids.length > 2000) throw new Problem(400, "Choose up to 2,000 whole stock reservations.");
    return ids.map(id => uuid(id, "allocation ID"));
}

function allocationProblem(issue) {
    return Object.assign(new Problem(409, issue.message), { allocation: issue });
}

export async function reviewProposals(db, project, member, input, id) {
    managerOnly(member);
    checkRevision(project, input.revision);
    assertApproved(project);
    const operation = select(input.operation, ["edit", "approve", "reject", "cancel"], "proposal action");
    const references = id ? [{ id, revision: input.proposalRevision }] : input.proposals;
    if (!Array.isArray(references) || !references.length || references.length > 30 || !id && operation !== "approve" ||
        new Set(references.map(row => row?.id)).size !== references.length) throw new Problem(400, "Choose up to 30 distinct proposals to approve.");
    const transferIds = id && operation === "approve" ? readTransferIds(input.transferIds) : undefined;
    const state = await loadCoordination(db, project, member, transferIds);
    const rows = references.map(reference => {
        const row = proposalFor(state, uuid(reference?.id, "proposal ID"));
        checkProposal(project, row, reference.revision);
        return row;
    });
    const settings = operation === "edit" ? editSettings(state, rows[0], input) : null;
    const evaluated = rows.map(row => evaluateProposal(state, row, member, transferIds));
    if (operation === "approve") {
        if (transferIds && evaluated[0].materials.issues.length) throw allocationProblem(evaluated[0].materials.issues[0]);
        const demand = new Map(plannedProposals(state).map(candidate => [candidate.source, candidate]));
        if (evaluated.some(row => !row.orderKind || row.blockers.length || !reflectsDemand(row, demand))) {
            throw new Problem(409, "Reconcile outstanding demand and resolve blockers before approval.");
        }
    }
    const review = operation === "approve" ? decisionBudget(project, state, evaluated, input) : null;
    const reason = text(input.reason ?? "", "a review reason", 2000, ["reject", "cancel"].includes(operation));
    const status = operation === "edit" ? "draft" : { approve: "approved", reject: "rejected", cancel: "cancelled" }[operation];
    const event = { proposalIds: rows.map(row => row.id), previous: rows.map(row => row.status), status, reason, budget: review,
        ...(settings ? { estimateChange: { before: evaluated[0].estimate, after: settings.estimate ?? rows[0].facts.estimate } } : {}) };
    return commit(db, project, member, `proposal_${operation}`, event, {}, (scope, now) => [db.prepare(`UPDATE work_proposals
        SET status=?,settings=coalesce(?,settings),department=coalesce(?,department),revision=revision+1,updated_at=?
        WHERE corporation=? AND project_id=? AND id IN (SELECT value FROM json_each(?)) AND ${guard}`)
        .bind(status, settings === null ? null : JSON.stringify(settings), settings?.department ?? null, now, ...key(project),
            JSON.stringify(event.proposalIds), ...scope)], orderFence, [JSON.stringify(liveOrders(state))]);
}

const mapMatches = (left, right) => Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([name, value]) => Object.hasOwn(right, name) && right[name] === value);

function matchesExistingOrder(row, order) {
    if (row.status !== "REQUESTED" || row.actual !== null || row.assignee !== null || row.batches !== "[]" ||
        Object.keys(JSON.parse(row.reserved)).length || JSON.parse(row.history).length !== 1 ||
        row.item.trim().toLowerCase() !== order.item.toLowerCase() || row.quantity !== order.quantity ||
        row.pickup !== order.pickup || row.destination !== order.destination || row.due !== order.due) return false;
    const actual = JSON.parse(row.plan);
    const planned = JSON.parse(order.plan);
    return actual.kind === planned.kind && actual.pool === planned.pool && actual.intervalDays === planned.intervalDays &&
        mapMatches(actual.materials ?? {}, planned.materials) && mapMatches(actual.fields ?? {}, planned.fields);
}

export async function convertProposal(db, project, member, input, id, link) {
    managerOnly(member);
    const replay = async () => {
        const result = await db.prepare(`SELECT id AS proposalId,order_id AS orderId,task_id AS taskId FROM work_proposals
            WHERE corporation=? AND project_id=? AND id=? AND status='converted'`).bind(...key(project), id).first();
        if (result && link && (result.orderId !== link.orderId || result.taskId !== link.taskId)) {
            throw new Problem(409, "This proposal already has a different task or work order.");
        }
        return result;
    };
    const existing = await replay();
    if (existing) return existing;
    checkRevision(project, input.revision);
    assertApproved(project);
    if (project.status !== "active") throw new Problem(409, "Activate the project before conversion.");
    const transferIds = readTransferIds(input.transferIds);
    const state = await loadCoordination(db, project, member, transferIds);
    const row = proposalFor(state, id);
    checkProposal(project, row, input.proposalRevision);
    if (row.status !== "approved") throw new Problem(409, "Approve this proposal before converting it.");
    const proposal = evaluateProposal(state, row, member, transferIds);
    if (proposal.materials.issues.length) throw allocationProblem(proposal.materials.issues[0]);
    if (!proposal.orderKind || proposal.blockers.length) throw new Problem(409, "Resolve the current proposal blockers before conversion.");
    const current = new Map(plannedProposals(state).map(candidate => [candidate.source, candidate]));
    if (!reflectsDemand(row, current)) {
        throw new Problem(409, "Outstanding demand changed. Regenerate and review this proposal.");
    }
    const review = decisionBudget(project, state, [proposal], input);
    const { facts, settings } = proposal;
    const job = state.jobs.get(facts.jobId);
    if (link && (!job || row.task_id !== link.taskId)) throw new Problem(409, "Use the approved proposal for this imported job.");
    const taskId = row.task_id ?? crypto.randomUUID();
    const orderId = link?.orderId ?? id;
    if (!row.task_id && state.tasks.size >= 1000) throw new Problem(422, "This project has reached its task limit.");
    const order = await prepareOrder(db, member, { id: orderId, item: facts.item, quantity: facts.quantity, pickup: proposal.pickup,
        destination: proposal.destination, due: proposal.due, notes: settings.notes ?? "",
        plan: { kind: proposal.orderKind, pool: proposal.recommendation?.pool ?? settings.pool ?? "", fields: settings.fields,
            materials: Object.fromEntries((job?.materials ?? []).map(material => [material.name, material.quantity])) } });
    const storeNames = new Set(Object.keys(JSON.parse(order.plan).materials).map(name => name.toLowerCase()));
    if (job && (storeNames.size !== job.materials.length || job.materials.some(material => !material.name))) {
        throw new Problem(409, "Resolve the job's material names in the active catalog.");
    }
    const priorOrder = link ? await db.prepare("SELECT * FROM orders WHERE corporation=? AND id=?")
        .bind(project.corporation, orderId).first() : null;
    if (link && (!priorOrder || !matchesExistingOrder(priorOrder, order))) {
        throw new Problem(409, "Link an unused requested order with the approved output, inputs, pool, routing and deadline. Reconcile historical work separately.");
    }
    const event = { proposalIds: [id], taskId, orderId, linkedExisting: Boolean(link), budget: review, transferred: proposal.materials.picked,
        blueprintAllocation: proposal.blueprintHold?.id ?? null };
    const picked = new Set(event.transferred);
    const transferSnapshot = state.resources.allocations.filter(row => picked.has(row.id));
    const task = { title: facts.item, category: row.kind, typeId: facts.typeId, item: facts.item, quantity: facts.quantity, creditsResource: true,
        assignee: null, department: row.department, priority: settings.priority ?? facts.priority, due: proposal.due, estimate: proposal.estimate,
        durationSeconds: facts.durationSeconds, dependencies: facts.dependencies };
    const facility = job ? state.facilities.find(facility => facility.id === (settings.facilityId ?? facts.facilityId)) : null;
    const selectedPool = state.pools.get(JSON.parse(order.plan).pool.toLowerCase());
    const catalogItems = [{ typeId: facts.typeId, name: facts.item }, ...(job?.materials ?? [])];
    const stock = row.source_key.startsWith("resource/") ? state.resources.stock.find(item => item.typeId === facts.typeId) : null;
    try {
        await commit(db, project, member, "proposal_conversion", event, {}, (scope, now) => [
            priorOrder ? db.prepare(`UPDATE orders SET revision=revision+1 WHERE corporation=? AND id=? AND ${guard}`)
                .bind(project.corporation, orderId, ...scope) : insertOrder(db, member, order, guard, scope),
            row.task_id ? db.prepare(`UPDATE project_tasks SET order_id=?,updated_at=?
                WHERE corporation=? AND project_id=? AND id=? AND ${guard}`).bind(orderId, now, ...key(project), taskId, ...scope) :
                db.prepare(`INSERT INTO project_tasks(corporation,project_id,id,details,status,plan_revision,order_id,updated_at)
                    SELECT ?,?,?,?,'draft',?,?,? WHERE ${guard}`).bind(...key(project), taskId, JSON.stringify(task), project.plan_revision, orderId, now, ...scope),
            db.prepare(`UPDATE work_proposals SET order_id=?,blueprint_allocation_id=?,task_id=?,status='converted',revision=revision+1,updated_at=?
                WHERE corporation=? AND project_id=? AND id=? AND ${guard}`)
                .bind(orderId, event.blueprintAllocation, taskId, now, ...key(project), id, ...scope),
            db.prepare(`UPDATE resource_allocations SET task_id=?,order_id=?,actor=?,actor_name=?,action='transfer',
                reason='Converted approved work proposal',updated_at=?,request_id=?
                WHERE corporation=? AND project_id=? AND id IN (SELECT value FROM json_each(?)) AND ${guard}`)
                .bind(taskId, orderId, member.pilot, member.name, now, id, ...key(project), JSON.stringify(event.transferred), ...scope)
        ], `${orderFence} ${priorOrder ? `AND EXISTS (SELECT 1 FROM orders WHERE corporation=? AND id=? AND revision=?)
            AND NOT EXISTS (SELECT 1 FROM project_tasks WHERE corporation=? AND order_id=?)` :
            "AND NOT EXISTS (SELECT 1 FROM orders WHERE corporation=? AND id=?)"}
            AND (? IS NULL OR EXISTS (SELECT 1 FROM production_facilities WHERE corporation=? AND id=? AND revision=?))
            AND (? IS NULL OR ?=coalesce((SELECT sum(available) FROM stock_balance WHERE corporation=? AND lower(trim(item))=?),0))
            AND (? IS NULL OR EXISTS (SELECT 1 FROM production_pools WHERE corporation=? AND name=? AND requirements=?))
            AND NOT EXISTS (SELECT 1 FROM json_each(?) picked WHERE NOT EXISTS (
                SELECT 1 FROM resource_allocations a WHERE a.corporation=? AND a.project_id=? AND a.kind='stock'
                AND a.id=picked.value->>'id' AND a.quantity=picked.value->>'quantity'
                AND a.stock_name=picked.value->>'stockName' AND a.type_id=picked.value->>'typeId'
                AND a.task_id IS (picked.value->>'taskId') AND a.plan_revision IS ? AND a.status='reserved' AND a.order_id IS NULL))
            AND NOT EXISTS (SELECT 1 FROM json_each(?) i WHERE NOT EXISTS (
                SELECT 1 FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=i.value->>'typeId'
                WHERE c.id=1 AND t.name_key=lower(trim(i.value->>'name')) AND (SELECT count(*) FROM sde_types n
                    WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1))`,
        [JSON.stringify(liveOrders(state)), project.corporation, orderId,
            ...(priorOrder ? [priorOrder.revision, project.corporation, orderId] : []),
            facility?.id ?? null, project.corporation, facility?.id ?? null,
            facility?.revision ?? null, stock?.typeId ?? null, stock?.available ?? null, project.corporation, stock?.nameKey ?? null,
            selectedPool?.name ?? null, project.corporation, selectedPool?.name ?? null,
            selectedPool ? JSON.stringify(selectedPool.requirements) : null,
            JSON.stringify(transferSnapshot), ...key(project), project.plan_revision, JSON.stringify(catalogItems)]);
    } catch (error) {
        const converted = await replay();
        if (converted) return converted;
        if (/allocation conflict|UNIQUE constraint failed|Project or linked work changed/i.test(error.message)) {
            throw allocationProblem({ code: "conversion_state_changed", message: "A commitment, project or work order changed. Refresh the proposal and try again." });
        }
        throw error;
    }
    return { proposalId: id, orderId, taskId };
}
