import { jobTypes, orderKinds } from "./job-types.js";

const byId = id => document.getElementById(id);
const projectQuery = new URLSearchParams(location.search);
const projectId = projectQuery.get("id");
const feedback = byId("projectFeedback");
const dialog = byId("projectEditor");
const dialogForm = byId("projectEditorForm");
const panels = [...document.querySelectorAll("[data-project-view]")];
const money = amount => amount == null ? "Unavailable" : `${amount} ISK`;
const qty = amount => amount == null ? "Unavailable" : amount.toLocaleString();
const time = seconds => seconds == null ? "Unavailable" : `${qty(seconds)} s`;
const label = value => ({ fleet_doctrine: "Fleet doctrine preparation", reaction: "Reactions", planetary: "Planetary production",
    administrative: "Administrative work", general_operations: "General corporate operations" }[value] ??
    String(value ?? "").replaceAll("_", " ").replace(/^./, initial => initial.toUpperCase()));
const timestamp = value => value ? value.replace("T", " ").slice(0, 16) + " UTC" : "Not set";
const planning = state => ["draft", "planning"].includes(state);
const open = state => !["completed", "cancelled", "archived"].includes(state);
let data;
let options;
let currentView = panels.some(panel => panel.dataset.projectView === projectQuery.get("tab")) ? projectQuery.get("tab") : "Overview";
const target = projectQuery.get("target");
let pageOffset;
let pageRequest = 0;

function node(tag, value) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    return element;
}

function button(title, action) {
    const element = node("button", title);
    element.type = "button";
    element.onclick = async () => {
        try { await action(); }
        catch (error) { feedback.textContent = error.message; }
    };
    return element;
}

function link(title, href) { const element = node("a", title); element.href = href; return element; }

