import { departments, routeDepartment } from "./coordination-departments.js";
import { commandProjectReports, orderCost, recordedISK } from "./project-report.js";
import { formatDecimal } from "./industrial-math.js";
import { date, managerOnly, select, unpackProject, whole } from "./project-store.js";
import { Problem } from "./http.js";
import { inventorySummary, materialDemand, projectReadiness } from "./command-resources.js";
import { agenda, activity } from "./command-timeline.js";
import { attention } from "./command-attention.js";
import { awaitingPrerequisiteCustody, industrialReady, isIndustrial, productionUnassigned } from "./industrial-eligibility.js";

const activeOrder = "status NOT IN ('COMPLETE','CANCELLED')";
const inProduction = "category IN ('manufacturing','reaction')";
const blockedOrder = `(blocked OR ${awaitingPrerequisiteCustody("command_orders")} OR (${productionUnassigned("command_orders")} AND ${isIndustrial("command_orders")}
    AND NOT ${industrialReady("command_orders")}))`;
const readyOrder = `(status IN ('APPROVED','READY') AND NOT ${blockedOrder})`;
const reportingProjects = "status IN ('pending_approval','approved','active','on_hold')";
const pageSize = 15;
const asItems = result => result.results;
const numberParam = (params, key, fallback, max) => {
    const value = params.get(key);
    if (value === null) return fallback;
    if (!/^\d+$/.test(value)) throw new Problem(400, `Enter a valid ${key}.`);
    return whole(Number(value), key, 0, max);
};

export async function capacity(db, member, now) {
    const since = new Date(Date.parse(now) - 30 * 86400000).toISOString();
    const [summary, roster, pools] = await db.batch([
        db.prepare(`SELECT count(*) AS registered,count(*) FILTER (WHERE untilUtc>? AND slots>jobs) AS availableProducers,
            coalesce(sum(jobs),0) AS occupiedSlots,coalesce(sum(slots) FILTER (WHERE untilUtc>?),0) AS reportedSlots,
            coalesce(sum(max(0,slots-jobs)) FILTER (WHERE untilUtc>?),0) AS freeSlots,
            count(*) FILTER (WHERE slots IS NULL) AS missingAvailability,count(*) FILTER (WHERE updated<?) AS staleProfiles
            FROM producer_load WHERE corporation=?`).bind(now, now, now, since, member.corporation),
        db.prepare(`SELECT pilot,name,jobs,slots,untilUtc,updated<? AS stale,
            CASE WHEN slots IS NULL THEN NULL WHEN untilUtc>? THEN max(0,slots-jobs) ELSE 0 END AS freeSlots
            FROM producer_load WHERE corporation=? AND (? OR pilot=?) ORDER BY (pilot=?) DESC,jobs DESC,name,pilot LIMIT 51`)
            .bind(since, now, member.corporation, Number(member.manager), member.pilot, member.pilot),
        db.prepare(`SELECT pool FROM eligible_producers WHERE corporation=? AND pilot=? ORDER BY pool LIMIT 51`)
            .bind(member.corporation, member.pilot)
    ]);
    return { ...summary.results[0], people: roster.results.slice(0, 50), truncated: roster.results.length > 50,
        ownPools: pools.results.slice(0, 50).map(row => row.pool), ownPoolsTruncated: pools.results.length > 50 };
}

