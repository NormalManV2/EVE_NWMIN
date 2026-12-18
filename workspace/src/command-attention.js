import { materialDemand, portfolioMaterials } from "./command-resources.js";

const labels = {
    overdue_order: ["critical", "Work order overdue", "orders"], project_deadline: ["warning", "Project deadline within seven days", "Overview"],
    overdue_project: ["critical", "Project deadline passed", "Overview"], project_approval: ["review", "Project awaiting approval", "Overview"],
    proposal_approval: ["review", "Work proposals awaiting review", "Coordination"],
    prerequisites: ["warning", "Task prerequisites incomplete", "Dependencies"], manual: ["review", "Manual sourcing or reconciliation required", "Coordination"],
    material_shortage: ["critical", "Uncommitted demand exceeds current stock", "Allocations"],
    unresolved_stock: ["warning", "Stock name needs catalog reconciliation", "Allocations"],
    blueprint_missing: ["warning", "Blueprint coverage missing", "Allocations"], blueprint_exhausted: ["warning", "Blueprint copies have no remaining runs", "Allocations"],
    allocation_conflict: ["warning", "Recorded blueprint capacity cannot cover the job", "Allocations"],
    facility_gap: ["warning", "No operational facility matches the saved job", "Production plan"],
    producer_gap: ["warning", "No reported producer slots available", "Producers"],
    budget: ["critical", "Project budget at risk", "Budget and costs"],
    stock_receipt: ["review", "Downstream material is still unavailable", "Stock"],
    custody_pending: ["review", "Output awaiting custody confirmation", "Orders"],
    custody_partial: ["warning", "Partially received output", "Orders"],
    custody_disputed: ["warning", "Output discrepancy recorded", "Orders"]
};
const ranks = { critical: 0, warning: 1, review: 2 };

