import { Problem } from "./http.js";

export async function itemCatalog(db, params) {
    const [key, raw] = [...params][0] ?? [];
    const value = raw?.trim();
    if (params.size !== 1 || !value || value.length > 256 || !["id", "name", "q"].includes(key)) {
        throw new Problem(400, "Provide one item ID, exact name or search prefix.");
    }

    let condition;
    let match;
    if (key === "id") {
        match = Number(value);
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(match)) {
            throw new Problem(400, "Enter a non-negative item ID.");
        }
        condition = "type_id = ?";
    } else if (key === "name") {
        match = value.toLowerCase();
        condition = "name_key = ?";
    } else {
        if (value.length < 2) throw new Problem(400, "Enter at least two characters.");
        match = value.toLowerCase().replace(/[\\%_]/g, "\\$&") + "%";
        condition = "published = 1 AND name_key LIKE ? ESCAPE '\\'";
    }

    const { results } = await db.prepare(`SELECT c.build, t.type_id AS typeId, t.name,
            t.group_id AS groupId, t.market_group_id AS marketGroupId, t.published
        FROM sde_catalog c LEFT JOIN sde_types t ON t.snapshot = c.snapshot AND ${condition}
        WHERE c.id = 1 ORDER BY t.name_key, t.type_id LIMIT ?`)
        .bind(match, key === "q" ? 20 : -1).all();
    return {
        build: results[0]?.build ?? null,
        items: results.filter(row => row.typeId !== null).map(({ typeId, name, groupId, marketGroupId, published }) =>
            ({ typeId, name, groupId, marketGroupId, published: Boolean(published) }))
    };
}
