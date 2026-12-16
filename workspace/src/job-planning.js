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
    const result = await db.prepare(`INSERT INTO stock SELECT ?,?,?
        WHERE coalesce((SELECT quantity FROM stock WHERE corporation=? AND item=?),0)=?
        ON CONFLICT(corporation,item) DO UPDATE SET quantity=excluded.quantity
        WHERE excluded.quantity >= (SELECT quantity-available FROM stock_balance WHERE corporation=? AND item=?)
        RETURNING item`).bind(member.corporation,item.trim(),quantity,member.corporation,item.trim(),previous,member.corporation,item.trim()).first();
    if (!result) throw new Problem(409,"Stock changed or the count is below existing reservations. Refresh.");
    return result;
}

export async function accountOrder(db, member, id, input) {
    const actual = input.operation === "actual";
    if (!actual && input.operation !== "reserve") throw new Problem(400,"Unknown operation.");
    const assignment = actual ? "actual=?" : `reserved=(SELECT json_group_object(m.key,min(m.value,s.available+
        coalesce((SELECT value FROM json_each(orders.reserved) WHERE key=m.key),0)))
        FROM json_each(orders.plan,'$.materials') m JOIN stock_balance s ON s.corporation=orders.corporation AND s.item=m.key COLLATE NOCASE)`;
    const state = actual ? "status='COMPLETE'" : "status IN ('REQUESTED','APPROVED','PRODUCTION','BATCHES')";
    const args = actual ? [JSON.stringify(costs(input.costs))] : [];
    const updated = await db.prepare(`UPDATE orders SET ${assignment}, revision=revision+1 WHERE corporation=? AND id=? AND revision=?
        AND (requester=? OR ?=1) AND ${state} RETURNING id`).bind(...args,member.corporation,id,input.revision,member.pilot,Number(member.manager)).first();
    if (!updated) throw new Problem(409,"Check ownership and order status, then refresh.");
    return updated;
}

