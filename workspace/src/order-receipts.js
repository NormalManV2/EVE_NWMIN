import { Problem } from "./http.js";
import { managerOnly, select, text, uuid, whole } from "./project-store.js";

const classifications = ["credit", "custody", "reconcile", "dispute", "correction", "resolution"];

const receiptFields = `r.id,r.classification,r.discrepancy,r.type_id AS typeId,r.item,r.expected,r.received,r.accepted,
    r.project_id AS projectId,r.task_id AS taskId,r.plan_revision AS planRevision,r.order_revision AS orderRevision,
    r.actor,r.actor_name AS actorName,r.recorded_at AS at,r.location,r.reason,r.corrects,
    coalesce(r.adjustment_sequence,(SELECT h.sequence FROM stock_adjustment_history h
        WHERE h.corporation=r.corporation AND h.receipt_id=r.id)) AS adjustmentSequence`;

export async function receiptDetails(db, member, orderId, before) {
    const scope = [member.corporation, orderId];
    const [summary, outputs, history, discrepancies] = await db.batch([
        db.prepare(`SELECT o.revision,o.item,o.quantity,o.status,o.destination,o.physical_stage AS stage,
        o.kind,o.custody_tracked AS tracked,c.produced,c.assigned,c.awaiting_pickup AS awaitingPickup,
        c.in_transit AS inTransit,c.delivered,c.received,c.accepted,c.disputed,c.fulfilled,
        c.custody_confirmed AS custodyConfirmed,
        max(0,o.quantity-c.fulfilled) AS outstanding
        FROM order_custody_context o JOIN order_fulfillment c ON c.corporation=o.corporation AND c.id=o.id
        WHERE o.corporation=? AND o.id=?`).bind(...scope),
        db.prepare(`SELECT s.type_id AS typeId,s.item,s.expected,s.confirmed,s.identity_confirmed AS identified,
            coalesce(sum(r.received) FILTER (WHERE r.classification<>'dispute'),0) AS received,
            coalesce(sum(r.accepted),0) AS accepted,
            (SELECT coalesce(sum(q.disputed),0) FROM unresolved_order_receipts q
                WHERE q.corporation=s.corporation AND q.order_id=s.order_id AND q.type_id=s.type_id) AS disputed,
            max(0,s.expected-coalesce(sum(CASE WHEN o.kind='Hauling' AND r.classification='custody' THEN r.received ELSE r.accepted END),0)) AS outstanding
            FROM order_receipt_scope s JOIN order_custody_context o ON o.corporation=s.corporation AND o.id=s.order_id
            LEFT JOIN order_receipts r ON r.corporation=s.corporation AND r.order_id=s.order_id AND r.type_id=s.type_id
            WHERE s.corporation=? AND s.order_id=? AND o.kind<>'Refining' GROUP BY s.type_id ORDER BY s.item`).bind(...scope),
        db.prepare(`SELECT ${receiptFields} FROM order_receipts r
            WHERE r.corporation=? AND r.order_id=? AND (? IS NULL OR r.order_revision<?)
            ORDER BY r.order_revision DESC LIMIT 51`).bind(...scope,before,before),
        db.prepare(`SELECT discrepancy,sum(disputed) AS quantity FROM unresolved_order_receipts
            WHERE corporation=? AND order_id=? GROUP BY discrepancy`).bind(...scope)
    ]);
    const [order] = summary.results;
    if (!order) throw new Problem(404, "Order not found.");
    return { ...order, canReceive: member.manager, outputs: outputs.results, receipts: history.results.slice(0,50),
        discrepancies: Object.fromEntries(discrepancies.results.map(row => [row.discrepancy,row.quantity])),
        nextBefore: history.results.length>50 ? history.results[49].orderRevision : null };
}

export async function recordReceipt(db, member, orderId, input) {
    managerOnly(member);
    const requestId = uuid(input.requestId, "receipt request ID");
    const revision = whole(input.revision, "order revision");
    const classification = select(input.classification, classifications, "receipt classification");
    const discrepancy = classification === "dispute" ? select(input.discrepancy ?? "other",
        ["excess", "missing", "rejected", "other"], "discrepancy type") : null;
    const typeId = whole(input.typeId, "catalog type ID");
    const quantity = classification === "resolution" ? 0 : whole(input.received, "receipt quantity", 1, 999999999);
    const accepted = classification === "credit" ? whole(input.accepted, "accepted quantity", 1, quantity)
        : classification === "reconcile" ? quantity : classification === "correction" ? -quantity : 0;
    const received = classification === "correction" ? -quantity : quantity;
    const reason = text(input.reason ?? "", "the receipt evidence or correction reason", 1000, true);
    const location = text(input.location ?? "", "the custody location", 100, true);
    const adjustment = classification === "reconcile" ? whole(input.adjustmentSequence, "stock adjustment ID") : null;
    const corrects = ["correction", "resolution"].includes(classification) ? uuid(input.corrects, "original receipt ID") : null;
    const request = JSON.stringify({ revision, classification, discrepancy, typeId, received, accepted, reason, location, adjustment, corrects });
    const scope = [member.corporation, orderId, requestId];
    const replay = async () => {
        const row = await db.prepare(`SELECT ${receiptFields},r.request FROM order_receipts r
            WHERE r.corporation=? AND r.order_id=? AND r.request_id=?`).bind(...scope).first();
        if (!row) return null;
        if (row.request !== request || row.actor !== member.pilot) throw new Problem(409, "Receipt request ID already used.");
        const { request: storedRequest, ...receipt } = row;
        return receipt;
    };
    const existing = await replay();
    if (existing) return existing;
    const id = crypto.randomUUID();
    try {
        await db.prepare(`INSERT INTO order_receipts
            (corporation,id,order_id,request_id,request,order_revision,project_id,task_id,plan_revision,type_id,item,
             expected,received,accepted,classification,discrepancy,adjustment_sequence,corrects,decrease_version,actor,actor_name,recorded_at,location,reason)
            SELECT o.corporation,?,o.id,?,?,o.revision,o.project_id,o.task_id,coalesce(o.plan_revision,o.approved_plan),t.type_id,t.name,
                CASE WHEN o.kind='Refining' THEN NULL ELSE s.expected END,?,?,?,?,?,?,
                coalesce((SELECT version FROM stock_decrease_versions WHERE corporation=o.corporation AND item=t.name),0),?,?,?,?,?
            FROM order_custody_context o JOIN sde_catalog c ON c.id=1 JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=?
            LEFT JOIN order_receipt_scope s ON s.corporation=o.corporation AND s.order_id=o.id AND s.type_id=t.type_id
            WHERE o.corporation=? AND o.id=? AND o.revision=? AND NOT EXISTS (
                SELECT 1 FROM order_receipts r WHERE r.corporation=o.corporation AND r.order_id=o.id AND r.request_id=?)
            AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1`)
            .bind(id, requestId, request, received, accepted, classification, discrepancy, adjustment, corrects,
                member.pilot, member.name, new Date().toISOString(), location, reason,
                typeId, member.corporation, orderId, revision, requestId).run();
    } catch (error) {
        const conflict = /receipt (?:scope|quantity|stock|reversal|requires)[^:\r\n]*/i.exec(error.message);
        if (conflict) throw new Problem(409, conflict[0]);
        throw error;
    }
    const result = await replay();
    if (result) return result;
    if (!await db.prepare("SELECT id FROM orders WHERE corporation=? AND id=?").bind(member.corporation, orderId).first()) {
        throw new Problem(404, "Order not found.");
    }
    throw new Problem(409, "Order revision or catalog identity changed. Refresh before recording custody.");
}