async function api(suffix = "", input) {
    const response = await fetch(`/api/projects${suffix}`, input === undefined ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    return payload;
}

function table(headers, rows, empty = "No records.") {
    if (!rows.length) return node("p", empty);
    const wrap = node("div");
    wrap.className = "table-scroll";
    const grid = node("table");
    const head = grid.createTHead().insertRow();
    for (const title of headers) {
        const cell = node("th", title);
        cell.scope = "col";
        head.append(cell);
    }
    const body = grid.createTBody();
    for (const values of rows) {
        const row = body.insertRow();
        for (const value of values) {
            const cell = row.insertCell();
            if (value instanceof Node) cell.append(value);
            else cell.textContent = value ?? "—";
        }
    }
    wrap.append(grid);
    return wrap;
}

function paragraphs(values) {
    const list = node("ul");
    list.append(...values.map(value => node("li", value)));
    return list;
}

function percent(value) { return value == null ? "Unavailable" : `${value}%`; }
function choices(values) { return values.map(value => [value, label(value)]); }
function field(name, title, value = "", type = "text", attributes = {}) { return { name, title, value, type, ...attributes }; }

function editor(title, fields, save, submitTitle = "Save") {
    const controls = byId("projectFields");
    controls.replaceChildren();
    byId("projectEditorTitle").textContent = title;
    const submit = byId("projectEditorSubmit");
    submit.textContent = submitTitle;
    byId("projectEditorFeedback").textContent = "";
    for (const descriptor of fields) {
        const { name, title: caption, value, type, values, maxLength, required, min, multiple } = descriptor;
        const holder = node("label", caption);
        const control = node(type === "select" || type === "textarea" ? type : "input");
        control.name = name;
        if (type === "select") {
            control.multiple = multiple ?? false;
            for (const [key, description] of values) {
                const selected = multiple ? (value ?? []).includes(key) : value === key;
                control.append(new Option(description, key, selected, selected));
            }
        } else if (type === "checkbox") {
            control.type = "checkbox";
            control.checked = Boolean(value);
        } else {
            if (type !== "textarea") control.type = type;
            control.value = value ?? "";
            if (maxLength) control.maxLength = maxLength;
            if (min !== undefined) control.min = min;
            if (type === "textarea") control.rows = 3;
        }
        control.required = required ?? false;
        holder.append(control);
        controls.append(holder);
    }
    if (!dialog.open) dialog.showModal();
    dialogForm.onsubmit = async event => {
        event.preventDefault();
        submit.disabled = true;
        try {
            const input = Object.fromEntries(fields.map(({ name, type, multiple }) => {
                const control = dialogForm.elements[name];
                return [name, multiple ? [...control.selectedOptions].map(option => option.value) :
                    type === "checkbox" ? control.checked : control.value.trim()];
            }));
            await save(input);
            dialog.close();
        } catch (error) { byId("projectEditorFeedback").textContent = error.message; }
        finally { submit.disabled = false; }
    };
}
byId("closeProjectEditor").onclick = () => dialog.close();

const dateInput = value => value?.slice(0, 16) ?? "";
const utc = value => value ? new Date(value + "Z").toISOString() : null;
const ids = value => value.split(/[\s,]+/).filter(Boolean).map(Number);
const quantityLines = rows => rows?.map(row => `${row.typeId}, ${row.quantity}`).join("\n") ?? "";
function quantities(value) {
    return value.split(/\r?\n/).filter(line => line.trim()).map(line => {
        if (!/^\s*\d+\s*,\s*\d+\s*$/.test(line)) throw new Error("Enter each item as its type ID, followed by a comma and quantity.");
        const [typeId, quantity] = line.split(",").map(Number);
        return { typeId, quantity };
    });
}

function editProject(project) {
    const fields = [field("name", "Project name", project?.name, "text", { required: true, maxLength: 120 }),
        field("description", "Description", project?.description, "textarea", { maxLength: 3000 }),
        field("category", "Category", project?.category ?? "general_operations", "select", { values: choices(options.categories) }),
        field("priority", "Priority", project?.priority ?? "normal", "select", { values: choices(options.priorities) }),
        field("due", "Target completion (UTC)", dateInput(project?.due), "datetime-local"),
        field("participants", "Participating EVE character IDs (space-separated)", project?.participants.join(" ")),
        field("estimatedBudget", "Estimated budget (ISK)", project?.financial?.revisedEstimate), field("notes", "Project notes", project?.notes, "textarea", { maxLength: 4000 })];
    if (options.canManage) fields.push(field("manager", "Project manager EVE character ID (optional)", project?.manager.id, "number", { min: 1 }));
    if (!project?.plan) fields.push(field("targets", "Targets (type ID, quantity per line)", quantityLines(project?.targets), "textarea"),
        field("resources", "Resource requirements (type ID, quantity per line)", quantityLines(project?.resources?.items.map(row => ({ typeId: row.typeId, quantity: row.required }))), "textarea"));
    editor(project ? "Edit project scope" : "Create corporate project", fields, async input => {
        const payload = { ...input, due: utc(input.due), participants: ids(input.participants), manager: input.manager ? Number(input.manager) : undefined };
        if (input.targets !== undefined) Object.assign(payload, { targets: quantities(input.targets), resources: quantities(input.resources) });
        if (project) await mutate("", payload);
        else {
            const created = await api("", payload);
            location.href = `/projects.html?id=${created.id}`;
        }
    });
}

async function overview(append = false) {
    const version = ++pageRequest;
    const filter = byId("projectFilter");
    const result = await api(`?${new URLSearchParams({ offset: append ? pageOffset : 0, status: filter.value })}`);
    if (version !== pageRequest) return;
    options = result;
    if (!filter.options.length) filter.append(new Option("All unarchived", ""), ...result.statuses.map(value => new Option(label(value), value)));
    const rows = result.items.map(project => [link(project.name, `/projects.html?id=${project.id}`), label(project.category), label(project.status),
        project.manager.name, label(project.priority), percent(project.progress.overall.percent), percent(project.financial?.utilizationPercent),
        timestamp(project.due), `${project.progress.blocked} blocked · ${project.progress.overdue} overdue`]);
    const grid = table(["Project", "Category", "Status", "Manager", "Priority", "Progress", "Budget used", "Target UTC", "Blockers"], rows, "No projects match this status.");
    if (append) byId("projectRows").append(grid);
    else byId("projectRows").replaceChildren(grid);
    pageOffset = result.nextOffset;
    byId("moreProjects").hidden = pageOffset === null;
    byId("projectIndex").hidden = false;
}

function view(name) {
    currentView = name;
    for (const panel of panels) panel.hidden = panel.dataset.projectView !== name;
    for (const control of byId("projectViews").children) control.setAttribute("aria-pressed", String(control.textContent === name));
    if (name === "Allocations" && data) void allocationsPanel().catch(error => { feedback.textContent = error.message; });
    if (name === "Coordination" && data) void coordinationPanel().catch(error => { feedback.textContent = error.message; });
}

async function loadProject() {
    data = await api(`/${projectId}`);
    options = data;
    draw();
}

async function mutate(path, input) {
    await api(`/${projectId}${path}`, { ...input, revision: data.revision });
    await loadProject();
    feedback.textContent = "Project updated.";
}

function transition(status) {
    const fields = [field("reason", "Transition note", "", "textarea", { maxLength: 2000 })];
    if (status === "approved") fields.unshift(field("approvedBudget", "Approved budget (ISK)", data.financial.revisedEstimate, "text", { required: true }));
    const confirmTarget = status === "completed" && (data.planRevision !== null || data.tasks.some(task => task.order && !task.order.custody.complete));
    if (confirmTarget) fields.unshift(
        field("method", "Approved target", "stock", "select", { values: [["stock", "Verified available in stock"], ["waiver", "Approved exception"]] }),
        field("reference", "Stock verification or exception reference", "", "textarea", { required: data.planRevision !== null, maxLength: 2000 }));
    editor(`${label(status)} project`, fields, ({ method, reference, ...input }) => mutate("/status", { ...input, status,
        planRevision: data.planRevision, ...(confirmTarget ? { completion: { method, reference } } : {}) }), "Confirm");
}

function describePlan(plan) {
    const snapshot = plan.snapshot;
    const box = node("div");
    box.append(node("h3", `Revision ${plan.version} · ${snapshot.target.name} × ${qty(snapshot.target.quantity)}`),
        node("p", `SDE release ${plan.release} · ${snapshot.jobs.length} proposed jobs · estimate ${money(plan.estimate)}`),
        table(["Blueprint", "Activity", "Runs", "Uncovered"], snapshot.production.map(row =>
            [row.blueprintName ?? row.blueprintTypeId, label(row.activity), qty(row.runs), qty(row.blueprint.uncoveredRuns)])),
        paragraphs([...snapshot.warnings.map(warning => warning.message), ...Object.values(snapshot.assumptions).filter(value => typeof value === "string")]));
    return box;
}

function planPanel() {
    const panel = byId("projectPlan");
    panel.replaceChildren(node("h2", "Production plan"));
    if (data.plan) panel.append(describePlan(data.plan));
    else panel.append(node("p", "No selected industrial plan. Manual scope and requirements remain available."));
    if (data.canEdit && open(data.status)) panel.append(button("Calculate candidate", () => editor("Recalculate production requirements",
        [field("quantity", "New target quantity (optional)", data.plan?.snapshot.target.quantity, "number", { min: 1 }),
            field("parameters", "Replacement Production Planner inputs (JSON, optional for an existing plan)", "", "textarea")],
        input => mutate("/plans/recalculate", { quantity: input.quantity ? Number(input.quantity) : undefined,
            plan: input.parameters ? JSON.parse(input.parameters) : undefined }), "Calculate")));
    if (data.candidate) {
        const { version, comparison } = data.candidate;
        panel.append(node("h3", `Candidate revision ${version}`), node("p", `Estimate ${money(comparison.before.cost)} → ${money(comparison.after.cost)} · ` +
            `scheduled duration ${time(comparison.before.projectedSeconds)} → ${time(comparison.after.projectedSeconds)}`),
        table(["Material", "Required before", "Required after", "Shortage before", "Shortage after"], comparison.resources.map(row =>
            [row.name ?? row.typeId, qty(row.before.required), qty(row.after.required), qty(row.before.shortage), qty(row.after.shortage)])),
        table(["Changed job", "Runs before / after", "Blueprint before / after", "Facility before / after", "Eligible producers before / after"],
            comparison.jobs.map(row => [row.id, `${row.before?.runs ?? "—"} / ${row.after?.runs ?? "—"}`,
                `${row.before?.blueprint ?? "—"} / ${row.after?.blueprint ?? "—"}`, `${row.before?.facility ?? "—"} / ${row.after?.facility ?? "—"}`,
                `${row.before?.eligibleProducers ?? "—"} / ${row.after?.eligibleProducers ?? "—"}`])));
        if (comparison.jobs.length) {
            const detail = node("details");
            detail.append(node("summary", "Full job and capacity changes"), node("pre", JSON.stringify(comparison.jobs, null, 2)));
            panel.append(detail);
        }
        if (data.canEdit && planning(data.status)) panel.append(button("Apply reviewed candidate", () => editor("Select candidate for approval",
            [field("reason", "Review note", "", "textarea")], input => mutate("/plans/apply", { planRevision: version, ...input }), "Apply candidate")));
    }
    const history = node("div");
    history.append(...data.versions.map(({ version }) => button(`View revision ${version}`, async () => {
        byId("historicalPlan").replaceChildren(describePlan(await api(`/${projectId}/plans/${version}`)));
    })));
    const displayed = node("div"); displayed.id = "historicalPlan";
    panel.append(history, displayed);
}

function taskEditor(task) {
    const taskChoices = data.tasks.filter(row => row.id !== task?.id).map(row => [row.id, row.title]);
    const administrativeFields = [field("title", "Task title", task?.title, "text", { required: true, maxLength: 160 }),
        field("assignee", "Assignee character ID (optional)", task?.assignee, "number", { min: 1 }),
        field("department", "Department or functional group", task?.department),
        field("priority", "Priority", task?.priority ?? data.priority, "select", { values: choices(data.priorities) }),
        field("due", "Deadline (UTC)", dateInput(task?.due), "datetime-local"),
        field("parentId", "Parent task", task?.parentId ?? "", "select", { values: [["", "None"], ...taskChoices] })];
    const scopeFields = [
        field("category", "Category", task?.category ?? "administrative", "select", { values: choices(data.taskCategories) }),
        field("typeId", "Item type ID (optional)", task?.typeId, "number", { min: 1 }),
        field("quantity", "Required quantity", task?.quantity ?? 1, "number", { min: 1, required: true }),
        field("estimate", "Estimated task cost (ISK)", task?.estimate),
        field("durationSeconds", "Estimated duration (seconds)", task?.durationSeconds, "number", { min: 0 }),
        field("dependencies", "Required prerequisites", task?.dependencies ?? [], "select", { values: taskChoices, multiple: true }),
        field("creditsResource", "Fulfills a distinct resource requirement", task?.creditsResource ?? false, "checkbox")];
    editor(task?.sourceJob ? "Edit imported task details" : task ? "Edit task scope" : "Create task draft",
        task?.sourceJob ? administrativeFields : [...administrativeFields, ...scopeFields],
        input => mutate(`/tasks${task ? `/${task.id}` : ""}`, { ...input,
            assignee: input.assignee ? Number(input.assignee) : null, due: utc(input.due), parentId: input.parentId || null,
            ...(!task?.sourceJob ? { typeId: input.typeId ? Number(input.typeId) : null, quantity: Number(input.quantity),
                durationSeconds: input.durationSeconds ? Number(input.durationSeconds) : null } : {}) }));
}

async function linkOrder(task) {
    const orders = await api(`/${projectId}/orders?${new URLSearchParams({ q: task.item ?? "" })}`);
    const expected = orderKinds[task.category];
    const choices = orders.filter(order => order.quantity === task.quantity && order.kind === expected && order.item.toLowerCase() === task.item?.toLowerCase());
    if (!choices.length) throw new Error("No unlinked work order matches this task's item, activity, and quantity.");
    editor("Link an existing work order", [field("orderId", "Unlinked work order", choices[0].id, "select", { values: choices.map(order =>
        [order.id, `${order.item} × ${order.quantity} · ${label(order.status.toLowerCase())} · ${timestamp(order.due)}`]) })],
    input => mutate(`/tasks/${task.id}`, { ...input, operation: "link_order" }), "Link order");
}

function tasksPanel() {
    const panel = byId("projectTasks");
    panel.replaceChildren(node("h2", "Work breakdown"));
    if (data.canEdit && planning(data.status)) {
        panel.append(button("New task", () => taskEditor()));
        if (data.plan?.snapshot.jobs.length && !data.tasks.some(task => task.planRevision === data.planRevision)) {
            panel.append(button("Import proposed job drafts", () => mutate("/tasks/import", {})));
        }
    }
    panel.append(table(["Task", "Activity", "Status", "Production", "Fulfilled", "Assignee", "Deadline", "Actions"], data.tasks.map(task => {
        const actions = node("div"); actions.className = "bar";
        if (data.canEdit && planning(data.status) && !task.order && ["draft", "ready"].includes(task.status)) actions.append(button("Edit", () => taskEditor(task)));
        if (data.canEdit && planning(data.status) && open(task.status) && task.planRevision !== null && (task.reviewedPlanRevision ?? task.planRevision) !== data.planRevision) {
            actions.append(button("Carry forward", () => editor("Review existing task against the selected plan",
                [field("reason", "Why is this task still required?", "", "textarea", { required: true })],
                input => mutate(`/tasks/${task.id}`, { ...input, operation: "carry_forward" }))));
        }
        if (data.canManage && data.status === "active" && !task.order && !task.sourceJob && Object.hasOwn(orderKinds, task.category) &&
            ["draft", "ready"].includes(task.status) && !task.blockers.length && task.typeId) actions.append(button("Link order", () => linkOrder(task)));
        if (!task.order && open(task.status) && (data.canEdit || data.viewer === task.assignee) && (data.status === "active" || planning(data.status) && data.canEdit)) {
            const next = data.status !== "active" || task.blockers.length ? [] : { draft: ["ready"], ready: ["in_progress", "completed"], in_progress: ["in_progress", "completed"] }[task.status] ?? [];
            if (data.canEdit && task.status !== "in_progress" && !task.completedQuantity) next.push("cancelled");
            if (next.length) actions.append(button("Record progress", () => editor("Record task progress", [
                field("status", "Status", next[0], "select", { values: choices(next) }),
                field("completedQuantity", `Completed out of ${task.quantity}`, task.completedQuantity, "number", { min: task.completedQuantity }),
                field("note", "Progress note", "", "textarea")], input => mutate(`/tasks/${task.id}`, {
                ...input, operation: "progress", completedQuantity: Number(input.completedQuantity) }))));
        }
        if (data.canManage && data.status !== "archived" && !task.order) actions.append(button("Actual cost", () => editor("Record actual task cost",
            [field("actualCost", "Actual cost (ISK)", task.actualCost)], input => mutate(`/tasks/${task.id}`, { ...input, operation: "cost" }))));
        actions.append(button("History", async () => {
            const activity = await api(`/${projectId}/activity?taskId=${task.id}`);
            historyPanel(task, activity);
            view("Activity");
        }));
        const title = node("div"); title.append(node("strong", task.title), node("div", `${label(task.priority)}${task.department ? ` · ${task.department}` : ""}`));
        const blocker = task.industrial?.assignment?.blockers[0]?.message ??
            (task.industrial && !task.industrial.blueprintReady ? "A compatible job blueprint hold is required." : null);
        if (blocker) title.append(node("div", blocker));
        title.id = `task-${task.id}`;
        if (target === task.id) title.classList.add("command-destination");
        const production = task.order && ["manufacturing", "reaction"].includes(task.category) ?
            `${qty(task.completedQuantity)} / ${qty(task.quantity)}` : "—";
        return [title, label(task.category), label(task.progressStatus), production, `${qty(task.fulfillmentQuantity)} / ${qty(task.quantity)}`, task.order?.assignedTo ?? task.assignee,
            timestamp(task.order?.due ?? task.due), actions];
    }), "No tasks. Add tasks or import proposed jobs during planning."));
}

function costsPanel() {
    const costs = data.financial;
    const panel = byId("projectCosts");
    if (!costs) {
        panel.replaceChildren(node("h2", "Budget and costs"), node("p", "Project finances are available to the project manager and corporation managers."));
        return;
    }
    panel.replaceChildren(node("h2", "Budget and costs"), table(["Measure", "ISK"], [["Original estimated budget", costs.originalEstimate],
        ["Revised estimated budget", costs.revisedEstimate], ["Approved budget", costs.approvedBudget], ["Manual recorded", costs.manualRecorded],
        ["Recorded on work orders", costs.workOrderRecorded], ["Total recorded", costs.actualRecorded], ["Budget less actuals", costs.remainingBudget],
        ["Approved proposals awaiting conversion", costs.approvedUnconverted], ["Open work order commitments", costs.openConverted],
        ["Uncommitted forecast", costs.uncommittedForecast], ["Budget less actuals and commitments", costs.uncommittedBudget],
        ["Known expenditure and forecast", costs.knownExposure], ["Projected total", costs.projectedTotal],
        [`Estimated outstanding (${costs.outstandingBasis})`, costs.estimatedOutstanding], ["Forecast variance (positive is over budget)", costs.budgetVariance],
        ["Estimated project value", costs.estimatedProjectValue], ["Planned profit", costs.plannedProfit], ["Projected profit", costs.projectedProfit]]
        .map(([caption, amount]) => [caption, money(amount)])), node("p", `${costs.missingActual} terminal tasks lack recorded costs. ${costs.unknownCommitments} commitments have unknown costs. Expenditures are workspace records.`),
    table(["Task category", "Actual cost"], costs.breakdown.map(row => [label(row.category), money(row.amount)])));
    if (costs.overBudget) panel.append(node("p", "Known expenditure and forecast are above the approved budget."));
    if (!data.approval && data.lastApproval) panel.append(node("p", `Previous approval · ${money(data.lastApproval.budget)} · ${data.lastApproval.name} · ${timestamp(data.lastApproval.at)}`));
    if (data.canManage && data.status !== "archived") panel.append(button("Record project expense", () => editor("Record a separate project expense",
        [field("description", "Expense description", "", "text", { required: true }), field("amount", "Amount (ISK)", "", "text", { required: true }),
            field("category", "Category", "administrative", "select", { values: choices(data.taskCategories) })], input => mutate("/expenses", input))));
    panel.append(table(["Expense", "Amount", "Recorded UTC", "Status"], data.expenses.map(row => [row.description, money(row.amount),
        timestamp(row.recorded_at), row.voided_at ? "Voided" : data.canManage && data.status !== "archived" ? button("Void expense", () =>
            editor("Void recorded expense", [field("reason", "Correction reason", "", "textarea", { required: true })],
                input => mutate("/expenses", { ...input, voidId: row.id }), "Void")) : "Recorded"])));
}

function historyPanel(task = null, initial = data.activity) {
    const panel = byId("projectActivity");
    panel.replaceChildren(node("h2", "Activity history"));
    if (task) panel.append(node("h3", task.title), button("Show all project activity", () => historyPanel()));
    if (!task && open(data.status) && (data.canEdit || data.participants.includes(data.viewer))) panel.append(button("Add progress note", () => editor("Add project note",
        [field("note", "Note", "", "textarea", { required: true, maxLength: 4000 })], input => mutate("/notes", input))));
    function add(page) {
        panel.append(table(["Time UTC", "Member", "Action", "Details"], page.items.map(row => {
            const detail = node("details"); detail.append(node("summary", row.data.note ?? row.data.reason ?? "View recorded details"),
                node("pre", JSON.stringify(row.data, null, 2)));
            return [timestamp(row.at), row.name, label(row.kind), detail];
        })));
        if (page.nextBefore) {
            const more = button("Earlier activity", async () => {
                const older = await api(`/${projectId}/activity?${new URLSearchParams({ before: page.nextBefore, ...(task ? { taskId: task.id } : {}) })}`);
                more.remove(); add(older);
            });
            panel.append(more);
        }
    }
    add(initial);
}

async function allocationsPanel() {
    const panel = byId("projectAllocations");
    panel.replaceChildren(node("h2", "Resource commitments"), node("p", "Checking current availability…"));
    const report = await api(`/${projectId}/allocations`);
    const taskValues = [["", "Project-wide"], ...report.tasks.map(row => [row.id, row.title])];
    const reason = () => field("reason", "Reason (recorded in allocation history)", "", "textarea", { required: true, maxLength: 600 });
    // A retry within the same confirmation dialog uses the same ID. Change the ID if the user edits the request.
    function confirm(title, descriptors, operation, payload) {
        let latest = "";
        let requestId;
        editor(title, [...descriptors, reason()], async input => {
            const content = { ...payload(input), operation, reason: input.reason, planRevision: report.planRevision };
            const fingerprint = JSON.stringify(content);
            if (latest !== fingerprint) { latest = fingerprint; requestId = crypto.randomUUID(); }
            await mutate("/allocations", { ...content, requestId });
        }, "Confirm");
    }
    const divide = (text, separator = ",") => text.split(separator).map(value => value.trim());

    function stockAction(row, operation) {
        const stocks = row.entries.map(entry => [entry.item, `${entry.item} · ${qty(entry.available)} available`]);
        confirm(`${operation === "propose" ? "Record proposed" : "Reserve"} stock · ${row.name}`,
            [field("quantity", "Quantity", Math.max(1, Math.min(row.unfulfilled, row.available)), "number", { min: 1, required: true }),
                field("stockName", "Stock entry", stocks[0]?.[0], "select", { values: stocks }),
                field("taskId", "Task", "", "select", { values: taskValues }), field("purpose", "Purpose", "Project materials", "text", { required: true })],
            operation, input => ({ items: [{ kind: "stock", typeId: row.typeId, stockName: input.stockName,
                quantity: Number(input.quantity), taskId: input.taskId || null, purpose: input.purpose }] }));
    }

    function bulk() {
        const suggested = report.stock.filter(row => !row.issue && row.entries.length === 1 && row.unfulfilled > 0 && row.available > 0)
            .slice(0, 30).map(row => `${row.typeId}, ${Math.min(row.unfulfilled, row.available)}`).join("\n");
        confirm("Reserve stock in bulk", [field("lines", "Type ID, quantity, optional exact stock name per line", suggested, "textarea", { required: true }),
            field("partial", "Allow partial availability", false, "checkbox"), field("purpose", "Purpose", "Project materials", "text", { required: true })],
        "reserve", input => ({ partial: input.partial, items: input.lines.split(/\r?\n/).filter(line => line.trim()).map(line => {
            const [typeId, quantity, ...name] = divide(line);
            return { kind: "stock", typeId: Number(typeId), quantity: Number(quantity), stockName: name.join(",") || null, purpose: input.purpose };
        }) }));
    }

    function blueprintAction(blueprint, entry) {
        const jobs = [["", "Project-wide"], ...report.jobs.filter(job => job.blueprintTypeId === blueprint.typeId)
            .map(job => [job.id, `${job.id} · ${job.runs} runs`])];
        confirm("Reserve blueprint capacity", [field("quantity", entry.kind === "original" ? "Physical originals" : "Licensed copy runs",
            entry.kind === "original" ? 1 : Math.max(1, Math.min(entry.availableCapacity, blueprint.unfulfilled)), "number", { min: 1, required: true }),
        field("taskId", "Task (optional)", "", "select", { values: taskValues }), field("jobId", "Proposed job (optional)", "", "select", { values: jobs }),
        field("purpose", "Purpose", "Project production", "text", { required: true })], "reserve", input => ({ items: [{ kind: entry.kind,
            blueprintId: entry.id, quantity: Number(input.quantity), taskId: input.taskId || null, jobId: input.jobId || null, purpose: input.purpose }] }));
    }

    panel.replaceChildren(node("h2", "Resource commitments"), node("p", `${report.ready ? "Resource coverage recorded" : "Stock or job blueprint commitments are outstanding"} · ` +
        `${report.eligible ? "Approved revision accepts commitments" : "New commitments require approval"}`));
    if (report.eligible && data.canEdit) panel.append(button("Reserve stock in bulk", bulk));
    panel.append(table(["Stock", "Approved", "Available", "Proposed", "Project held", "Order held", "Consumed", "Unfulfilled", "Actions"], report.stock.map(row => {
        const actions = node("div");
        if (report.eligible && data.canEdit && !row.issue) actions.append(button("Reserve", () => stockAction(row, "reserve")), button("Propose", () => stockAction(row, "propose")));
        return [row.name ?? row.typeId, qty(row.required), qty(row.available), qty(row.proposed), qty(row.projectReserved), qty(row.orderReserved),
            qty(row.consumed), qty(row.unfulfilled), row.issue ?? actions];
    }), "No approved stock requirements."), node("h3", "Blueprint inventory and reservations"),
    table(["Blueprint", "Required runs", "Uncovered capacity", "Record", "Remaining", "Held", "Available", "Action"], report.blueprints.flatMap(row =>
        row.entries.length ? row.entries.map(entry => [row.name ?? row.typeId, row.runs, row.unfulfilled, `${label(entry.kind)} · ${entry.location}`,
            entry.remainingCapacity, entry.reservedCapacity, entry.availableCapacity,
            report.eligible && data.canEdit && entry.availableCapacity > 0 ? button("Reserve", () => blueprintAction(row, entry)) : label(entry.status)]) :
            [[row.name ?? row.typeId, row.runs, row.unfulfilled, report.blueprintEntriesLimited ? "No records in preview" : "Missing corporate blueprint",
                null, null, row.availableOriginals || row.availableRuns, null]])));
    if (report.blueprintEntriesLimited) panel.append(node("p", "Showing up to 200 relevant blueprint records. Availability calculations include all relevant records."));
    if (report.jobs.length) panel.append(table(["Planned job", "Required runs", "Job blueprint commitment"], report.jobs.map(job =>
        [job.id, qty(job.runs), job.blueprintReady ? "Covered" : "Compatible job hold required"])));
    const active = node("div");
    function showActive(page) {
        active.replaceChildren(table(["Resource", "Quantity", "State", "Work order", "Purpose", "Actions"], page.allocations.map(row => {
        const controls = node("div"); controls.className = "bar";
        if (!row.orderId && ["reserved", "proposed"].includes(row.status) && data.canEdit) {
            controls.append(button("Release", () => confirm("Release allocation", [], "release", () => ({ allocationId: row.id }))));
            if (row.status === "reserved" || report.eligible) controls.append(button(row.status === "proposed" ? "Commit" : "Resize", () => confirm("Set reservation quantity",
                [field("quantity", "Quantity", row.quantity, "number", { min: 1, required: true })], "resize", input => ({ allocationId: row.id, quantity: Number(input.quantity) }))));
            const orders = report.tasks.filter(task => task.orderId && (!row.taskId || row.taskId === task.id));
            if (data.canManage && report.eligible && row.kind === "stock" && row.status === "reserved" && orders.length) controls.append(button("Transfer", () =>
                confirm("Transfer the same commitment to a work order", [field("orderId", "Linked work order", orders[0].orderId, "select", {
                    values: orders.map(task => [task.orderId, task.title]) })], "transfer", input => ({ allocationId: row.id, orderId: input.orderId }))));
            if (data.canManage && row.status === "reserved" && data.tasks.some(task => task.id === row.taskId && task.status === "completed")) {
                controls.append(button("Settle fulfillment", () => confirm("Settle a fulfilled task allocation", [], "consume", () => ({ allocationId: row.id }))));
            }
        }
        const description = node("div", row.purpose);
        description.append(node("br"), node("code", row.id));
        return [row.stockName ?? `${label(row.kind)} · type ${row.typeId}`, row.quantity, label(row.status), row.orderId, description, controls];
        })));
        if (page !== report) active.append(button("First active allocations", () => showActive(report)));
        if (page.nextAllocation) active.append(button("Next active allocations", async () =>
            showActive(await api(`/${projectId}/allocations?after=${page.nextAllocation}`))));
    }
    showActive(report);
    panel.append(node("h3", "Active allocations"), active);
    panel.append(button("Allocation history", async () => {
        const container = byId("allocationHistory");
        container.replaceChildren(node("h3", "Allocation history"));
        const load = async before => {
            const history = await api(`/${projectId}/allocations/history${before ? `?before=${before}` : ""}`);
            container.append(table(["UTC", "Member", "Action", "Type ID", "Previous", "Result", "Reason"], history.items.map(row =>
                [timestamp(row.at), row.actorName, label(row.action), row.resulting.typeId,
                    row.previous ? `${label(row.previous.status)} × ${row.previous.quantity}` : "—",
                    `${label(row.resulting.status)} × ${row.resulting.quantity}`, row.reason])));
            if (history.nextBefore) {
                const more = button("Earlier allocations", async () => { more.remove(); await load(history.nextBefore); });
                container.append(more);
            }
        };
        await load();
    }));
    const history = node("div"); history.id = "allocationHistory"; panel.append(history);
}

function draw() {
    byId("projectTitle").textContent = data.name;
    byId("allProjects").hidden = false;
    byId("projectDetail").hidden = false;
    const operations = byId("projectActions");
    operations.replaceChildren(...data.transitions.map(status => button(label(status), () => transition(status))));
    if (data.canEdit && planning(data.status)) operations.prepend(button("Edit scope", () => editProject(data)));
    operations.append(button("Refresh", loadProject));
    const forecast = data.forecast;
    byId("projectOverview").replaceChildren(node("h2", "Project overview"),
        node("p", `${label(data.status)} · ${label(data.category)} · ${label(data.priority)} priority · ${data.manager.name}`),
        node("p", data.description), node("p", data.notes), node("p", `Target date ${timestamp(data.due)} · participants ${data.participants.join(", ") || "None listed"}`),
        node("p", `${percent(data.progress.overall.percent)} fulfilled · ${data.progress.remaining} tasks remain · ${data.progress.blocked} blocked · ${data.progress.overdue} overdue`),
        node("p", `Material acquisition fulfillment ${percent(data.progress.acquisition.percent)}`),
        node("p", `Modeled completion ${timestamp(forecast.modeledCompletion)} · critical path ${time(forecast.criticalPathSeconds)} · ${forecast.blockers.map(label).join(", ")}`),
        table(["Target", "Quantity"], data.targets.map(row => [row.name ?? row.typeId, qty(row.quantity)]), "No product targets."),
        table(["Task category", "Completed", "Total", "Fulfillment"], Object.entries(data.progress.categories).filter(([, group]) => group.total)
            .map(([name, group]) => [label(name), group.completed, group.total, percent(group.percent)])));
    if (data.approval) byId("projectOverview").append(node("p", `Approved by ${data.approval.name} · ${timestamp(data.approval.at)} · ${data.approval.planRevision === null ? "manual scope" : `plan revision ${data.approval.planRevision}`}`));
    if (data.completion) byId("projectOverview").append(node("p",
        `${data.completion.outcome === "with_exceptions" ? "Completed with approved exception" : "Approved target verified in stock"} · ${data.completion.reference}`));
    planPanel();
    byId("projectResources").replaceChildren(node("h2", "Project resources"), paragraphs(data.resources.warnings),
        node("p", "Proposed allocations are estimates. Confirmed allocations include project-held stock and linked work order reservations.") ,
        table(["Resource", "Required", "Stock", "Reserved", "Available", "Proposed", "Confirmed", "Incoming", "Acquired", "Consumed", "Remaining", "Shortage", "Planned build"],
            data.resources.items.map(row => [row.name ?? row.typeId, ...[row.required, row.stock, row.reserved, row.available, row.proposed, row.confirmed,
                row.expectedIncoming, row.acquired, row.consumed, row.remaining, row.shortage, row.plannedProduction].map(qty)])));
    tasksPanel();
    const titles = new Map(data.tasks.map(task => [task.id, task.title]));
    byId("projectDependencies").replaceChildren(node("h2", "Task dependencies"), table(["Task", "Parent", "Prerequisites", "Blocking"],
        data.tasks.filter(task => task.dependencies.length || task.parentId).map(task => {
            const name = node("span", task.title);
            if (target === task.id) name.classList.add("command-destination");
            return [name, titles.get(task.parentId), task.dependencies.map(id => titles.get(id)).join(", "),
                task.blockers.map(id => titles.get(id)).join(", ")];
        })));
    byId("projectOrders").replaceChildren(node("h2", "Associated work orders"), link("Open order board", "/?view=orders"),
        table(["Task", "Order", "Status", "Assigned", "Produced", "Delivered", "Received", "Accepted", "Fulfilled", "Recorded cost"],
            data.tasks.filter(task => task.order).map(task =>
                [task.title, link(task.order.item, `/?view=orders&order=${task.order.id}`), label(task.progressStatus), task.order.assignedTo,
                    task.order.custody.produced ?? "—", qty(task.order.custody.delivered), qty(task.order.custody.received),
                    qty(task.order.custody.accepted), `${task.fulfillmentQuantity} / ${task.quantity}`, money(task.actualCost)]), "No linked orders."));
    costsPanel(); historyPanel(); view(currentView);
}

let coordinationFilter = "";
let coordinationLoad = 0;

function editProposal(row, queue) {
    const types = row.orderKind ? jobTypes[row.orderKind].fields : [];
    const fields = [
        field("department", "Department", row.department, "select", { values: queue.departments.filter(dep => dep.categories.includes(row.kind))
            .map(dep => [dep.id, dep.name]) }),
        field("pickup", "Pickup or production location", row.pickup),
        field("destination", "Destination", row.destination),
        field("due", "Deadline (UTC)", dateInput(row.due), "datetime-local"),
        field("priority", "Priority", row.settings.priority ?? row.facts.priority, "select", { values: choices(data.priorities) }),
        field("estimate", "Estimated cost (ISK)", row.estimate),
        field("notes", "Work order notes", row.settings.notes, "textarea", { maxLength: 500 }),
        ...types.map((name, index) => field(`detail${index}`, name, row.settings.fields?.[name]))
    ];
    if (row.facts.jobId) {
        fields.push(field("facilityId", "Facility", row.settings.facilityId ?? row.facts.facilityId ?? "", "select",
            { values: [["", "Select a facility"], ...queue.facilities.filter(f => row.facts.facilityIds.includes(f.id)).map(f => [f.id, f.name])] }),
        field("pool", "Producer pool", row.settings.pool ?? row.facts.pool ?? "", "select",
            { values: [["", "Select a pool"], ...queue.pools.map(name => [name, name])] }));
    }
    editor("Edit work proposal", fields, input => mutate(`/proposals/${row.id}`, { ...input, due: utc(input.due), operation: "edit",
        proposalRevision: row.revision, fields: Object.fromEntries(types.map((name, index) => [name, input[`detail${index}`]])) }));
}

function decideProposal(rows, operation) {
    if (!rows.length) throw new Error("Select proposals to approve.");
    const conversion = operation === "convert";
    const notes = operation === "reject" || operation === "cancel" ?
        [field("reason", "Review reason", "", "textarea", { required: true })] :
        [field("budgetReason", "Budget review reason for any overrun or unknown costs", "", "textarea")];
    const row = rows[0];
    if ((conversion || operation === "approve" && rows.length === 1) && row.facts.jobId) notes.push(field("reservations",
        "Stock reservation IDs, one per line. Leave blank for automatic selection.",
        row.materials.picked.join("\n"), "textarea"));
    if (conversion) notes.push(field("confirmed", "Create an unassigned order and transfer whole stock commitments",
        false, "checkbox", { required: true }));
    editor(`${label(operation)} ${rows.length === 1 ? row.facts.item : `${rows.length} proposals`}`, notes, input => {
        if (rows.length > 1) return mutate("/proposals", { ...input, operation,
            proposals: rows.map(row => ({ id: row.id, revision: row.revision })) });
        return mutate(`/proposals/${row.id}`, { ...input, operation, proposalRevision: row.revision,
            ...(input.reservations?.trim() ? { transferIds: input.reservations.trim().split(/\s+/) } : {}) });
    }, label(operation));
}

function linkProductionOrder(row) {
    editor("Link a requested production order", [
        field("orderId", "Existing order ID", "", "text", { required: true, maxLength: 36 }),
        field("budgetReason", "Budget review reason for any overrun or unknown costs", "", "textarea"),
        field("confirmed", "Attach the approved blueprint and stock commitments to this order", false, "checkbox", { required: true })
    ], input => mutate(`/tasks/${row.task_id}`, { ...input, operation: "link_order", proposalId: row.id,
        proposalRevision: row.revision, transferIds: row.materials.picked }), "Link order");
}

async function coordinationPanel() {
    const version = ++coordinationLoad;
    const panel = byId("projectCoordination");
    const [queue, events] = await Promise.all([api(`/${projectId}/proposals`), api(`/${projectId}/proposals/history`)]);
    if (version !== coordinationLoad) return;
    const category = node("select");
    category.append(new Option("All work categories", ""), ...data.taskCategories.map(value => new Option(label(value), value)));
    category.value = coordinationFilter;
    category.ariaLabel = "Work category";
    category.onchange = () => { coordinationFilter = category.value; return coordinationPanel(); };
    const bar = node("div");
    bar.className = "bar";
    bar.append(category, button("Refresh readiness", coordinationPanel), link("Department workload", "/projects.html?view=departments"));
    const selected = new Map();
    if (queue.canManage && queue.eligible) bar.prepend(
        button("Generate or reconcile proposals", () => mutate("/proposals", { operation: "generate", planRevision: queue.planRevision })),
        button("Approve selected", () => decideProposal([...selected.values()], "approve")));
    panel.replaceChildren(node("h2", "Work orders and coordination"), bar,
        node("p", `${queue.items.length} proposals · ${queue.operational.readyForReview} ready for review · ${queue.operational.approved} approved · ${queue.operational.blocked} blocked`),
        node("p", `${queue.operational.converted} orders · ${queue.operational.assigned} assigned · ${queue.operational.inProgress} in progress · ${queue.operational.completed} completed · ${queue.operational.cancelled} cancelled`));
    if (queue.budget) {
        const budget = queue.budget;
        panel.append(node("p", `Approved budget ${money(budget.budget)} · recorded expenditure ${money(budget.actual)} · approved proposals ${money(budget.approvedUnconverted)} · open order commitments ${money(budget.openConverted)} · unapproved estimates ${money(budget.proposed)}`),
            node("p", `Known expenditure and forecast ${money(budget.knownExposure)} · projected total ${money(budget.projected)} · remaining after commitments ${money(budget.remaining)}${budget.over ? " · over budget" : ""}${budget.unknown ? " · incomplete estimates" : ""}`));
    }
    if (!queue.eligible) panel.append(node("p", "Generation and review require an approved project. Conversion requires an active project."));
    const items = queue.items.filter(row => !coordinationFilter || row.kind === coordinationFilter);
    for (const dept of queue.departments) {
        const rows = items.filter(row => row.department === dept.id);
        if (!rows.length) continue;
        panel.append(node("h3", dept.name));
        for (const row of rows) {
            const details = node("details");
            if (target === row.id || target && target === row.task_id) {
                details.open = true;
                details.classList.add("command-destination");
            }
            const status = row.order_status === "COMPLETE" ? row.custody?.complete ? "Fulfilled" : "Awaiting receipt" :
                row.order_status ? label(row.order_status.toLowerCase()) : row.stale && row.status !== "superseded" ? "Historical revision" : label(row.readiness);
            const summary = node("summary", `${row.facts.item} · ${qty(row.facts.quantity)}${row.facts.unit ? " " + row.facts.unit : ""} · ${label(row.kind)} · ${status}`);
            details.append(summary, node("p", row.facts.rationale),
                node("p", `${label(row.settings.priority ?? row.facts.priority)} priority · deadline ${timestamp(row.due)} · estimate ${money(row.estimate)} · activity duration ${time(row.facts.durationSeconds)}`));
            if (row.order_id) {
                details.append(node("p", `Order ${row.order_id} · ${row.order_assigned_to || "Unassigned"}`),
                    link("Open work order", `/?view=orders&order=${encodeURIComponent(row.order_id)}`));
            } else {
                if (row.blockers.length) details.append(paragraphs(row.blockers.map(blocker => blocker.message)));
                if (row.dependencies.length) details.append(table(["Prerequisite", "Status"], row.dependencies.map(task => [task.title, label(task.status)])));
                if (row.materials.issues.length) details.append(table(["Material type ID", "Uncommitted quantity", "Selection result"],
                    row.materials.issues.map(item => [item.typeId, item.quantity === null ? "—" : qty(item.quantity), item.message])));
                if (row.materials.picked.length) details.append(node("p", `${row.materials.picked.length} existing stock commitments selected for transfer.`));
                if (row.blueprintHold) details.append(node("p", `Blueprint commitment ${row.blueprintHold.id}`));
                if (row.recommendation) details.append(node("p", `${row.recommendation.availableSlots} available slots · ${row.recommendation.unknownSkills} unknown skill profiles · ${row.recommendation.staleSkills} stale profiles`),
                    table(["Recommended producer", "Free slots", "Available until"], row.recommendation.candidates.map(pilot => [pilot.name, pilot.free, timestamp(pilot.untilUtc)]), "No confirmed available producers."));
            }
            const open = !["rejected", "converted", "superseded", "cancelled"].includes(row.status);
            if (queue.canManage && queue.eligible && !row.stale && open) {
                const controls = node("div");
                controls.className = "bar";
                controls.append(button("Edit", () => editProposal(row, queue)),
                    row.status === "approved" ? button("Cancel proposal", () => decideProposal([row], "cancel")) :
                        button("Reject", () => decideProposal([row], "reject")));
                if (row.readiness === "ready_for_review") {
                    const selectRow = node("input");
                    selectRow.type = "checkbox";
                    selectRow.onchange = () => selectRow.checked ? selected.set(row.id, row) : selected.delete(row.id);
                    const caption = node("label", " Select for approval");
                    caption.prepend(selectRow);
                    controls.append(button("Approve", () => decideProposal([row], "approve")), caption);
                }
                const canSelectLines = row.blockers.length && row.blockers.every(item => ["search_limit", "no_exact_combination"].includes(item.code));
                if (canSelectLines && row.status !== "approved") controls.append(button("Approve with selected reservations",
                    () => decideProposal([row], "approve")));
                if ((row.readiness === "approved" || row.status === "approved" && canSelectLines) && data.status === "active") {
                    controls.append(button("Convert to work order", () => decideProposal([row], "convert")));
                    if (row.facts.jobId && row.readiness === "approved") controls.append(button("Link existing production order", () => linkProductionOrder(row)));
                }
                details.append(controls);
            }
            panel.append(details);
        }
    }
    if (!items.length) panel.append(node("p", "No proposals match this category."));
    panel.append(node("h3", "Proposal history"), table(["Date", "Member", "Action", "Proposals", "Reason"], events.map(event =>
        [timestamp(event.at), event.actorName, label(event.kind.replace("proposal_", "")), event.data.proposalIds.length,
            [event.data.reason, event.data.budget?.reason].filter(Boolean).join(" · ")])));
}

async function departmentWorkload() {
    const panel = byId("departmentWorkload");
    const response = await fetch("/api/coordination/workload");
    const queue = await response.json();
    if (!response.ok) throw new Error(queue.error);
    panel.hidden = false;
    byId("projectTitle").textContent = "Department workload";
    byId("allProjects").hidden = false;
    panel.replaceChildren(button("Refresh workload", departmentWorkload));
    if (queue.truncated) panel.append(node("p", "Showing the first 500 entries by deadline."));
    for (const department of queue.departments) {
        const rows = queue.items.filter(row => row.department === department.id);
        panel.append(node("h2", department.name),
            node("p", `${rows.length} open · ${rows.filter(row => ["ready_for_review", "approved", "ready"].includes(row.readiness)).length} ready or approved · ${rows.filter(row => row.readiness === "blocked").length} blocked`),
            node("p", `Responsible character IDs ${department.members.join(", ") || "Unassigned"}`),
            table(["Project", "Work", "Status", "Fulfilled", "Deadline", "Assigned"], rows.map(row =>
                [link(row.project, `/projects.html?id=${row.projectId}`),
                    row.orderStatus ? link(row.item, `/?view=orders&order=${row.orderId}`) : `${row.item} · ${qty(row.quantity)}`,
                    row.blockers?.[0]?.message ?? label(row.readiness), row.fulfilled === null ? "—" : `${qty(row.fulfilled)} / ${qty(row.quantity)}`,
                    timestamp(row.due), row.assignedTo])));
        if (queue.canManage) panel.append(button("Edit department", () => editor("Edit department", [
            field("name", "Name", department.name, "text", { required: true }),
            field("categories", "Work categories", department.categories, "select", { multiple: true, values: choices(queue.categories) }),
            field("members", "Responsible character IDs, comma separated", department.members.join(", ")),
            field("priority", "Default priority", department.priority, "select", { values: choices(["low", "normal", "high", "urgent"]) })
        ], async input => {
            const response = await fetch(`/api/coordination/departments/${department.id}`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...input, members: ids(input.members), revision: department.revision })
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.error);
            await departmentWorkload();
        })));
    }
}

for (const panel of panels) byId("projectViews").append(button(panel.dataset.projectView, () => view(panel.dataset.projectView)));
byId("newProject").onclick = () => editProject();
byId("projectFilter").onchange = () => overview().catch(error => { feedback.textContent = error.message; });
byId("moreProjects").onclick = () => overview(true).catch(error => { feedback.textContent = error.message; });
try {
    if (projectId) await loadProject();
    else if (new URLSearchParams(location.search).get("view") === "departments") await departmentWorkload();
    else await overview();
}
catch (error) { feedback.textContent = error.message; }
