import { Problem } from "./http.js";
import { orderExpenditurePermission, orderPlan } from "./job-planning.js";
import { jobTypes } from "../public/job-types.js";
import { awaitingPrerequisiteCustody, eligibilityReason, industrialOrderEligibility, industrialReady, isIndustrial, requireIndustrialEligibility } from "./industrial-eligibility.js";
import { canViewOrderFinances, orderProjectManager } from "./financial-access.js";
import { uuid, whole } from "./project-store.js";

const transitions = {
    REQUESTED: [
        { label: "Approve", next: "APPROVED", allow: "manager" }
    ],
    APPROVED: [
        { label: "Claim production", next: "PRODUCTION", claim: true }
    ],
    PRODUCTION: [
        { label: "Ready for pickup", next: "READY", allow: "assigned" },
        { label: "Release job", next: "APPROVED", allow: "assigned" }
    ],
    READY: [
        { label: "Claim shipment", next: "TRANSIT", claim: true }
    ],
    TRANSIT: [
        { label: "Mark delivered", next: "DELIVERED", allow: "assigned" },
        { label: "Release shipment", next: "READY", allow: "assigned" }
    ],
    DELIVERED: [
        { label: "Close delivery", next: "COMPLETE", allow: "requester" }
    ]
};

function actionsFor(order, member, industrialClaim) {
    const plan = JSON.parse(order.plan);
    const type = jobTypes[plan.kind] ?? jobTypes.Manufacturing;
    const pickupJob = ["PI","Hauling"].includes(plan.kind);
    let options = transitions[order.status];
    if (order.status === "APPROVED") {
        options = pickupJob ? industrialClaim === false ? [] : [{label:type.start,next:"READY",allow:"requester"}] :
            (industrialClaim ?? !plan.pool) ? [{label:type.start,next:"PRODUCTION",claim:true}] : [];
    } else if (order.status === "PRODUCTION") {
        options = [{...options[0],label:type.finish ?? options[0].label}, options[1]];
    } else if (order.status === "BATCHES") {
        options = [];
        JSON.parse(order.batches).forEach((batch,i) => {
            if (!batch.done && (member.manager || batch.pilot===member.pilot)) {
                options.push({label:"Finish " + batch.quantity + " · " + batch.name,next:"finish-"+i,allow:"batch"},
                    {label:"Release " + batch.quantity + " · " + batch.name,next:"release-"+i,allow:"batch"});
            }
        });
    }
    if (!options) return [];
    const allowed = options.filter(action => {
        if (member.manager || action.claim || action.allow==="batch") return true;
        if (action.allow === "assigned") return member.pilot === order.assignee;
        if (plan.kind==="PI" && action.next==="COMPLETE") return member.name.toLowerCase()===plan.fields?.["Receiving pilot"]?.toLowerCase();
        return action.allow === "requester" && member.pilot === order.requester;
    });
    if (member.manager || (order.status === "REQUESTED" && member.pilot === order.requester)) {
        allowed.push({ label: "Cancel order", next: "CANCELLED" });
    }
    return allowed;
}

function present(row, member, industrialClaim, projectManager) {
    const { corporation, history, combined_reserved, cancellation_review, ...order } = row;
    const actions = actionsFor(row, member, industrialClaim).map(({ label, next }) => ({ label, next }));
    const plan = JSON.parse(order.plan);
    const batches = JSON.parse(order.batches);
    const allowed = canViewOrderFinances(member, { ...order, batches }, projectManager);
    if (!allowed && Object.hasOwn(plan, "estimate")) plan.estimate = null;
    return { ...order, plan, batches, reserved: JSON.parse(combined_reserved ?? order.reserved),
        actual: allowed ? JSON.parse(order.actual) : null, history: JSON.parse(history), actions,
        canViewFinances: allowed, canRecordExpenditure: orderExpenditurePermission(row, member) };
}

export { present as presentOrder };

function field(value, label, max, required = true) {
    if (typeof value !== "string" || (required && !value.trim()) || value.length > max) {
        throw new Problem(400, "Check " + label + " (maximum " + max + " characters).");
    }
    return value.trim();
}

function event(member, label) {
    return { pilot: member.pilot, name: member.name, label, at: new Date().toISOString() };
}

