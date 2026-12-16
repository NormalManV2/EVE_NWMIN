import { Problem } from "./http.js";
import { costFields, jobTypes } from "../public/job-types.js";

export function quantities(values = {}) {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Problem(400, "Invalid materials list.");
    const names = new Set();
    return Object.fromEntries(Object.entries(values).map(([name, count]) => {
        if (!name.trim() || name.trim() !== name || name.length > 100 || /[\r\n\t]/.test(name) ||
            !Number.isSafeInteger(count) || count < 1 || count > 999999999 || names.has(name.toLowerCase())) {
            throw new Problem(400, "Use one positive whole quantity per material.");
        }
        names.add(name.toLowerCase());
        return [name, count];
    }));
}

export function costs(values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) throw new Problem(400, "Enter job costs in ISK.");
    return Object.fromEntries(costFields.map(key => {
        const value = String(values[key] ?? "0");
        if (!/^\d{1,12}(\.\d{1,2})?$/.test(value)) throw new Problem(400, "Check ISK amount for " + key);
        return [key, value];
    }));
}

export async function orderPlan(db, member, input) {
    if (!input) return {};
    const kind = input.kind;
    if (!Object.hasOwn(jobTypes, kind)) throw new Problem(400, "Select a job type.");
    const fields = Object.fromEntries(jobTypes[kind].fields.map(key => {
        const value = input.fields?.[key];
        if (typeof value !== "string" || !value.trim() || value.length > 100) throw new Problem(400, "Enter " + key);
        if (key === "Ore received (units)" && !/^[1-9]\d{0,11}$/.test(value.trim())) throw new Problem(400,"Enter a positive whole ore quantity.");
        if (key === "Cargo volume (m³)" && (!/^\d{1,12}(\.\d{1,6})?$/.test(value.trim()) || Number(value)<=0)) {
            throw new Problem(400,"Enter a positive cargo volume in m³.");
        }
        return [key, value.trim()];
    }));
    let pool = "";
    if (input.pool) {
        const match = typeof input.pool === "string" && await db.prepare(
            "SELECT name FROM production_pools WHERE corporation=? AND name=?"
        ).bind(member.corporation, input.pool).first();
        if (!match) throw new Problem(400, "Select a corporation pool.");
        pool = match.name;
    }
    const intervalDays = input.intervalDays ?? 0;
    if (!Number.isInteger(intervalDays) || intervalDays < 0 || intervalDays > 365 || (intervalDays && kind !== "PI")) {
        throw new Problem(400,"Use a collection interval from 1 to 365 days, or zero for a single pickup.");
    }
    return {kind, fields, pool, intervalDays, materials: quantities(input.materials),
        estimate: input.estimate == null ? null : costs(input.estimate)};
}

export async function stockLevel(db, member, input) {
    if (!member.manager) throw new Problem(403,"Only managers can maintain stock.");
    const {item, quantity, previous} = input;
    if (typeof item !== "string" || !item.trim() || item.length > 100 || !Number.isSafeInteger(quantity) || quantity < 0 ||
        quantity > 999999999 || !Number.isSafeInteger(previous)) throw new Problem(400,"Enter a valid stock count.");
    const reason = input.reason ?? "Corporate stock count updated";
    if (typeof reason !== "string" || !reason.trim() || reason.length > 600) throw new Problem(400,"Enter a stock adjustment reason.");
    const update = db.prepare(`INSERT INTO stock SELECT ?,?,?
        WHERE coalesce((SELECT quantity FROM stock WHERE corporation=? AND item=?),0)=?
        ON CONFLICT(corporation,item) DO UPDATE SET quantity=excluded.quantity
        WHERE excluded.quantity >= (SELECT quantity-available FROM stock_balance WHERE corporation=? AND item=?)
        RETURNING item`).bind(member.corporation,item.trim(),quantity,member.corporation,item.trim(),previous,member.corporation,item.trim());
    const audit = db.prepare(`INSERT INTO stock_adjustment_history (corporation,item,previous,quantity,actor,actor_name,reason,at)
        SELECT ?,?,?,?,?,?,?,? WHERE changes()>0 AND ?<>?`).bind(member.corporation,item.trim(),previous,quantity,member.pilot,member.name,
        reason.trim(),new Date().toISOString(),previous,quantity);
    const [result] = await db.batch([update, audit]);
    if (!result.results.length) throw new Problem(409,"Stock changed or the count is below existing reservations. Refresh.");
    return result.results[0];
}

export async function accountOrder(db, member, id, input) {
    const actual = input.operation === "actual";
    if (!actual && input.operation !== "reserve") throw new Problem(400,"Unknown operation.");
    const assignment = actual ? "actual=?" : `reserved=(SELECT json_group_object(item,amount) FROM (
        SELECT m.key AS item,max(0,min(m.value-coalesce((SELECT sum(a.quantity) FROM resource_allocations a WHERE a.corporation=orders.corporation
            AND a.order_id=orders.id AND a.status='reserved' AND a.stock_name=m.key),0),s.available+coalesce(old.value,0),
        CASE WHEN p.id IS NULL THEN m.value WHEN p.status NOT IN ('approved','active') OR p.approval IS NULL THEN coalesce(old.value,0)
            ELSE max(coalesce(old.value,0),coalesce(scope.required,0)-coalesce((SELECT sum(a.quantity) FROM resource_allocations a
                WHERE a.corporation=p.corporation AND a.project_id=p.id AND a.kind='stock' AND a.type_id=t.type_id AND a.status IN ('reserved','consumed')),0)
                -coalesce((SELECT sum(l.quantity) FROM project_legacy_commitments l WHERE l.corporation=p.corporation AND l.project_id=p.id
                    AND l.type_id=t.type_id AND l.order_id<>orders.id),0)) END)) AS amount
        FROM json_each(orders.plan,'$.materials') m JOIN stock_balance s ON s.corporation=orders.corporation AND s.item=m.key COLLATE NOCASE
        LEFT JOIN json_each(orders.reserved) old ON old.key=m.key COLLATE NOCASE
        LEFT JOIN project_tasks task ON task.corporation=orders.corporation AND task.order_id=orders.id
        LEFT JOIN corporate_projects p ON p.corporation=task.corporation AND p.id=task.project_id
        LEFT JOIN sde_catalog c ON c.id=1 AND p.id IS NOT NULL
        LEFT JOIN sde_types t ON t.snapshot=c.snapshot AND t.name_key=lower(trim(s.item)) AND
            (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1
        LEFT JOIN project_resource_scope scope ON scope.corporation=p.corporation AND scope.project_id=p.id AND scope.type_id=t.type_id
        ) WHERE amount>0)`;
    const state = actual ? "status='COMPLETE'" : "status IN ('REQUESTED','APPROVED','PRODUCTION','BATCHES')";
    const args = actual ? [JSON.stringify(costs(input.costs))] : [];
    const updated = await db.prepare(`UPDATE orders SET ${assignment}, revision=revision+1 WHERE corporation=? AND id=? AND revision=?
        AND (requester=? OR ?=1) AND ${state} RETURNING id`).bind(...args,member.corporation,id,input.revision,member.pilot,Number(member.manager)).first();
    if (!updated) throw new Problem(409,"Check ownership and order status, then refresh.");
    return updated;
}