async function eligibleWork(db, member, now) {
    const { results } = await db.prepare(`WITH viewer AS (SELECT ? AS corporation,? AS pilot,? AS now),
        own AS (SELECT slots,untilUtc,jobs FROM producer_load JOIN viewer USING(corporation,pilot)), candidates AS (
            SELECT id,item,quantity,status,due,category,department,project_id AS projectId,task_id AS taskId,
                assignee=? OR EXISTS (SELECT 1 FROM json_each(batches) b WHERE b.value->>'pilot'=? AND b.value->>'done'=0)
                OR (status='APPROVED' AND category IN ('planetary','hauling') AND requester=?)
                OR (status='DELIVERED' AND (category<>'planetary' AND requester=? OR category='planetary' AND EXISTS (
                    SELECT 1 FROM orders o WHERE o.corporation=command_orders.corporation AND o.id=command_orders.id
                    AND o.plan->'fields'->>'Receiving pilot'=? COLLATE NOCASE))) AS mine,
                NOT blocked AND NOT ${awaitingPrerequisiteCustody("command_orders")} AND (status='APPROVED' AND CASE WHEN ${isIndustrial("command_orders")}
                        THEN ${industrialReady("command_orders", "(SELECT pilot FROM viewer)")}
                        ELSE category NOT IN ('planetary','hauling') AND coalesce(pool,'')=''
                            AND NOT EXISTS (SELECT 1 FROM own WHERE slots IS NOT NULL AND
                                (untilUtc IS NULL OR untilUtc<=(SELECT now FROM viewer) OR jobs>=slots)) END
                    OR status='READY' AND NOT EXISTS (SELECT 1 FROM own WHERE slots IS NOT NULL AND
                        (untilUtc IS NULL OR untilUtc<=(SELECT now FROM viewer) OR jobs>=slots))
                    AND (category NOT IN ('planetary','hauling') OR coalesce(pool,'')=''
                        OR EXISTS (SELECT 1 FROM eligible_producers e JOIN viewer USING(corporation,pilot)
                            WHERE e.pool=command_orders.pool))) AS claimable
            FROM command_orders WHERE corporation=? AND ${activeOrder})
        SELECT id,item,quantity,status,due,category,department,projectId,taskId,mine,claimable FROM candidates
        WHERE mine OR claimable ORDER BY mine DESC,due,id LIMIT 31`)
        .bind(member.corporation, member.pilot, now, member.pilot, member.pilot, member.pilot, member.pilot, member.name,
            member.corporation).all();
    return { items: results.slice(0, 30), truncated: results.length > 30 };
}

async function departmentSummary(db, member, now) {
    const corp = member.corporation;
    const [config, orders, proposals, people] = await Promise.all([departments(db, corp),
        db.prepare(`SELECT department,category,count(*) FILTER (WHERE ${activeOrder}) AS active,
            count(*) FILTER (WHERE ${activeOrder} AND assigned) AS assigned,
            count(*) FILTER (WHERE ${activeOrder} AND NOT assigned) AS unassigned,
            count(*) FILTER (WHERE ${readyOrder}) AS ready,
            count(*) FILTER (WHERE ${activeOrder} AND ${blockedOrder}) AS blocked,
            count(*) FILTER (WHERE status='COMPLETE' AND EXISTS (SELECT 1 FROM order_fulfillment f
                WHERE f.corporation=command_orders.corporation AND f.id=command_orders.id AND f.fulfilled_order)) AS completed,
            count(*) FILTER (WHERE status='COMPLETE' AND NOT EXISTS (SELECT 1 FROM order_fulfillment f
                WHERE f.corporation=command_orders.corporation AND f.id=command_orders.id AND f.fulfilled_order)) AS awaitingReceipt,
            min(due) FILTER (WHERE ${activeOrder} AND due>=?) AS nextDue
            FROM command_orders WHERE corporation=? GROUP BY department,category`).bind(now, corp).all(),
        db.prepare(`SELECT department,kind AS category,count(*) AS pending,
            count(*) FILTER (WHERE waiting OR status='blocked' OR manual IS NOT NULL) AS blockedProposals,
            min(due) FILTER (WHERE due>=?) AS nextDue
            FROM command_proposals WHERE corporation=? GROUP BY department,kind`).bind(now, corp).all(),
        db.prepare("SELECT pilot FROM producer_load WHERE corporation=? AND untilUtc>? AND slots>jobs").bind(corp, now).all()
    ]);
    const available = new Set(people.results.map(row => row.pilot));
    const summaries = new Map(config.map(dept => [dept.id, { id: dept.id, name: dept.name, categories: dept.categories,
        availablePersonnel: dept.members.length ? dept.members.filter(pilot => available.has(pilot)).length : null,
        active: 0, assigned: 0, unassigned: 0, ready: 0, blocked: 0, completed: 0, awaitingReceipt: 0,
        pending: 0, blockedProposals: 0, nextDue: null }]));
    for (const row of [...orders.results, ...proposals.results]) {
        const department = summaries.get(row.department) ?? summaries.get(routeDepartment(config, null, row.category).id);
        for (const key of ["active", "assigned", "unassigned", "ready", "blocked", "completed", "awaitingReceipt", "pending", "blockedProposals"]) {
            department[key] += row[key] ?? 0;
        }
        if (row.nextDue && (department.nextDue === null || row.nextDue < department.nextDue)) department.nextDue = row.nextDue;
    }
    return [...summaries.values()];
}