export async function board(db, member, knownVersion) {
    const [row, claims, managed] = await Promise.all([
        db.prepare("SELECT version FROM board_versions WHERE corporation=?").bind(member.corporation).first(),
        db.prepare(`SELECT o.id,CASE WHEN ${awaitingPrerequisiteCustody("o")} THEN 0
                WHEN ${isIndustrial("o")} THEN ${industrialReady("o", "?")} END AS allowed FROM orders o
            WHERE o.corporation=? AND o.status='APPROVED'
                AND (${isIndustrial("o")} OR ${awaitingPrerequisiteCustody("o")}) ORDER BY o.id`)
            .bind(member.pilot, member.corporation).all(),
        member.manager ? { results: [] } : db.prepare(`SELECT t.order_id FROM corporate_projects p JOIN project_tasks t
            ON p.corporation=t.corporation AND p.id=t.project_id WHERE p.corporation=? AND p.manager=? AND t.order_id IS NOT NULL
            ORDER BY t.order_id`).bind(member.corporation, member.pilot).all()
    ]);
    const decisions = new Map(claims.results.map(row => [row.id, Boolean(row.allowed)]));
    const access = new Set(managed.results.map(row => row.order_id));
    const digest = claims.results.length || access.size ? [...new Uint8Array(await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode(JSON.stringify([claims.results, [...access]]))))].map(byte => byte.toString(16).padStart(2, "0")).join("") : null;
    // Actions depend on the viewer and role, even when the rows have not changed.
    const version = [member.corporation, member.pilot, member.manager, row?.version ?? 0, ...(digest ? [digest] : [])].join("-");
    if (knownVersion === version) return { version };
    const { results } = await db.prepare(
        "SELECT * FROM orders_with_allocations WHERE corporation = ? ORDER BY due, id"
    ).bind(member.corporation).all();
    return { version, member, orders: results.map(row => present(row, member, decisions.get(row.id), access.has(row.id) ? member.pilot : null)) };
}

async function find(db, corporation, id) {
    return db.prepare("SELECT * FROM orders_with_allocations WHERE corporation = ? AND id = ?").bind(corporation, id).first();
}

export async function expenditureHistory(db, member, id, before = Number.MAX_SAFE_INTEGER) {
    const row = await find(db, member.corporation, id);
    if (!row) throw new Problem(404, "Order not found.");
    const manager = (await orderProjectManager(db, member.corporation, id))?.manager;
    if (!canViewOrderFinances(member, { ...row, batches: JSON.parse(row.batches) }, manager)) {
        throw new Problem(403, "You do not have access to this order's expenditure.");
    }
    const { results } = await db.prepare(`SELECT id,project_id AS projectId,order_revision AS orderRevision,
        classification,previous,resulting,actor,actor_name AS name,reason,recorded_at AS at
        FROM order_expenditure_events WHERE corporation=? AND order_id=? AND order_revision<?
        ORDER BY order_revision DESC LIMIT 51`).bind(member.corporation, id, before).all();
    return { items: results.slice(0, 50).map(event => ({ ...event, previous: JSON.parse(event.previous), resulting: JSON.parse(event.resulting) })),
        nextBefore: results.length > 50 ? results[49].orderRevision : null };
}

async function cancellationCommitments(db, corporation, id) {
    const { results } = await db.prepare(`SELECT kind,line_id AS id,item,quantity FROM order_cancellation_commitments
        WHERE corporation=? AND order_id=? ORDER BY kind,line_id`).bind(corporation, id).all();
    return results;
}

function started(order) {
    return !["REQUESTED", "APPROVED"].includes(order.status) ||
        JSON.parse(order.history).some(({ label }) => label === "Release job" || /^Release \d/.test(label));
}

export async function cancellationDetails(db, member, id) {
    if (!member.manager) throw new Problem(403, "A corporation manager is required.");
    const row = await find(db, member.corporation, id);
    if (!row) throw new Problem(404, "Order not found.");
    const lines = !["COMPLETE", "CANCELLED"].includes(row.status) && started(row) ?
        await cancellationCommitments(db, member.corporation, id) : [];
    return { status: row.status, revision: row.revision, lines, review: JSON.parse(row.cancellation_review) };
}

