import { Problem } from "./http.js";
import { idPattern } from "./project-store.js";
import { awaitingPrerequisiteCustody, industrialReady, isIndustrial } from "./industrial-eligibility.js";
import { presentOrder } from "./orders.js";

const pageSize = 40;
const retention = 2048;
const summary = `o.id,o.item,o.quantity,o.pickup,o.destination,o.due,o.requester,o.requestedBy,o.assignee,o.assignedTo,
    o.status,o.revision,
    coalesce((SELECT json_array(json(value)) FROM json_each(o.batches)
        WHERE value->>'pilot'=? AND value->>'done'=0 LIMIT 1),'[]') AS batches,
    json_object('kind',o.plan->>'kind','fields',json(o.plan->'fields')) AS plan`;
const closed = "o.status IN ('COMPLETE','CANCELLED')";
const scope = member => [2, member.corporation, member.pilot, Boolean(member.manager)];
const encode = value => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function decode(token, member, mode) {
    let parts;
    try {
        if (token.length > 256 || !/^[\w-]+$/.test(token)) throw new Error();
        parts = JSON.parse(atob(token.replaceAll("-", "+").replaceAll("_", "/")));
        if (!Array.isArray(parts) || parts.length !== 7 || parts[0] !== 2 || parts[4] !== mode ||
            !Number.isSafeInteger(parts[5]) || parts[5] < 0 ||
            (parts[6] !== "" && !idPattern.test(parts[6]))) throw new Error();
    } catch {
        throw new Problem(400, "Invalid order synchronization cursor.");
    }
    if (parts[1] !== member.corporation || parts[2] !== member.pilot) throw new Problem(403, "Order cursor belongs to another session.");
    return { boundary: parts[5], after: parts[6], roleChanged: parts[3] !== Boolean(member.manager) };
}

function renderSummary(row) {
    return { ...row, batches: JSON.parse(row.batches), plan: JSON.parse(row.plan) };
}

export async function synchronizedBoard(db, member, params) {
    const mode = params.get("mode") ?? "snapshot";
    if (!["snapshot", "delta", "history"].includes(mode)) throw new Problem(400, "Invalid order synchronization mode.");
    const token = params.get("cursor");
    if (mode === "delta" && token === null) throw new Problem(400, "An order delta requires a cursor.");
    const cursor = token === null ? null : decode(token, member, mode);
    const key = scope(member);
    const position = (kind, boundary, after = "") => encode([...key, kind, boundary, after]);
    const head = Number((await db.prepare("SELECT sequence FROM board_sync_heads WHERE corporation=?").bind(member.corporation).first())?.sequence ?? 0);
    if (cursor?.roleChanged || (cursor && mode !== "history" && head - cursor.boundary > retention)) {
        return { protocol: 2, member, reset: true };
    }
    if (cursor && cursor.boundary > head) throw new Problem(400, "Order cursor is ahead of the server.");
    if (mode === "delta") {
        // The captured head bounds the event read. Join the latest row to send a full replacement.
        const { results } = await db.prepare(`WITH events AS MATERIALIZED (
            SELECT sequence,order_id FROM board_sync_changes WHERE corporation=? AND sequence>? AND sequence<=?
            ORDER BY sequence LIMIT ?)
            SELECT e.sequence,e.order_id AS changedId,${summary} FROM events e LEFT JOIN orders o
                ON o.corporation=? AND o.id=e.order_id AND NOT (${closed}) ORDER BY e.sequence`)
            .bind(member.corporation, cursor.boundary, head, pageSize + 1, member.pilot, member.corporation).all();
        // A burst may prune the beginning of a delta between the head lookup and the event read.
        if (cursor.boundary < head && results[0]?.sequence !== cursor.boundary + 1) {
            return { protocol: 2, member, reset: true };
        }
        const page = results.slice(0, pageSize);
        const changes = [...new Map(page.map(({ sequence, changedId, ...row }) =>
            [changedId, { id: changedId, order: row.id === null ? null : renderSummary(row) }])).values()];
        return { protocol: 2, member, changes, cursor: position(mode, page.at(-1)?.sequence ?? cursor.boundary), more: results.length > pageSize };
    }

    const boundary = cursor?.boundary ?? head;
    const search = (params.get("q") ?? "").trim().toLowerCase();
    if (search.length > 100) throw new Problem(400, "Order search is limited to 100 characters.");
    const scanSize = search ? 160 : pageSize;
    const { results } = await db.prepare(`SELECT ${summary} FROM orders o
        WHERE o.corporation=? AND (${closed})=? AND o.id>? ORDER BY o.id LIMIT ?`)
        .bind(member.pilot, member.corporation, Number(mode === "history"), cursor?.after ?? "", scanSize + 1).all();
    const scanned = results.slice(0, scanSize).map(renderSummary);
    const matches = search ? scanned.filter(order => [order.item, order.pickup, order.destination, order.assignedTo,
        order.requestedBy,order.id,order.status.replaceAll("_"," "),order.plan.kind,...Object.values(order.plan.fields ?? {})]
        .join(" ").toLowerCase().includes(search)) : scanned;
    const orders = matches.slice(0, pageSize);
    const after = matches.length > pageSize ? orders.at(-1).id : results.length > scanSize ? scanned.at(-1).id : null;
    return { protocol: 2, member, orders, next: after ? position(mode,boundary,after) : null,
        cursor: position("delta",boundary) };
}

export async function synchronizedOrder(db, member, id, params) {
    const raw = params.get("before");
    const before = raw === null ? Number.MAX_SAFE_INTEGER : Number(raw);
    if (!Number.isSafeInteger(before) || before < 1) throw new Problem(400, "Invalid activity cursor.");
    const row = await db.prepare(`SELECT o.*,
        CASE WHEN ${awaitingPrerequisiteCustody("o")} THEN 0 WHEN ${isIndustrial("o")} THEN ${industrialReady("o","?")} END AS claim,
        p.manager AS project_manager
        FROM orders_with_allocations o LEFT JOIN project_tasks t ON t.corporation=o.corporation AND t.order_id=o.id
        LEFT JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id
        WHERE o.corporation=? AND o.id=?`).bind(member.pilot, member.corporation, id).first();
    if (!row) throw new Problem(404, "Order not found.");
    const { claim, project_manager, history, ...fields } = row;
    const events = JSON.parse(history);
    const end = Math.min(before, events.length);
    const start = Math.max(0, end - 50);
    const order = presentOrder({ ...fields, history: JSON.stringify(events.slice(start,end)) },member,
        claim === null ? undefined : Boolean(claim),project_manager);
    return { member, order, before: start || null };
}
