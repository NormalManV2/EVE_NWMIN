import { body, json, Problem } from "./http.js";
import { activityFor, listProjects, projectDetails } from "./project-report.js";
import { categories, findProject, idPattern, managerOnly, priorities, select, statuses, taskCategories, text, uuid, whole } from "./project-store.js";
import { changeTask, importTasks, saveTask } from "./project-tasks.js";
import { applyProjectPlan, createProject, readPlan, recalculateProject, recordExpense, recordNote, transitionProject, updateProject } from "./projects.js";
import { activeAllocationPage, allocationHistory, changeAllocations, previewAllocations } from "./project-allocations.js";
import { convertProposal, generateProposals, proposalHistory, readProposals, reviewProposals } from "./work-proposals.js";
import { canViewProjectFinances, viewProjectFinances, viewFinancialActivity, viewFinancialPlan } from "./financial-access.js";

function positiveParam(value, label, fallback, min = 1) {
    if (value === null) return fallback;
    if (!/^\d+$/.test(value)) throw new Problem(400, `Enter a valid ${label}.`);
    return whole(Number(value), label, min);
}

export async function projectRoutes(request, url, db, member, checkMembership) {
    const [, , , id, section, child] = url.pathname.split("/");
    const params = url.searchParams;
    const method = request.method;
    if (url.pathname === "/api/projects") {
        if (method === "GET") {
            const status = params.has("status") ? select(params.get("status"), ["", ...statuses], "project status") : "";
            const page = await listProjects(db, member, { offset: positiveParam(params.get("offset"), "offset", 0, 0), status });
            return json({ ...page, items: page.items.map(item => viewProjectFinances(item, member)),
                categories, taskCategories, priorities, statuses });
        }
        if (method === "POST") return json(await createProject(db, member, await body(request, 80000), checkMembership), 201);
    }
    if (!idPattern.test(id ?? "") || url.pathname.split("/").length > 6) throw new Problem(404, "Project route not found.");
    const project = await findProject(db, member, id);
    if (method === "GET") {
        const finance = canViewProjectFinances(member, project.manager);
        if (!section) return json({ ...viewProjectFinances(await projectDetails(db, project, member), member),
            viewer: member.pilot, categories, taskCategories, priorities });
        if (section === "allocations" && !child) return json(params.has("after") ?
            await activeAllocationPage(db, project, uuid(params.get("after"), "allocation cursor")) :
            await previewAllocations(db, project));
        if (section === "proposals") {
            if (child === "history") return json((await proposalHistory(db, project,
                params.has("id") ? uuid(params.get("id"), "proposal ID") : null)).map(row => viewFinancialActivity(row, finance)));
            if (!child || idPattern.test(child)) return json(await readProposals(db, project, member, child));
        }
        if (section === "allocations" && child === "history") return json(await allocationHistory(db, project,
            positiveParam(params.get("before"), "allocation history cursor", Number.MAX_SAFE_INTEGER)));
        if (section === "plans" && child) return json(viewFinancialPlan(await readPlan(db, project, positiveParam(child, "plan revision")), finance));
        if (section === "activity" && !child) {
            const page = await activityFor(db, project, positiveParam(params.get("before"), "history cursor", Number.MAX_SAFE_INTEGER),
                params.has("taskId") ? uuid(params.get("taskId"), "task ID") : null);
            return json({ ...page, items: page.items.map(row => viewFinancialActivity(row, finance)).filter(Boolean) });
        }
        if (section === "orders" && !child) {
            managerOnly(member);
            const q = text(params.get("q") ?? "", "an order search", 100).toLowerCase();
            const { results } = await db.prepare(`SELECT o.id,o.item,o.quantity,o.status,o.due,coalesce(o.plan->>'kind','Manufacturing') AS kind
                FROM orders o WHERE o.corporation=? AND o.status<>'CANCELLED' AND (instr(lower(o.item),?)>0 OR o.id=?)
                AND NOT EXISTS (SELECT 1 FROM project_tasks t WHERE t.corporation=o.corporation AND t.order_id=o.id)
                ORDER BY (o.status='COMPLETE'),o.due,o.id LIMIT 30`).bind(member.corporation, q, q).all();
            return json(results);
        }
    }
    if (method === "POST") {
        const input = await body(request, 80000);
        if (section === "allocations" && !child) return json(await changeAllocations(db, project, member, input));
        if (section === "proposals" && (!child || idPattern.test(child))) {
            if (!child && input.operation === "generate") return json(await generateProposals(db, project, member, input));
            if (child && input.operation === "convert") return json(await convertProposal(db, project, member, input, child));
            return json(await reviewProposals(db, project, member, input, child));
        }
        if (!section) return json(await updateProject(db, project, member, input, checkMembership));
        if (section === "status" && !child) return json(await transitionProject(db, project, member, input));
        if (section === "notes" && !child) return json(await recordNote(db, project, member, input));
        if (section === "expenses" && !child) return json(await recordExpense(db, project, member, input));
        if (section === "plans" && child === "recalculate") return json(await recalculateProject(db, project, member, input), 201);
        if (section === "plans" && child === "apply") return json(await applyProjectPlan(db, project, member, input));
        if (section === "tasks" && child === "import") return json(await importTasks(db, project, member, input));
        if (section === "tasks" && (!child || idPattern.test(child))) return json(child && input.operation !== undefined ?
            await changeTask(db, project, member, child, input) : await saveTask(db, project, member, input, child, checkMembership), child ? 200 : 201);
    }
    throw new Problem(404, "Project route not found.");
}
