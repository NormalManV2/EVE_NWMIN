import { Problem } from "./http.js";
import { decimal, formatDecimal } from "./industrial-math.js";

export const categories = ["manufacturing_campaign", "capital_construction", "structure_construction", "infrastructure_expansion",
    "corporate_stockpiling", "fleet_doctrine", "general_operations"];
export const taskCategories = ["manufacturing", "reaction", "mining", "refining", "planetary", "procurement", "hauling", "blueprint_acquisition", "infrastructure", "administrative"];
export const priorities = ["low", "normal", "high", "urgent"];
export const statuses = ["draft", "planning", "pending_approval", "approved", "active", "on_hold", "completed", "cancelled", "archived"];
export const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const planning = status => status === "draft" || status === "planning";
export const closed = status => ["completed", "cancelled", "archived"].includes(status);
export const editor = (project, member) => member.manager || member.pilot === project.manager;
export const key = project => [project.corporation, project.id];
export const guard = "EXISTS (SELECT 1 FROM corporate_projects WHERE corporation=? AND id=? AND mutation=?)";

export function managerOnly(member) {
    if (!member.manager) throw new Problem(403, "A corporation manager is required.");
}

export function editOnly(project, member) {
    if (!editor(project, member)) throw new Problem(403, "Only the project manager or a corporation manager can make this change.");
}

export function text(value, label, max, required = false) {
    if (typeof value !== "string" || value.length > max || (required && !value.trim())) throw new Problem(400, `Enter ${label} (maximum ${max} characters).`);
    return value.trim();
}

export function whole(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Problem(400, `Enter a valid ${label}.`);
    return value;
}

export function uuid(value, label) {
    if (typeof value !== "string" || !idPattern.test(value)) throw new Problem(400, `Enter a valid ${label}.`);
    return value;
}

export function select(value, values, label) {
    if (!values.includes(value)) throw new Problem(400, `Select a valid ${label}.`);
    return value;
}

export function date(value, label) {
    if (value == null || value === "") return null;
    const parsed = typeof value === "string" ? Date.parse(value) : NaN;
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) throw new Problem(400, `Enter ${label} in UTC.`);
    return value;
}

export const money = (value, label) => value == null || value === "" ? null : formatDecimal(decimal(value, label));

export async function pilots(member, ids, checkMembership) {
    if (!Array.isArray(ids) || ids.length > 25) throw new Problem(400, "Choose at most 25 participating character IDs.");
    const unique = [...new Set(ids.map(id => whole(id, "character ID")))];
    if (checkMembership) {
        // Keep concurrent ESI calls below the Worker outbound connection limit.
        for (let index = 0; index < unique.length; index += 5) {
            const matches = await Promise.all(unique.slice(index, index + 5).map(pilot => pilot === member.pilot ? member.corporation : checkMembership(pilot)));
            if (matches.some(corporation => corporation !== member.corporation)) throw new Problem(400, "All participating characters must belong to your corporation.");
        }
    }
    return unique;
}

export async function itemNames(db, types) {
    const ids = [...new Set(types)];
    if (!ids.length) return new Map();
    const { results } = await db.prepare(`SELECT t.type_id AS typeId,t.name FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot
        JOIN json_each(?) ids ON ids.value=t.type_id WHERE c.id=1`).bind(JSON.stringify(ids)).all();
    if (results.length !== ids.length) throw new Problem(400, "One or more item type IDs are missing from the catalog.");
    return new Map(results.map(row => [row.typeId, row.name]));
}

export function unpackProject(row) {
    return { ...row, profile: JSON.parse(row.profile), approval: JSON.parse(row.approval) };
}

export async function findProject(db, member, id) {
    const row = await db.prepare("SELECT * FROM corporate_projects WHERE corporation=? AND id=?").bind(member.corporation, id).first();
    if (!row) throw new Problem(404, "Project not found.");
    return unpackProject(row);
}

export function checkRevision(project, revision) {
    if (whole(revision, "project revision") !== project.revision) throw new Problem(409, "Project changed. Refresh and try again.");
}

export function activityStatement(db, scope, token, member, now, kind, data) {
    return db.prepare(`INSERT INTO project_activity SELECT corporation,id,revision,?,?,?,?,? FROM corporate_projects
        WHERE corporation=? AND id=? AND mutation=?`).bind(member.pilot, member.name, now, kind, JSON.stringify(data), ...scope, token);
}