async function cancellationReview(db, member, row, input, at) {
    const commitments = started(row) ? await cancellationCommitments(db, member.corporation, row.id) : [];
    if (!commitments.length) return null;
    if (!member.manager || !input || !Array.isArray(input.lines) || input.lines.length !== commitments.length) {
        throw new Problem(409, "Reconcile every commitment and record output custody in the browser before cancelling started work.");
    }
    const reason = field(input.reason, "a cancellation reconciliation reason", 1000);
    const custody = field(input.custody, "the confirmed output custody or outstanding discrepancy", 1000);
    const entered = new Map(input.lines.map(line => [JSON.stringify([line?.kind, line?.id]), line?.consumed]));
    const lines = commitments.map(line => {
        const consumed = entered.get(JSON.stringify([line.kind, line.id]));
        if (!Number.isSafeInteger(consumed) || consumed < 0 || consumed > (line.kind === "original" ? 0 : line.quantity)) {
            throw new Problem(400, "Confirm the consumed quantity on each line and verify the unconsumed remainder is recoverable.");
        }
        return { ...line, consumed, splitId: consumed > 0 && consumed < line.quantity ? crypto.randomUUID() : null };
    });
    return JSON.stringify({ reason, custody, lines, pilot: member.pilot, name: member.name, at, priorStatus: row.status });
}

export async function prepareOrder(db, member, input) {
    const id = field(input.id, "request ID", 36);
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw new Problem(400, "Invalid request ID.");
    const item = field(input.item, "item", 100);
    const pickup = field(input.pickup, "pickup", 100);
    const destination = field(input.destination, "destination", 100);
    const notes = field(input.notes ?? "", "notes", 500, false);
    const quantity = input.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999999999) {
        throw new Problem(400, "Enter a quantity from 1 to 999,999,999.");
    }
    const due = field(input.due, "deadline", 24);
    const date = new Date(due);
    if (!Number.isFinite(date.valueOf()) || date.toISOString() !== due) throw new Problem(400, "Invalid UTC deadline.");
    const plan = JSON.stringify(await orderPlan(db,member,input.plan));
    return { id, item, quantity, pickup, destination, due, notes, plan };
}

export function insertOrder(db, member, order, condition = "1", args = []) {
    const { id, item, quantity, pickup, destination, due, notes, plan } = order;
    return db.prepare(`
        INSERT INTO orders(corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history,plan)
        SELECT ?,?,?,?,?,?,?,?,?,?,'REQUESTED',?,? WHERE ${condition} ON CONFLICT (corporation,id) DO NOTHING
    `).bind(member.corporation, id, item, quantity, pickup, destination, due, notes,
        member.pilot, member.name, JSON.stringify([event(member, "Requested")]),plan,...args);
}

export async function createOrder(db, member, input) {
    const order = await prepareOrder(db, member, input);
    const { id, item, quantity, pickup, destination, due, notes, plan } = order;
    await insertOrder(db, member, order).run();
    const row = await find(db, member.corporation, id);
    if (row.requester !== member.pilot || row.item !== item || row.quantity !== quantity ||
        row.pickup !== pickup || row.destination !== destination || row.due !== due || row.notes !== notes || row.plan !== plan) {
        throw new Problem(409, "Request ID already used. Refresh the board.");
    }
    return present(row, member);
}

export async function reportPartialDelivery(db, member, id, input) {
    const requestId = uuid(input.requestId, "delivery request ID");
    const revision = whole(input.revision, "order revision");
    const quantity = whole(input.quantity, "delivered quantity", 1, 999999999);
    const scope = [member.corporation, id];
    const replay = async () => {
        const previous = await db.prepare(`SELECT h.value->>'pilot' AS pilot,h.value->>'deliveryQuantity' AS quantity,
            h.value->>'orderRevision' AS revision FROM orders o CROSS JOIN json_each(o.history) h
            WHERE o.corporation=? AND o.id=? AND h.value->>'deliveryRequestId'=?`).bind(...scope, requestId).first();
        if (!previous) return null;
        if (previous.pilot !== member.pilot || previous.quantity !== quantity || previous.revision !== revision) {
            throw new Problem(409, "Delivery request ID already used.");
        }
        return { id, revision: revision + 1, quantity };
    };
    const previous = await replay();
    if (previous) return previous;
    const activity = { ...event(member, "Reported partial delivery"), deliveryQuantity: quantity,
        deliveryRequestId: requestId, orderRevision: revision };
    const updated = await db.prepare(`UPDATE orders SET revision=revision+1,history=json_insert(history,'$[#]',json(?))
        WHERE corporation=? AND id=? AND revision=? AND status='TRANSIT' AND (? OR assignee=?)
        AND quantity>?+coalesce((SELECT sum(value->>'deliveryQuantity') FROM json_each(history)),0)
        AND NOT EXISTS (SELECT 1 FROM json_each(history) WHERE value->>'deliveryRequestId'=?)
        RETURNING id,revision`).bind(JSON.stringify(activity), ...scope, revision, Number(member.manager),
        member.pilot, quantity, requestId).first();
    if (updated) return { ...updated, quantity };
    const repeated = await replay();
    if (repeated) return repeated;
    const order = await find(db, ...scope);
    if (!order) throw new Problem(404, "Order not found.");
    if (!member.manager && order.assignee !== member.pilot) throw new Problem(403, "Only the assigned hauler or a manager can report delivery.");
    throw new Problem(409, "Review the current shipment and use Mark delivered for its full remainder.");
}

