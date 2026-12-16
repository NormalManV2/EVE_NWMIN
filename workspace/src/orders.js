import { Problem } from "./http.js";
import { orderPlan } from "./job-planning.js";
import { jobTypes } from "../public/job-types.js";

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
        { label: "Confirm receipt", next: "COMPLETE", allow: "requester" }
    ]
};

function actionsFor(order, member) {
    const plan = JSON.parse(order.plan);
    const type = jobTypes[plan.kind] ?? jobTypes.Manufacturing;
    const pickupJob = ["PI","Hauling"].includes(plan.kind);
    let options = transitions[order.status];
    if (order.status === "APPROVED") {
        options = pickupJob ? [{label:type.start,next:"READY",allow:"requester"}] :
            plan.pool ? [] : [{label:type.start,next:"PRODUCTION",claim:true}];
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
        if (plan.kind==="PI" && action.next==="COMPLETE") return member.name.toLowerCase()===plan.fields["Receiving pilot"].toLowerCase();
        return action.allow === "requester" && member.pilot === order.requester;
    });
    if (member.manager || (order.status === "REQUESTED" && member.pilot === order.requester)) {
        allowed.push({ label: "Cancel order", next: "CANCELLED" });
    }
    return allowed;
}

function present(row, member) {
    const { corporation, history, combined_reserved, ...order } = row;
    const actions = actionsFor(row, member).map(({ label, next }) => ({ label, next }));
    return { ...order, plan: JSON.parse(order.plan), batches: JSON.parse(order.batches), reserved: JSON.parse(combined_reserved ?? order.reserved),
        actual: JSON.parse(order.actual), history: JSON.parse(history), actions };
}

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
    const row = await db.prepare("SELECT version FROM board_versions WHERE corporation=?")
        .bind(member.corporation).first();
    // Actions depend on the viewer and role, even when the rows have not changed.
    const version = [member.corporation, member.pilot, member.manager, row?.version ?? 0].join("-");
    if (knownVersion === version) return { version };
    const { results } = await db.prepare(
        "SELECT * FROM orders_with_allocations WHERE corporation = ? ORDER BY due, id"
    ).bind(member.corporation).all();
    return { version, member, orders: results.map(row => present(row, member)) };
}

async function find(db, corporation, id) {
    return db.prepare("SELECT * FROM orders_with_allocations WHERE corporation = ? AND id = ?").bind(corporation, id).first();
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

export async function changeOrder(db, member, id, input) {
    const row = await find(db, member.corporation, id);
    if (!row) throw new Problem(404, "Order not found.");
    const conflict = new Problem(409, "Another pilot updated this order. Review the latest status.");
    if (row.revision !== input.revision) throw conflict;
    const action = actionsFor(row, member).find(option => option.next === input.next);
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
    const updated = await db.prepare(`
        UPDATE orders SET status = ?, assignee = ?, assignedTo = ?, revision = revision + 1,
            history = json_insert(history, '$[#]', json(?)), batches=?, outcome=?
        WHERE corporation = ? AND id = ? AND revision = ?
        AND (?=0 OR NOT EXISTS (SELECT 1 FROM producer_load p WHERE p.corporation=orders.corporation AND p.pilot=?
            AND p.slots IS NOT NULL AND (p.untilUtc IS NULL OR p.untilUtc<=? OR p.jobs>=p.slots)))
        AND (?='' OR EXISTS(SELECT 1 FROM eligible_producers e JOIN producer_load p USING(corporation,pilot)
            WHERE e.corporation=orders.corporation AND e.pool=? AND e.pilot=?
            AND (p.slots IS NULL OR (p.untilUtc>? AND p.slots>p.jobs)))) RETURNING *
    `).bind(next, action.claim ? member.pilot : null, action.claim ? member.name : null,
        JSON.stringify(event(member, action.label)),JSON.stringify(batches),outcome, member.corporation, id, row.revision,
        Number(Boolean(action.claim)), member.pilot, new Date().toISOString(),
        pool||"",pool||"",member.pilot,new Date().toISOString()).first();
    if (!updated && pool) throw new Problem(409,"Check pool eligibility, capacity and the latest order status.");
    if (!updated) throw conflict;
    return present(await find(db, member.corporation, id), member);
}