// All child writes are fenced by the winning update's unique mutation token inside a D1 batch.
export async function commit(db, project, member, kind, event, changes = {}, commands = () => [], extraGuard = "", args = []) {
    const now = new Date().toISOString();
    const token = crypto.randomUUID();
    const scope = key(project);
    const fields = Object.entries(changes);
    const update = db.prepare(`UPDATE corporate_projects SET revision=revision+1, updated_at=?, mutation=?
        ${fields.map(([field]) => `, ${field}=?`).join("")} WHERE corporation=? AND id=? AND revision=? ${extraGuard} RETURNING revision`)
        .bind(now, token, ...fields.map(([, value]) => value), ...scope, project.revision, ...args);
    const [result] = await db.batch([update, ...commands([...scope, token], now), activityStatement(db, scope, token, member, now, kind, event)]);
    if (!result.results.length) throw new Problem(409, "Project or linked work changed. Refresh and try again.");
    return { id: project.id, revision: result.results[0].revision };
}

export async function tasksFor(db, corporation, projectIds, { reservations = true, taskId = null } = {}) {
    const { results } = await db.prepare(`SELECT t.*,o.status AS order_status,o.item AS order_item,o.quantity AS order_quantity,
        o.assignee AS order_assignee,o.assignedTo AS order_assigned_to,o.batches AS order_batches,o.actual AS order_actual,
        o.requester AS order_requester,o.plan->'estimate' AS order_estimate,
        c.produced,c.assigned,c.awaiting_pickup,c.in_transit,c.delivered,c.received,c.accepted,c.disputed,c.fulfilled AS custody_fulfilled,c.fulfilled_order,
        CASE WHEN o.status='CANCELLED' THEN coalesce(o.cancellation_review->>'priorStatus',
            (SELECT e.value->>'from' FROM json_each(o.history) e WHERE e.value->>'from' IS NOT NULL ORDER BY e.key DESC LIMIT 1))
        END AS order_status_at_cancellation,
        ${reservations ? "o.combined_reserved" : "NULL"} AS order_reserved,o.revision AS order_revision,o.due AS order_due
        FROM json_each(?) projects CROSS JOIN project_tasks t ON t.corporation=? AND t.project_id=projects.value
        LEFT JOIN ${reservations ? "orders_with_allocations" : "orders"} o ON o.corporation=t.corporation AND o.id=t.order_id
        LEFT JOIN order_fulfillment c ON c.corporation=o.corporation AND c.id=o.id
        ${taskId === null ? "" : "WHERE t.id=?"} ORDER BY t.project_id,t.id`)
        .bind(JSON.stringify(projectIds), corporation, ...(taskId === null ? [] : [taskId])).all();
    return results.map(row => ({ id: row.id, projectId: row.project_id, parentId: row.parent_id, ...JSON.parse(row.details),
        status: row.status, completedQuantity: row.fulfilled, actualCost: row.actual_cost, planRevision: row.plan_revision,
        reviewedPlanRevision: row.reviewed_plan_revision,
        sourceJob: row.source_job, updatedAt: row.updated_at, order: row.order_id ? { id: row.order_id, status: row.order_status,
            item: row.order_item, quantity: row.order_quantity, assignee: row.order_assignee, assignedTo: row.order_assigned_to,
            batches: JSON.parse(row.order_batches), actual: JSON.parse(row.order_actual), reserved: JSON.parse(row.order_reserved),
            custody: { produced: row.produced, assigned: row.assigned, awaitingPickup: row.awaiting_pickup, inTransit: row.in_transit,
                delivered: row.delivered, received: row.received, accepted: row.accepted, disputed: row.disputed,
                fulfilled: row.custody_fulfilled, complete: Boolean(row.fulfilled_order) },
            requester: row.order_requester, estimate: JSON.parse(row.order_estimate),
            statusAtCancellation: row.order_status_at_cancellation, revision: row.order_revision, due: row.order_due } : null }));
}

export function actualStatus(task) {
    if (!task.order) return task.status;
    if (task.order.status === "COMPLETE") return task.order.custody.complete ? "completed" : "awaiting_receipt";
    if (task.order.status === "CANCELLED") return "cancelled";
    if (["REQUESTED", "APPROVED"].includes(task.order.status)) return "ready";
    return "in_progress";
}