export async function attention(db, member, now, financialSummary) {
    const corp = member.corporation;
    const horizon = new Date(Date.parse(now) + 7 * 86400000).toISOString();
    const query = (sql, ...values) => db.prepare(sql).bind(...values);
    const report = [
        query(`SELECT 'overdue_order' AS code,id AS orderId,project_id AS projectId,item AS subject,due
            FROM command_orders WHERE corporation=? AND status NOT IN ('COMPLETE','CANCELLED') AND due<?
            ORDER BY due,id LIMIT 36`, corp, now),
        query(`SELECT CASE WHEN profile->>'due'<? THEN 'overdue_project' ELSE 'project_deadline' END AS code,id AS projectId,
            profile->>'name' AS subject,profile->>'due' AS due FROM corporate_projects
            WHERE corporation=? AND status NOT IN ('completed','cancelled','archived') AND profile->>'due'<=?
            ORDER BY due,projectId LIMIT 36`, now, corp, horizon),
        query(`SELECT 'prerequisites' AS code,t.project_id AS projectId,t.id AS taskId,t.details->>'title' AS subject,t.details->>'due' AS due
            FROM project_tasks t JOIN corporate_projects p ON p.corporation=t.corporation AND p.id=t.project_id
            LEFT JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
            WHERE t.corporation=? AND p.status IN ('approved','active','on_hold')
            AND coalesce(o.status,t.status) NOT IN ('COMPLETE','completed','CANCELLED','cancelled')
            AND EXISTS (SELECT 1 FROM json_each(t.details,'$.dependencies') dep
                LEFT JOIN project_tasks r ON r.corporation=t.corporation AND r.project_id=t.project_id AND r.id=dep.value
                LEFT JOIN order_fulfillment linked ON linked.corporation=r.corporation AND linked.id=r.order_id
                WHERE CASE WHEN linked.id IS NULL THEN coalesce(r.status,'missing')<>'completed' ELSE NOT linked.fulfilled_order END)
            ORDER BY due IS NULL,due,projectId,taskId LIMIT 36`, corp),
        query(`${portfolioMaterials}
            SELECT CASE WHEN resolved THEN 'material_shortage' ELSE 'unresolved_stock' END AS code,typeId,
                coalesce(name,'Type '||typeId) AS subject,CAST(shortage AS TEXT) AS shortage,projects
            FROM totals WHERE shortage>0 OR NOT resolved ORDER BY shortage IS NULL,shortage DESC,typeId LIMIT 36`, corp),
        query(`WITH required AS (
                SELECT project_id,blueprint_type,min(task_id) AS taskId,min(item) AS subject,max(runs) AS runs,
                    max(activity='reaction') AS reaction FROM command_jobs WHERE corporation=?
                    AND status NOT IN ('COMPLETE','completed','CANCELLED','cancelled') AND NOT committed_blueprint GROUP BY project_id,blueprint_type),
            capacity AS (SELECT blueprint_type_id,count(*) AS records,count(*) FILTER (WHERE kind='original') AS originals,
                    max(available_capacity) FILTER (WHERE kind='original') AS free_original,
                    max(available_capacity) FILTER (WHERE kind='copy') AS free_copy,
                    max(remaining_capacity) FILTER (WHERE kind='copy') AS copy_runs
                FROM blueprint_capacity WHERE corporation=? AND archived_at IS NULL GROUP BY blueprint_type_id)
            SELECT CASE WHEN records IS NULL OR reaction AND originals=0 THEN 'blueprint_missing'
                    WHEN originals=0 AND copy_runs=0 THEN 'blueprint_exhausted' ELSE 'allocation_conflict' END AS code,
                project_id AS projectId,blueprint_type AS typeId,taskId,coalesce(subject,'Type '||blueprint_type) AS subject
            FROM required LEFT JOIN capacity ON blueprint_type_id=blueprint_type
            WHERE coalesce(free_original,0)=0 AND (reaction OR coalesce(free_copy,0)<required.runs)
            ORDER BY projectId,typeId LIMIT 36`, corp, corp),
        query(`SELECT 'facility_gap' AS code,project_id AS projectId,min(task_id) AS taskId,activity AS subject,count(*) AS jobs
            FROM command_jobs WHERE corporation=? AND NOT operational_facility AND status NOT IN ('COMPLETE','completed','CANCELLED','cancelled')
            GROUP BY project_id,activity ORDER BY projectId,activity LIMIT 36`, corp),
        query(`SELECT 'manual' AS code,project_id AS projectId,task_id AS taskId,id AS proposalId,item AS subject,due,
            CASE WHEN ? THEN manual END AS detail FROM command_proposals WHERE corporation=? AND manual IS NOT NULL
            ORDER BY due IS NULL,due,projectId,proposalId LIMIT 36`, Number(member.manager), corp),
        query(`SELECT CASE WHEN f.disputed>0 THEN 'custody_disputed'
                WHEN f.received>0 THEN 'custody_partial' ELSE 'custody_pending' END AS code,
                o.id AS orderId,o.project_id AS projectId,o.task_id AS taskId,o.item AS subject,
                CASE WHEN o.project_status IN ('active','on_hold') AND NOT f.fulfilled_order AND o.status='COMPLETE'
                    THEN 'This project has a closed order with outstanding custody evidence.' END AS detail
            FROM order_custody_context o JOIN order_fulfillment f ON f.corporation=o.corporation AND f.id=o.id
            WHERE o.corporation=? AND (f.disputed>0
                OR (NOT f.custody_confirmed AND (f.received>0 OR o.physical_stage IN ('READY','TRANSIT','DELIVERED','COMPLETE'))))
            ORDER BY f.disputed DESC,f.received DESC,o.id LIMIT 36`, corp),
        query(`${materialDemand} SELECT 'stock_receipt' AS code,r.project_id AS projectId,r.type_id AS typeId,r.name AS subject
            FROM material_demand r WHERE r.resolved AND r.uncommitted>0
            AND r.uncommitted>coalesce((SELECT sum(s.available) FROM stock_balance s WHERE s.corporation=r.corporation
                AND lower(trim(s.item))=r.name_key),0)
            AND EXISTS (SELECT 1 FROM project_tasks t LEFT JOIN orders o ON o.corporation=t.corporation AND o.id=t.order_id
                WHERE t.corporation=r.corporation AND t.project_id=r.project_id AND t.details->>'category' IN ('manufacturing','reaction')
                AND (t.details->>'typeId'=r.type_id OR EXISTS (SELECT 1 FROM json_each(t.details,'$.outputs') x WHERE x.value->>'typeId'=r.type_id))
                AND coalesce(o.status,t.status) IN ('COMPLETE','completed'))
            ORDER BY projectId,typeId LIMIT 36`, corp),
        query(`SELECT 'producer_gap' AS code,'Reported capacity' AS subject,count(*) AS jobs FROM command_jobs WHERE corporation=?
            AND status NOT IN ('COMPLETE','completed','CANCELLED','cancelled','PRODUCTION','BATCHES','READY','TRANSIT','DELIVERED')
            AND NOT EXISTS (SELECT 1 FROM producer_load WHERE corporation=? AND untilUtc>? AND slots>jobs)
            HAVING count(*)>0`, corp, corp, now)
    ];
    if (member.manager) report.push(
        query(`SELECT 'project_approval' AS code,id AS projectId,profile->>'name' AS subject,profile->>'due' AS due FROM corporate_projects
            WHERE corporation=? AND status='pending_approval' ORDER BY due IS NULL,due,id LIMIT 36`, corp),
        query(`SELECT 'proposal_approval' AS code,q.project_id AS projectId,p.profile->>'name' AS subject,count(*) AS proposals,min(q.due) AS due
            FROM command_proposals q JOIN corporate_projects p ON p.corporation=q.corporation AND p.id=q.project_id AND p.status IN ('approved','active')
            WHERE q.corporation=? AND q.status='ready_for_review' AND NOT q.waiting GROUP BY q.project_id ORDER BY due IS NULL,due,q.project_id LIMIT 36`, corp)
    );
    const [results, budget] = await Promise.all([db.batch(report), member.manager ?
        financialSummary(db, member, now).catch(() => null) : null]);
    const rows = results.flatMap(result => result.results);
    for (const item of budget?.atRisk ?? []) rows.push({ code: "budget", projectId: item.id, subject: item.name, variance: item.variance });
    const alerts = new Map();
    for (const row of rows) {
        const [severity, title, view] = labels[row.code];
        const id = [row.code, row.projectId, row.orderId, row.typeId, row.proposalId ?? (row.code === "prerequisites" ? row.taskId : row.subject)].join("/");
        const detail = row.code === "stock_receipt" ?
            "Recorded free stock does not cover the uncommitted requirement. Review receipts and existing reservations." :
            row.detail ?? null;
        alerts.set(id, { ...row, id, severity, title, view, detail });
    }
    const ordered = [...alerts.values()].sort((a, b) => ranks[a.severity] - ranks[b.severity] ||
        (a.due ?? "~").localeCompare(b.due ?? "~") || a.id.localeCompare(b.id));
    const byKind = new Map();
    const visible = ordered.filter(row => {
        const count = byKind.get(row.code) ?? 0;
        byKind.set(row.code, count + 1);
        return count < 8;
    });
    return { items: visible.slice(0, 35), truncated: ordered.length !== Math.min(visible.length, 35) ||
        results.some(result => result.results.length === 36),
        budgetCoverage: !member.manager ? "restricted" : !budget ? "unavailable" : budget.truncated ? "partial" : "available" };
}