export async function changeOrder(db, member, id, input, checkMembership) {
    const row = await find(db, member.corporation, id);
    if (!row) throw new Problem(404, "Order not found.");
    const conflict = new Problem(409, "Another pilot updated this order. Review the latest status.");
    if (row.revision !== input.revision) throw conflict;
    const eligibility = row.status === "APPROVED" && input.next === "PRODUCTION" ?
        await industrialOrderEligibility(db, member.corporation, id, member.pilot) : null;
    if (eligibility?.strict) {
        requireIndustrialEligibility(eligibility);
        if (checkMembership && await checkMembership(member.pilot) !== member.corporation) {
            requireIndustrialEligibility({ strict: true, eligible: false, blockers: [eligibilityReason("membership")] });
        }
    }
    const action = actionsFor(row, member, eligibility?.strict ? eligibility.eligible : undefined).find(option => option.next === input.next);
    if (!action) throw new Problem(403, "You cannot perform this action.");
    const plan = JSON.parse(row.plan);
    const batches = JSON.parse(row.batches);
    let next = action.next;
    if (action.allow === "batch") {
        const [operation,index] = next.split("-");
        if (operation === "finish") batches[index].done=true;
        else batches.splice(Number(index),1);
        const complete = batches.reduce((n,b)=>n+(b.done?b.quantity:0),0);
        next = complete === row.quantity ? "READY" : batches.length ? "BATCHES" : "APPROVED";
    }
    const needsOutcome = (plan.kind==="Refining" && row.status==="PRODUCTION" && next==="READY") || (plan.kind==="PI" && next==="COMPLETE");
    const outcome = needsOutcome ? field(input.outcome,"actual materials and quantities",500) : row.outcome;
    const pool = ["PI","Hauling"].includes(plan.kind) && action.next==="TRANSIT" ? plan.pool : "";
    const at = new Date().toISOString();
    const review = next === "CANCELLED" ? await cancellationReview(db, member, row, input.reconciliation, at) : null;
    const activity = { ...event(member, review ? "Cancelled with reconciled commitments" : action.label), at,
        ...(next === "CANCELLED" ? { from: row.status } : {}) };
    const updated = await db.prepare(`
        UPDATE orders SET status = ?, assignee = ?, assignedTo = ?, revision = revision + 1,
            history = json_insert(history, '$[#]', json(?)), batches=?, outcome=?, cancellation_review=?
        WHERE corporation = ? AND id = ? AND revision = ?
        AND (?=0 OR NOT ${awaitingPrerequisiteCustody("orders")})
        AND (?=0 OR NOT ${isIndustrial("orders")} OR ${industrialReady("orders", "?")})
        AND (?=0 OR NOT EXISTS (SELECT 1 FROM producer_load p WHERE p.corporation=orders.corporation AND p.pilot=?
            AND p.slots IS NOT NULL AND (p.untilUtc IS NULL OR p.untilUtc<=? OR p.jobs>=p.slots)))
        AND (?='' OR EXISTS(SELECT 1 FROM eligible_producers e JOIN producer_load p USING(corporation,pilot)
            WHERE e.corporation=orders.corporation AND e.pool=? AND e.pilot=?
            AND (p.slots IS NULL OR (p.untilUtc>? AND p.slots>p.jobs)))) RETURNING *
    `).bind(next, action.claim ? member.pilot : null, action.claim ? member.name : null,
        JSON.stringify(activity),JSON.stringify(batches),outcome,review, member.corporation, id, row.revision,
        Number(row.status === "APPROVED" && ["PRODUCTION","READY"].includes(next)),
        Number(Boolean(action.claim) && next === "PRODUCTION"), member.pilot,
        Number(Boolean(action.claim)), member.pilot, at, pool||"",pool||"",member.pilot,at).first();
    if (!updated && pool) throw new Problem(409,"Check pool eligibility, capacity and the latest order status.");
    if (!updated && eligibility?.strict) requireIndustrialEligibility(await industrialOrderEligibility(db, member.corporation, id, member.pilot));
    if (!updated) throw conflict;
    return present(await find(db, member.corporation, id), member, undefined,
        member.manager ? null : (await orderProjectManager(db, member.corporation, id))?.manager);
}