export async function overview(db, member, now) {
    const corp = member.corporation;
    const [metrics, people, work, depts] = await Promise.all([db.batch([
        db.prepare(`SELECT count(*) FILTER (WHERE status='active') AS active,
            count(*) FILTER (WHERE status='pending_approval') AS pendingApproval,count(*) FILTER (WHERE status='on_hold') AS onHold
            FROM corporate_projects WHERE corporation=?`).bind(corp),
        db.prepare(`SELECT count(*) FILTER (WHERE ${activeOrder}) AS active,count(*) FILTER (WHERE status='REQUESTED') AS pendingApproval,
            count(*) FILTER (WHERE ${readyOrder}) AS ready,
            count(*) FILTER (WHERE ${activeOrder} AND ${blockedOrder}) AS blocked,
            count(*) FILTER (WHERE ${activeOrder} AND due<?) AS overdue FROM command_orders WHERE corporation=?`).bind(now, corp),
        db.prepare("SELECT count(*) AS pending,count(*) FILTER (WHERE status='ready_for_review' AND NOT waiting) AS review FROM command_proposals WHERE corporation=?").bind(corp),
        db.prepare("SELECT count(*) AS registered FROM corporate_blueprints WHERE corporation=? AND archived_at IS NULL").bind(corp),
        db.prepare(`SELECT count(*) FILTER (WHERE project_reserved+order_reserved>0) AS reservedTypes,
            CAST(coalesce(sum(project_reserved),0) AS TEXT) AS projectReserved,CAST(coalesce(sum(order_reserved),0) AS TEXT) AS orderReserved
            FROM stock_balance WHERE corporation=?`).bind(corp),
        db.prepare(`${materialDemand} SELECT count(*) AS uncommittedLines,count(DISTINCT type_id) AS uncommittedTypes
            FROM material_demand WHERE uncommitted>0`).bind(corp)
    ]), capacity(db, member, now), eligibleWork(db, member, now), departmentSummary(db, member, now)]);
    const [projects, orders, proposals, blueprints, stock, materials] = metrics.map(row => row.results[0]);
    const { people: roster, ...aggregate } = people;
    return { asOf: now, member: { name: member.name, manager: member.manager }, projects, orders, proposals, blueprints, stock, materials,
        capacity: { ...aggregate, own: roster.find(row => row.pilot === member.pilot) ?? null }, work, departments: depts };
}

async function projectsSummary(db, member, now, offset, status) {
    const { results } = await db.prepare(`SELECT * FROM corporate_projects WHERE corporation=? AND
        (status=? OR (?='' AND status<>'archived')) ORDER BY CASE status WHEN 'pending_approval' THEN 0 WHEN 'active' THEN 1
            WHEN 'on_hold' THEN 2 WHEN 'approved' THEN 3 WHEN 'completed' THEN 5 ELSE 4 END,updated_at DESC,id LIMIT ? OFFSET ?`)
        .bind(member.corporation, status, status, pageSize + 1, offset).all();
    const projects = results.slice(0, pageSize).map(unpackProject);
    const [reports, readiness] = await Promise.all([commandProjectReports(db, member, projects, now),
        projectReadiness(db, member.corporation, projects.map(row => row.id))]);
    return { items: reports.map(({ id, ...report }) => ({ id, ...report, ...readiness.get(id) })),
        nextOffset: results.length > pageSize ? offset + pageSize : null };
}

export async function financialSummary(db, member, now) {
    managerOnly(member);
    const response = await db.prepare(`SELECT * FROM corporate_projects WHERE corporation=? AND ${reportingProjects}
        ORDER BY updated_at DESC,id LIMIT 41`).bind(member.corporation).all();
    const selected = response.results.slice(0, 40).map(unpackProject);
    const reports = await commandProjectReports(db, member, selected, now);
    const keys = ["approvedBudget", "actualRecorded", "remainingBudget", "approvedUnconverted", "openConverted",
        "uncommittedForecast", "estimatedOutstanding", "budgetVariance", "plannedProfit"];
    const totals = Object.fromEntries(keys.map(key => {
        const amounts = reports.map(row => row.financial[key]).filter(value => value !== null);
        return [key, { amount: amounts.length ? formatDecimal(amounts.reduce((sum, value) => sum + recordedISK(value), 0n)) : null,
            known: amounts.length, total: reports.length }];
    }));
    const atRisk = reports.filter(row => row.financial.overBudget ||
        row.financial.remainingBudget !== null && recordedISK(row.financial.remainingBudget) < 0n);
    return { totals, missingActual: reports.reduce((sum, row) => sum + row.financial.missingActual, 0),
        atRisk: atRisk.map(({ id, name, financial }) => ({ id, name, variance: financial.budgetVariance,
            remaining: financial.remainingBudget, knownExposure: financial.knownExposure })),
        truncated: response.results.length > 40, verifiedWallet: null };
}

