import { decimal, formatDecimal } from "./industrial-math.js";
import { marketQuotes } from "./industry-market.js";

// The only inventory totals used here are the effective balances and the existing allocation ledger.
// A transferred line stays in the ledger once and moves from project_reserved to order_reserved.
const consumedStock = `SELECT item,sum(quantity) AS consumed FROM (
    SELECT a.stock_name AS item,a.quantity FROM resource_allocations a
        WHERE a.corporation=? AND a.kind='stock' AND a.status='consumed'
    UNION ALL
    SELECT j.key,j.value FROM orders o CROSS JOIN json_each(o.reserved) j WHERE o.corporation=? AND o.status='COMPLETE'
) GROUP BY item COLLATE NOCASE`;
const quoteRegion = 10000002;

// Aggregate commitments before joining plan lines so legacy name resolution runs only once per commitment.
export const materialDemand = `WITH command_scope AS (SELECT ? AS corp),
commitments AS MATERIALIZED (
    SELECT project_id,type_id,sum(quantity) AS committed FROM (
        SELECT project_id,type_id,quantity FROM resource_allocations
            WHERE corporation=(SELECT corp FROM command_scope) AND kind='stock' AND status IN ('reserved','consumed')
        UNION ALL
        SELECT project_id,type_id,quantity FROM project_legacy_commitments WHERE corporation=(SELECT corp FROM command_scope)
    ) GROUP BY project_id,type_id
), material_demand AS (
    SELECT r.corporation,r.project_id,r.type_id,t.name,t.name_key,r.required,
        max(0,r.required-coalesce(h.committed,0)) AS uncommitted,
        coalesce((SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key),0)=1 AS resolved
    FROM project_resource_scope r JOIN corporate_projects p ON p.corporation=r.corporation AND p.id=r.project_id
    LEFT JOIN commitments h ON h.project_id=r.project_id AND h.type_id=r.type_id
    LEFT JOIN sde_catalog c ON c.id=1 LEFT JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=r.type_id
    WHERE r.corporation=(SELECT corp FROM command_scope) AND p.status IN ('approved','active','on_hold')
)`;

export async function projectReadiness(db, corporation, ids) {
    const input = JSON.stringify(ids);
    const results = await db.batch([
        db.prepare(`${materialDemand} SELECT r.project_id AS id,count(*) AS lines,count(*) FILTER (WHERE r.uncommitted>0) AS open,
            count(*) FILTER (WHERE NOT r.resolved) AS unresolved
            FROM json_each(?) ids CROSS JOIN material_demand r ON r.project_id=ids.value
            GROUP BY r.project_id`).bind(corporation, input),
        db.prepare(`SELECT j.project_id AS id,count(*) AS jobs,count(*) FILTER (WHERE NOT j.committed_blueprint) AS uncovered,
            count(*) FILTER (WHERE NOT j.operational_facility AND j.status NOT IN ('COMPLETE','completed','CANCELLED','cancelled')) AS facilityGaps
            FROM json_each(?) ids CROSS JOIN command_jobs j ON j.corporation=? AND j.project_id=ids.value
            GROUP BY j.project_id`).bind(input, corporation)
    ]);
    const stock = new Map(results[0].results.map(row => [row.id, { lines: row.lines, uncommitted: row.open, unresolved: row.unresolved }]));
    const blueprints = new Map(results[1].results.map(row => [row.id, { jobs: row.jobs, uncovered: row.uncovered, facilityGaps: row.facilityGaps }]));
    return new Map(ids.map(id => [id, { materials: stock.get(id) ?? null, blueprints: blueprints.get(id) ?? null }]));
}

export const portfolioMaterials = `${materialDemand}, demand AS (
    SELECT type_id AS typeId,name,name_key AS nameKey,resolved,count(*) AS projects,sum(uncommitted) AS required
    FROM material_demand WHERE uncommitted>0 GROUP BY type_id,name,name_key,resolved
), stock AS (
    SELECT lower(trim(item)) AS nameKey,sum(available) AS available FROM stock_balance
    WHERE corporation=(SELECT corp FROM command_scope) GROUP BY lower(trim(item))
), totals AS (
    SELECT d.*,CASE WHEN d.resolved THEN coalesce(s.available,0) END AS available,
        CASE WHEN d.resolved THEN max(0,d.required-max(0,coalesce(s.available,0))) END AS shortage
    FROM demand d LEFT JOIN stock s ON s.nameKey=d.nameKey
)`;

export async function inventorySummary(db, member, now, offset) {
    const corp = member.corporation;
    const results = await db.batch([
        db.prepare(`WITH consumed AS (${consumedStock}), own AS (
            SELECT s.item,s.quantity,s.available,s.project_reserved AS projectReserved,s.order_reserved AS orderReserved,c.consumed
            FROM stock_balance s LEFT JOIN consumed c ON c.item=s.item COLLATE NOCASE WHERE s.corporation=?)
            SELECT o.item,o.quantity,o.available,o.projectReserved,o.orderReserved,CAST(o.consumed AS TEXT) AS historicallyConsumed,
                (SELECT CASE WHEN count(*)=1 THEN min(t.type_id) END FROM sde_catalog c
                    JOIN sde_types t ON t.snapshot=c.snapshot AND t.name_key=lower(trim(o.item)) WHERE c.id=1) AS typeId
            FROM own o ORDER BY item COLLATE NOCASE LIMIT 26 OFFSET ?`).bind(corp, corp, corp, offset),
        db.prepare(`${portfolioMaterials} SELECT typeId,name,projects,resolved,CAST(required AS TEXT) AS required,
            CAST(available AS TEXT) AS available,CAST(shortage AS TEXT) AS shortage,count(*) OVER () AS total
            FROM totals ORDER BY shortage IS NULL DESC,shortage DESC,projects DESC,typeId LIMIT 30`).bind(corp),
        db.prepare(`SELECT kind,status,count(*) AS records,CAST(sum(reserved_capacity) AS TEXT) AS reserved,
            CAST(sum(available_capacity) AS TEXT) AS available,CAST(sum(remaining_capacity) AS TEXT) AS remaining,
            CAST(sum(consumed_runs) AS TEXT) AS consumedRuns
            FROM blueprint_capacity WHERE corporation=? AND archived_at IS NULL GROUP BY kind,status ORDER BY kind,status`).bind(corp)
    ]);
    const items = results[0].results.slice(0, 25);
    const quotes = await marketQuotes(db, quoteRegion, [...new Set(items.flatMap(row => row.typeId === null ? [] : [row.typeId]))], now);
    return { stock: items.map(row => {
        const quote = quotes.get(row.typeId) ?? null;
        const asking = quote?.ask ?? null;
        return { ...row, valuation: asking === null ? null : {
            unitAsk: asking, sourceAt: quote.sourceAt, checkedAt: quote.checkedAt, expiresAt: quote.expiresAt, stale: quote.stale,
            replacement: quote.stale ? null : formatDecimal(decimal(asking, "cached ask") * BigInt(row.quantity))
        } };
    }), nextOffset: results[0].results.length > 25 ? offset + 25 : null,
    requirements: results[1].results, requirementCount: results[1].results[0]?.total ?? 0, blueprints: results[2].results,
    source: "Manual corporate stock", valuationBasis: "Cached regional best ask, The Forge", region: quoteRegion };
}
