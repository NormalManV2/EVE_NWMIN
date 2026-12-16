// Every catalog read takes the same immutable snapshot key. A final check rejects a plan
// if an import replaced the snapshot while the planner was still reading it.
export function productionData(db, corporation) {
    async function rows(sql, ...args) {
        return (await db.prepare(sql).bind(...args).all()).results;
    }
    return {
        catalog: () => db.prepare("SELECT build, release, snapshot FROM sde_catalog WHERE id = ? AND release IS NOT NULL").bind(1).first(),
        // Use the product index explicitly. SQLite otherwise scans the entry snapshot for each JSON ID.
        items: (snapshot, ids, limit) => rows(`SELECT requested.value AS typeId, t.name, t.group_id AS groupId,
            p.blueprint_type_id AS blueprintTypeId, p.activity, sum(p.amount) AS unitsPerRun, bp.name AS blueprintName,
            bp.published AS blueprintPublished
            FROM json_each(?) requested
            LEFT JOIN sde_types t ON t.snapshot = ? AND t.type_id = requested.value
            LEFT JOIN sde_blueprint_entries p INDEXED BY sde_blueprint_products
                ON p.snapshot = ? AND p.type_id = requested.value AND p.kind = 'products'
            LEFT JOIN sde_types bp ON bp.snapshot = p.snapshot AND bp.type_id = p.blueprint_type_id
            GROUP BY requested.value, p.blueprint_type_id, p.activity
            ORDER BY requested.value, CASE p.activity WHEN 'manufacturing' THEN 0 WHEN 'reaction' THEN 1 ELSE 2 END,
                p.blueprint_type_id, p.activity LIMIT ?`, JSON.stringify(ids), snapshot, snapshot, limit),
        recipes: (snapshot, keys, limit) => rows(`SELECT a.blueprint_type_id AS blueprintTypeId, a.activity,
            a.duration_seconds AS durationSeconds, b.max_production_limit AS maxProductionLimit,
            e.kind, e.type_id AS typeId, e.amount, t.name, t.group_id AS groupId
            FROM json_each(?) selected
            CROSS JOIN sde_blueprint_activities a ON a.snapshot = ? AND a.blueprint_type_id = json_extract(selected.value, '$[0]')
                AND a.activity = json_extract(selected.value, '$[1]')
            JOIN sde_blueprints b ON b.snapshot = a.snapshot AND b.type_id = a.blueprint_type_id
            LEFT JOIN sde_blueprint_entries e ON e.snapshot = a.snapshot AND e.blueprint_type_id = a.blueprint_type_id
                AND e.activity = a.activity
            LEFT JOIN sde_types t ON t.snapshot = e.snapshot AND t.type_id = e.type_id
            ORDER BY a.blueprint_type_id, a.activity, e.kind, e.position LIMIT ?`, JSON.stringify(keys), snapshot, limit),
        holdings: ids => rows(`SELECT i.id, i.blueprint_type_id AS blueprintTypeId, i.kind, i.me, i.te,
            CASE WHEN i.kind='original' THEN i.available_capacity ELSE i.quantity END AS quantity,
            CASE WHEN i.kind='copy' THEN i.available_capacity END AS remainingRuns, i.location FROM blueprint_capacity i JOIN json_each(?) selected
                ON selected.value = i.blueprint_type_id
            WHERE i.corporation = ? AND i.available_capacity>0 ORDER BY i.id LIMIT 2001`,
        JSON.stringify(ids), corporation),
        stock: () => rows(`SELECT item, quantity, available FROM stock_balance WHERE corporation = ? ORDER BY item LIMIT 1001`, corporation),
        // SQLite lower() handles ASCII. Send non-ASCII labels to the existing Unicode name resolver.
        scopedStock: (snapshot, ids) => rows(`SELECT item,quantity,available FROM stock_balance b WHERE b.corporation=?
            AND (lower(trim(b.item)) IN (SELECT t.name_key FROM json_each(?) ids
                CROSS JOIN sde_types t ON t.snapshot=? AND t.type_id=ids.value)
                OR length(CAST(b.item AS BLOB))>length(b.item))
            ORDER BY b.item LIMIT 1001`, corporation, JSON.stringify(ids), snapshot),
        stockTypes: (snapshot, names) => rows(`SELECT t.name_key AS nameKey, count(*) AS matches, min(t.type_id) AS typeId
            FROM json_each(?) requested JOIN sde_types t ON t.snapshot = ? AND t.name_key = requested.value
            GROUP BY t.name_key`, JSON.stringify(names), snapshot)
    };
}