async function financeView(db, member, now) {
    managerOnly(member);
    const [summary, legacy] = await Promise.all([financialSummary(db, member, now),
        db.prepare(`SELECT o.actual FROM orders o WHERE o.corporation=? AND o.actual IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.corporation=o.corporation AND t.order_id=o.id)
            ORDER BY json_extract(o.history,'$[#-1].at') DESC,o.id DESC LIMIT 501`).bind(member.corporation).all()]);
    const recorded = legacy.results.slice(0, 500);
    return { ...summary, unlinkedOrders: { count: recorded.length, truncated: legacy.results.length > 500,
        recorded: recorded.length ? formatDecimal(recorded.reduce((total, row) => total + (orderCost(JSON.parse(row.actual)) ?? 0n), 0n)) : null } };
}

export async function productionSummary(db, member, now) {
    const corp = member.corporation;
    const [people, results] = await Promise.all([capacity(db, member, now), db.batch([
        db.prepare(`SELECT activity,count(*) AS jobs,
            count(*) FILTER (WHERE status NOT IN ('COMPLETE','completed','CANCELLED','cancelled') AND NOT committed_blueprint) AS uncommittedBlueprints,
            count(*) FILTER (WHERE status NOT IN ('COMPLETE','completed','CANCELLED','cancelled') AND NOT operational_facility) AS facilityGaps
            FROM command_jobs WHERE corporation=? GROUP BY activity`).bind(corp),
        db.prepare(`SELECT category,count(*) FILTER (WHERE status='APPROVED' AND NOT ${blockedOrder}) AS ready,
            count(*) FILTER (WHERE ${activeOrder} AND assigned) AS assigned,
            count(*) FILTER (WHERE ${activeOrder} AND ${blockedOrder}) AS blocked
            FROM command_orders WHERE corporation=? AND ${inProduction} GROUP BY category`).bind(corp),
        db.prepare(`SELECT id,profile->>'name' AS name,profile->>'operational' AS operational,profile->>'security' AS security
            FROM production_facilities WHERE corporation=? ORDER BY name,id LIMIT 101`).bind(corp),
        db.prepare(`SELECT j.project_id AS projectId,j.task_id AS taskId,j.item,skill.value->>'name' AS skill,skill.value->>'level' AS level
            FROM command_jobs j CROSS JOIN json_each(j.required_skills) skill WHERE j.corporation=? AND skill.value->>'level'>0
              AND j.status NOT IN ('COMPLETE','completed','CANCELLED','cancelled')
              AND NOT EXISTS (SELECT 1 FROM producer_load p CROSS JOIN json_each(p.skills) trained
                  WHERE p.corporation=j.corporation AND p.updated>=? AND p.untilUtc>? AND p.slots>p.jobs
                  AND trained.key=skill.value->>'name' COLLATE NOCASE AND trained.value>=skill.value->>'level')
            GROUP BY projectId,skill,level ORDER BY projectId,skill,level LIMIT 31`)
            .bind(corp, new Date(Date.parse(now) - 30 * 86400000).toISOString(), now)
    ])]);
    const [jobs, orders, facilities, gaps] = results.map(asItems);
    return { ...people, jobs, orders, facilities: facilities.slice(0, 100), skillGaps: member.manager ? gaps.slice(0, 30) : null,
        skillGapsTruncated: member.manager && gaps.length > 30 };
}

export async function commandSection(db, member, url) {
    const now = new Date().toISOString();
    const params = url.searchParams;
    const section = url.pathname.split("/")[3] ?? "";
    if (section === "") return overview(db, member, now);
    if (section === "projects") return projectsSummary(db, member, now, numberParam(params, "offset", 0, 10000),
        select(params.get("status") ?? "", ["", "active", "approved", "pending_approval", "on_hold", "completed", "planning", "draft", "cancelled"], "project status"));
    if (section === "inventory") return inventorySummary(db, member, now, numberParam(params, "offset", 0, 10000));
    if (section === "departments") return { items: await departmentSummary(db, member, now) };
    if (section === "production") return productionSummary(db, member, now);
    if (section === "financial") return financeView(db, member, now);
    if (section === "agenda") return agenda(db, member, now, select(params.get("when") ?? "upcoming", ["upcoming", "overdue", "completed"], "agenda filter"));
    if (section === "activity") return activity(db, member, params);
    if (section === "attention") return attention(db, member, now, financialSummary);
    throw new Problem(404, "Command Center section not found.");
}
