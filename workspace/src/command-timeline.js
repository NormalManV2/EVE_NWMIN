import { Problem } from "./http.js";
import { date, select } from "./project-store.js";

export async function agenda(db, member, now, filter) {
    const corp = member.corporation;
    const completed = filter === "completed";
    const comparison = filter === "overdue" ? "<" : ">=";
    const direction = completed || filter === "overdue" ? "DESC" : "ASC";
    const queries = completed ? [
        db.prepare(`SELECT a.occurred_at AS at,'project' AS kind,p.id,p.profile->>'name' AS title,p.status
            FROM project_activity a JOIN corporate_projects p ON p.corporation=a.corporation AND p.id=a.project_id
            WHERE a.corporation=? AND a.kind='status_changed' AND a.data->>'to'='completed'
            ORDER BY a.occurred_at DESC,a.project_id DESC LIMIT 31`).bind(corp),
        db.prepare(`SELECT json_extract(history,'$[#-1].at') AS at,'order' AS kind,id,item AS title,status FROM orders
            WHERE corporation=? AND status='COMPLETE' ORDER BY json_extract(history,'$[#-1].at') DESC,id DESC LIMIT 31`).bind(corp)
    ] : [
        db.prepare(`SELECT profile->>'due' AS at,'project' AS kind,id,profile->>'name' AS title,status
            FROM corporate_projects WHERE corporation=? AND status NOT IN ('completed','cancelled','archived')
            AND profile->>'due' ${comparison} ? ORDER BY at ${direction},id LIMIT 31`).bind(corp, now),
        db.prepare(`SELECT o.due AS at,CASE WHEN o.plan->>'kind'='PI' THEN 'pi_collection'
            WHEN o.status IN ('PRODUCTION','BATCHES') THEN 'assignment_deadline' ELSE 'order' END AS kind,
            o.id,o.item AS title,o.status FROM orders o WHERE o.corporation=? AND o.status NOT IN ('COMPLETE','CANCELLED')
            AND o.due ${comparison} ? ORDER BY o.due ${direction},o.id LIMIT 31`).bind(corp, now),
        db.prepare(`SELECT untilUtc AS at,'availability' AS kind,CAST(pilot AS TEXT) AS id,name AS title,'reported' AS status
            FROM producers WHERE corporation=? AND (? OR pilot=?) AND untilUtc ${comparison} ?
            ORDER BY untilUtc ${direction},pilot LIMIT 31`).bind(corp, Number(member.manager), member.pilot, now)
    ];
    const rows = (await db.batch(queries)).flatMap(result => result.results).filter(row => row.at);
    rows.sort((a, b) => (direction === "ASC" ? a.at.localeCompare(b.at) : b.at.localeCompare(a.at)) ||
        a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
    return { items: rows.slice(0, 30), truncated: rows.length > 30, zone: "UTC" };
}

const activitySources = ["project", "allocation", "order"];
const emptyCursor = { at: "9999-12-31T23:59:59.999Z", id: "~", source: "~" };
function readCursor(input) {
    if (input === null) return emptyCursor;
    try {
        if (input.length > 220) throw new Error();
        const cursor = JSON.parse(input);
        if (!cursor || !date(cursor.at, "activity timestamp") || !activitySources.includes(cursor.source) ||
            typeof cursor.id !== "string" || !/^[\da-f:/-]{1,90}$/.test(cursor.id)) throw new Error();
        return cursor;
    } catch {
        throw new Problem(400, "Enter a valid activity cursor.");
    }
}

export async function activity(db, member, params) {
    const filter = select(params.get("kind") ?? "", ["", ...activitySources], "activity filter");
    const cursor = readCursor(params.get("before"));
    const corp = member.corporation;
    const fence = "WHERE (at,source,id)<(?,?,?) ORDER BY at DESC,source DESC,id DESC LIMIT 26";
    const definitions = {
        project: [`SELECT a.occurred_at AS at,'project' AS source,a.project_id||':'||printf('%016d',a.revision) AS id,
            a.project_id AS projectId,a.data->>'taskId' AS taskId,a.data->>'orderId' AS orderId,p.profile->>'name' AS title,
            CASE WHEN a.kind='status_changed' THEN 'project_'||(a.data->>'to') ELSE a.kind END AS action,a.actor_name AS actor
            FROM project_activity a JOIN corporate_projects p ON p.corporation=a.corporation AND p.id=a.project_id
            WHERE a.corporation=? AND a.occurred_at<=? AND a.kind NOT GLOB 'allocation_*'
                AND (? OR p.manager=? OR a.kind NOT IN ('expense_recorded','expense_voided','task_cost_recorded'))`,
            [corp, cursor.at, Number(member.manager), member.pilot]],
        allocation: [`SELECT h.at,'allocation' AS source,printf('%016d',h.sequence) AS id,h.project_id AS projectId,
            h.resulting->>'taskId' AS taskId,h.resulting->>'orderId' AS orderId,
            coalesce(a.stock_name,t.name,'Type '||a.type_id) AS title,h.action,CASE WHEN ? THEN h.actor_name END AS actor
            FROM allocation_history h JOIN resource_allocations a ON a.corporation=h.corporation AND a.id=h.allocation_id
            LEFT JOIN sde_catalog c ON c.id=1 LEFT JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=a.type_id
            WHERE h.corporation=? AND h.at<=?`, [Number(member.manager), corp, cursor.at]],
        order: [`SELECT coalesce(event.value->>'at','') AS at,'order' AS source,o.id||':'||printf('%016d',event.key) AS id,
            NULL AS projectId,NULL AS taskId,o.id AS orderId,o.item AS title,event.value->>'label' AS action,event.value->>'name' AS actor
            FROM (SELECT id,item,history FROM orders WHERE corporation=?
                ORDER BY json_extract(history,'$[#-1].at') DESC,id DESC LIMIT 500) o
            CROSS JOIN json_each(o.history) event WHERE event.value->>'at'<=?`, [corp, cursor.at]]
    };
    const result = await db.batch((filter ? [filter] : activitySources).map(source => {
        const [sql, binds] = definitions[source];
        return db.prepare(`SELECT * FROM (${sql}) ${fence}`).bind(...binds, cursor.at, cursor.source, cursor.id);
    }));
    const compare = (a, b) => a === b ? 0 : a > b ? -1 : 1;
    const rows = result.flatMap(row => row.results).sort((a, b) => compare(a.at, b.at) || compare(a.source, b.source) || compare(a.id, b.id));
    const items = rows.slice(0, 25);
    const last = items.at(-1);
    return { items, nextBefore: rows.length > 25 ? JSON.stringify({ at: last.at, id: last.id, source: last.source }) : null,
        orderHistoryLimit: 500 };
}
