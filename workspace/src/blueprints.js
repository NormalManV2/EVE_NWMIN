import { Problem } from "./http.js";

const outputActivities = ["manufacturing", "reaction", "invention"];

export function blueprintNumber(value, label, min = 1, max = 2147483647) {
    const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isInteger(number) || number < min || number > max) {
        throw new Problem(400, `${label} must be an integer from ${min} to ${max}.`);
    }
    return number;
}

export function blueprintActivity(activity) {
    if (!outputActivities.includes(activity)) throw new Problem(400, "Choose manufacturing, reaction or invention.");
    return activity;
}

export function blueprintPage(params) {
    const query = (params.get("q") ?? "").trim().toLowerCase();
    if (query.length > 256) throw new Problem(400, "Search text is too long.");
    return { query, offset: blueprintNumber(params.get("offset") ?? 0, "Offset", 0) };
}

export const blueprintPageSize = 50;
export function blueprintResults(results, offset) {
    return { items: results.slice(0, blueprintPageSize),
        nextOffset: results.length > blueprintPageSize ? offset + blueprintPageSize : null };
}

export async function searchBlueprints(db, { query = "", offset = 0, productId = null, activity = "manufacturing" } = {}) {
    const filter = productId === null ? "" : `AND EXISTS (SELECT 1 FROM sde_blueprint_entries p
        WHERE p.snapshot = b.snapshot AND p.blueprint_type_id = b.type_id AND p.kind = 'products'
          AND p.type_id = ? AND p.activity = ?)`;
    const args = productId === null ? [] : [productId, blueprintActivity(activity)];
    const { results } = await db.prepare(`SELECT b.type_id AS typeId, t.name, b.max_production_limit AS maxProductionLimit
        FROM sde_catalog c JOIN sde_blueprints b ON b.snapshot = c.snapshot
        LEFT JOIN sde_types t ON t.snapshot = b.snapshot AND t.type_id = b.type_id
        WHERE c.id = 1 AND (? = '' OR instr(t.name_key, ?) > 0 OR CAST(b.type_id AS TEXT) = ?) ${filter}
        ORDER BY t.name_key IS NULL, t.name_key, b.type_id LIMIT ? OFFSET ?`)
        .bind(query, query, query, ...args, blueprintPageSize + 1, offset).all();
    return blueprintResults(results, offset);
}

export function blueprintsForProduct(db, productId, activity = "manufacturing", page = {}) {
    return searchBlueprints(db, { ...page, productId, activity });
}

export async function blueprintDetails(db, typeId) {
    const { results } = await db.prepare(`SELECT c.build, c.release, b.type_id AS typeId, t.name,
            b.max_production_limit AS maxProductionLimit, a.activity, a.duration_seconds AS durationSeconds,
            e.kind, e.type_id AS entryTypeId, et.name AS entryName, e.amount, e.probability
        FROM sde_catalog c JOIN sde_blueprints b ON b.snapshot = c.snapshot AND b.type_id = ?
        LEFT JOIN sde_types t ON t.snapshot = b.snapshot AND t.type_id = b.type_id
        LEFT JOIN sde_blueprint_activities a ON a.snapshot = b.snapshot AND a.blueprint_type_id = b.type_id
        LEFT JOIN sde_blueprint_entries e ON e.snapshot = a.snapshot AND e.blueprint_type_id = a.blueprint_type_id
            AND e.activity = a.activity
        LEFT JOIN sde_types et ON et.snapshot = b.snapshot AND et.type_id = e.type_id
        WHERE c.id = 1 ORDER BY a.activity, e.kind, e.position`).bind(typeId).all();
    if (!results.length) throw new Problem(404, "Blueprint definition not found.");
    const { build, release, name, maxProductionLimit } = results[0];
    const activities = {};
    for (const row of results) {
        if (row.activity === null) continue;
        const activity = activities[row.activity] ??= { durationSeconds: row.durationSeconds, materials: [], products: [], skills: [] };
        if (row.kind === null) continue;
        const entry = { typeId: row.entryTypeId, name: row.entryName };
        entry[row.kind === "skills" ? "level" : "quantity"] = row.amount;
        if (row.probability !== null) entry.probability = row.probability;
        activity[row.kind].push(entry);
    }
    return { typeId, name, build, release, maxProductionLimit, activities };
}
