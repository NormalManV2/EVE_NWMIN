const byId = id => document.getElementById(id);
const word = value => String(value ?? "").toLowerCase().replaceAll("_", " ").replace(/^./, initial => initial.toUpperCase());
const quantity = value => value == null ? "Unavailable" : typeof value === "string" ? BigInt(value).toLocaleString() : value.toLocaleString();
const amount = value => value == null ? "Unavailable" : `${value} ISK`;
const utc = value => value ? value.slice(0, 16).replace("T", " ") + " UTC" : "No deadline";
const projectUrl = (id, tab = "Overview", target) =>
    "/projects.html?" + new URLSearchParams({ id, tab, ...(target ? { target } : {}) });
const orderUrl = id => "/?" + new URLSearchParams({ view: "orders", ...(id ? { order: id } : {}) });
const wordLabel = { pi_collection: "PI collection", assignment_deadline: "Production assignment deadline",
    availability: "Reported availability expires", order: "Work order", project: "Corporate project" };

function node(tag, value, className) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    if (className) element.className = className;
    return element;
}

function link(title, href) {
    const element = node("a", title, "command-link");
    element.href = href;
    return element;
}

function button(title, action) {
    const element = node("button", title);
    element.type = "button";
    element.onclick = action;
    return element;
}

function section(title, ...content) {
    const panel = node("section", undefined, "command-panel");
    panel.append(node("h2", title), ...content);
    return panel;
}

function table(headers, rows, empty) {
    if (!rows.length) return node("p", empty ?? "No records in this view.", "command-empty");
    const wrapper = node("div", undefined, "command-table");
    const grid = node("table");
    const header = grid.createTHead().insertRow();
    for (const title of headers) {
        const th = node("th", title);
        th.scope = "col";
        header.append(th);
    }
    const body = grid.createTBody();
    for (const row of rows) {
        const tr = body.insertRow();
        for (const value of row) {
            const cell = tr.insertCell();
            if (value instanceof Node) cell.append(value);
            else cell.textContent = value ?? "—";
        }
    }
    wrapper.append(grid);
    return wrapper;
}

function progress(value) {
    if (value == null) return "No tasks";
    const group = node("div", undefined, "command-progress");
    const bar = node("progress");
    bar.value = value;
    bar.max = 100;
    bar.setAttribute("aria-label", "Task fulfillment");
    group.append(bar, node("span", `${value}%`));
    return group;
}

function picker(list, value, title, change) {
    const label = node("label", title, "command-choice");
    const input = node("select");
    for (const [id, name] of list) input.append(new Option(name, id, false, id === value));
    input.onchange = () => change(input.value);
    label.append(input);
    return label;
}

function metrics(data) {
    const cards = [
        ["Active projects", data.projects.active, `${data.projects.pendingApproval} awaiting approval · ${data.projects.onHold} on hold`],
        ["Open work orders", data.orders.active, `${data.orders.pendingApproval} awaiting approval · ${data.orders.ready} ready`],
        ["Orders needing attention", data.orders.overdue, `Overdue · ${data.orders.blocked} blocked by prerequisites`, data.orders.overdue ? "warning" : ""],
        ["Pending proposals", data.proposals.pending, `${data.proposals.review} recorded ready for review`],
        ["Registered blueprints", data.blueprints.registered, "Current corporate records"],
        ["Stock types with holds", data.stock.reservedTypes, `${quantity(data.stock.projectReserved)} project units · ${quantity(data.stock.orderReserved)} order units`],
        ["Available producers", data.capacity.availableProducers, `${data.capacity.occupiedSlots} occupied · ${data.capacity.freeSlots} reported free slots`],
        ["Uncommitted materials", data.materials.uncommittedTypes, `${data.materials.uncommittedLines} approved project requirement lines`]
    ];
    const destinations = ["/?section=projects", orderUrl(), "/?section=overview", "/projects.html?view=departments",
        "/blueprints.html", "/?section=inventory", "/?section=production", "/?section=inventory"];
    return cards.map(([caption, value, note, tone], index) => {
        const card = node("article", undefined, "command-metric");
        const heading = node("h2");
        heading.append(link(caption, destinations[index]));
        card.append(heading, node("strong", quantity(value), tone), node("p", note));
        return card;
    });
}

function alertLink(row) {
    if (row.orderId) return link("Open work order", orderUrl(row.orderId));
    if (row.view === "Stock") return link("Check corporate stock", "/?view=stock");
    if (row.view === "Producers") return link("Open producer availability", "/producers.html");
    if (!row.projectId) return link("Review material requirements", "/?section=inventory");
    return link(`Open ${row.view.toLowerCase()}`, projectUrl(row.projectId, row.view, row.proposalId ?? row.taskId));
}

function alerts(data) {
    const list = node("ul", undefined, "command-alerts");
    for (const row of data.items) {
        const item = node("li", undefined, row.severity);
        const copy = node("div");
        copy.append(node("strong", row.title), node("p", [row.subject, row.shortage ? `${quantity(row.shortage)} units short` : null,
            row.jobs ? `${row.jobs} jobs` : null, row.proposals ? `${row.proposals} proposals` : null, row.due ? utc(row.due) : null].filter(Boolean).join(" · ")));
        if (row.detail) copy.append(node("p", row.detail));
        item.append(node("span", word(row.severity), "command-severity"), copy, alertLink(row));
        list.append(item);
    }
    return section("Operational attention", data.items.length ? list : node("p", "No current alerts were found.", "command-empty"),
        ...(data.truncated ? [node("p", "Showing up to eight alerts per issue and 35 overall. Open the linked workflows for the full workload.")] : []),
        ...(["partial", "unavailable"].includes(data.budgetCoverage) ? [node("p", `Budget alerts are ${data.budgetCoverage}.`)] : []));
}

function projectTable(data, manager) {
    const rows = data.items.map(row => {
        const material = row.materials ? `${row.materials.uncommitted} uncommitted · ${row.materials.unresolved} unresolved` : "No open requirements shown";
    const blueprint = row.blueprints ? `${row.blueprints.uncovered} jobs without a compatible hold` : "No open job plan shown";
        const blockers = row.blockers.length ? link(`${row.progress.blocked} blocked`, projectUrl(row.id, "Dependencies", row.blockers[0].id)) : "No blocked tasks";
        const result = [link(row.name, projectUrl(row.id)), word(row.category), row.manager, word(row.status), progress(row.progress.overall.percent),
            row.progress.remaining, row.activeOrders, blockers, link(material, projectUrl(row.id, "Allocations")),
            link(blueprint, projectUrl(row.id, "Allocations")), utc(row.due)];
        if (manager) result.push(amount(row.financial.approvedBudget), amount(row.financial.actualRecorded), amount(row.financial.estimatedOutstanding));
        return result;
    });
    const headers = ["Project", "Category", "Manager", "Status", "Fulfillment", "Tasks left", "Open orders", "Dependencies", "Materials", "Blueprints", "Target"];
    if (manager) headers.push("Approved budget", "Recorded cost", "Estimated outstanding");
    return table(headers, rows, "No projects match this view.");
}

function workTable(data, department) {
    const match = row => !department || (row.department ? row.department === department.id : department.categories.includes(row.category));
    const group = (title, items, empty) => section(title, table(["Work order", "Activity", "Status", "Deadline"],
        items.map(row => [link(`${quantity(row.quantity)} × ${row.item}`, orderUrl(row.id)), word(row.category), word(row.status), utc(row.due)]), empty));
    return [
        group("My work", data.work.items.filter(row => row.mine && match(row)), "You have no active assignments or orders awaiting your action."),
        group("Available work", data.work.items.filter(row => !row.mine && row.claimable && match(row)), "There are no claimable orders in this view."),
        ...(data.work.truncated ? [link("See the full work order board", orderUrl())] : [])
    ];
}

export function openCommandCenter(api, activate, notice) {
    const root = byId("commandContent");
    const tabs = byId("commandViews");
    const status = byId("commandSync");
    const sections = [["overview", "Overview"], ["projects", "Projects"], ["departments", "Departments"], ["inventory", "Inventory"],
        ["production", "Production"], ["agenda", "Agenda"], ["activity", "Activity"], ["financial", "Financial"]];
    const requested = new URLSearchParams(location.search).get("section");
    let current = sections.some(([id]) => id === requested) ? requested : "overview";
    let summary;
    let serial = 0;
    let refreshSerial = 0;
    let filter = "";
    let deptId = "";
    let when = "upcoming";
    let kind = "";
    const get = (path = "", params = {}) => api(`command-center${path}?${new URLSearchParams(params)}`);
    const findDepartment = () => summary.departments.find(row => row.id === deptId);
    const selection = () => picker([["", "All departments"], ...summary.departments.map(row => [row.id, row.name])], deptId, "Department",
        value => { deptId = value; void draw(); });

    async function draw() {
        if (!summary) return;
        const serialId = ++serial;
        const ready = () => serialId === serial;
        for (const control of tabs.children) control.setAttribute("aria-pressed", String(control.dataset.section === current));
        root.replaceChildren(node("p", "Loading this section…", "command-empty"));
        try {
            if (current === "overview") {
                const work = section("Work and assignments", selection(), ...workTable(summary, findDepartment()));
                if (!summary.member.manager) {
                    const own = summary.capacity.own;
                    work.append(node("p", own ? `${own.jobs} occupied slots · ${quantity(own.freeSlots)} reported free slots${own.stale ? " · skill profile needs refreshing" : ""}` :
                        "You have no producer profile on record."), link("Open my producer profile", "/producers.html"));
                }
                const attention = section("Operational attention", node("p", "Loading alerts…"));
                root.replaceChildren(...(summary.member.manager ? [attention, work] : [work, attention]));
                const result = await get("/attention");
                if (ready()) attention.replaceWith(alerts(result));
                return;
            }
            if (current === "projects") {
                const controls = picker([["", "All unarchived"], ...["active", "approved", "pending_approval", "on_hold", "planning", "draft", "completed", "cancelled"]
                    .map(id => [id, word(id)])], filter, "Project status", value => { filter = value; void draw(); });
                const first = await get("/projects", { status: filter });
                if (!ready()) return;
                const panel = section("Corporate projects", controls, projectTable(first, summary.member.manager));
                page(panel, first, "nextOffset", cursor => get("/projects", { status: filter, offset: cursor }),
                    data => projectTable(data, summary.member.manager), ready);
                root.replaceChildren(panel);
            } else if (current === "departments") {
                const matching = findDepartment() ? [findDepartment()] : summary.departments;
                root.replaceChildren(section("Department workload", selection(), link("Open departmental coordination", "/projects.html?view=departments"),
                    table(["Department", "Assigned", "Unassigned", "Ready", "Blocked orders", "Blocked proposals", "Pending proposals", "Awaiting receipt", "Fulfilled", "Reported available", "Next deadline"],
                        matching.map(row => [row.name, row.assigned, row.unassigned, row.ready, row.blocked, row.blockedProposals, row.pending, row.awaitingReceipt, row.completed,
                            quantity(row.availablePersonnel), utc(row.nextDue)]))), ...workTable(summary, findDepartment()));
            } else if (current === "inventory") {
                const result = await get("/inventory");
                if (!ready()) return;
                const stockTable = data => table(["Stock item", "Counted", "Available", "Project holds", "Order holds", "Recorded consumed", "Regional replacement", "Quote time"],
                    data.stock.map(row => [row.item, quantity(row.quantity), quantity(row.available), quantity(row.projectReserved),
                        quantity(row.orderReserved), row.historicallyConsumed == null ? "None recorded" : quantity(row.historicallyConsumed),
                        row.valuation?.stale ? "Stale quote" : amount(row.valuation?.replacement),
                        row.valuation ? utc(row.valuation.sourceAt) : "Unavailable"]), "No recorded corporate stock.");
                const stock = section("Corporate stock", node("p", `${result.source} · ${result.valuationBasis}`), link("Manage stock and record receipts", "/?view=stock"), stockTable(result));
                page(stock, result, "nextOffset", cursor => get("/inventory", { offset: cursor }), stockTable, ready);
                root.replaceChildren(section("Outstanding approved material requirements",
                    node("p", "Free stock is counted once across projects. Confirm upstream custody on the work order to make its accepted stock available for reservation."),
                    table(["Material", "Projects", "Uncommitted units", "Free units", "Shortage"],
                        result.requirements.map(row => [row.name ?? `Type ${row.typeId}`, row.projects, quantity(row.required),
                            quantity(row.available), quantity(row.shortage)]), "No uncommitted approved material requirements."),
                    ...(result.requirementCount > 30 ? [node("p", `Showing 30 of ${result.requirementCount} requirements.`)] : [])),
                stock, section("Blueprint utilization", link("Open Blueprint Library", "/blueprints.html"),
                    table(["Blueprint", "Recorded status", "Records", "Reserved units or runs", "Usable capacity", "Consumed runs"],
                        result.blueprints.map(row => [word(row.kind), word(row.status), row.records, quantity(row.reserved), quantity(row.available), quantity(row.consumedRuns)]))));
            } else if (current === "production") {
                const result = await get("/production");
                if (!ready()) return;
                root.replaceChildren(section("Production work", node("p", "Application work orders and saved job plans."),
        table(["Activity", "Planned jobs", "Jobs without a compatible blueprint hold", "Facility gaps", "Ready orders", "Assigned orders", "Blocked orders"],
                        ["manufacturing", "reaction"].map(activity => {
                            const job = result.jobs.find(row => row.activity === activity);
                            const order = result.orders.find(row => row.category === activity);
                            return [word(activity), job?.jobs ?? 0, job?.uncommittedBlueprints ?? 0, job?.facilityGaps ?? 0,
                                order?.ready ?? 0, order?.assigned ?? 0, order?.blocked ?? 0];
                        }))),
                section("Reported producer capacity", link("Open Producers", "/producers.html"),
                    node("p", `${result.occupiedSlots} occupied slots · ${result.freeSlots} reported free · ${result.missingAvailability} profiles without stated availability`),
                    table(["Producer", "Occupied", "Reported free", "Availability ends", "Skill records"], result.people.map(row =>
                        [row.name, row.jobs, quantity(row.freeSlots), utc(row.untilUtc), row.stale ? "Stale" : "Recent"])),
                    ...(result.ownPools.length ? [node("p", `My matched pools · ${result.ownPools.join(", ")}`)] : [])),
                section("Recorded facility profiles", link("Open production facility settings", "/production-planner.html"),
                    table(["Facility", "Security", "Availability"], result.facilities.map(row =>
                        [row.name, word(row.security), row.operational ? "Operational" : "Unavailable"]))));
                if (result.skillGaps) root.append(section("Skills with no confirmed available coverage",
                    table(["Skill", "Required level", "Project plan"], result.skillGaps.map(row =>
                        [row.skill ?? "Unresolved skill", row.level, link(row.item ?? "Open production plan", projectUrl(row.projectId, "Production plan", row.taskId))]))));
            } else if (current === "financial") {
                const result = await get("/financial");
                if (!ready()) return;
                const fields = [["approvedBudget", "Approved budgets"], ["actualRecorded", "Recorded expenditures"],
                    ["remainingBudget", "Budgets less recorded expenditure"], ["approvedUnconverted", "Approved unconverted proposals"],
                    ["openConverted", "Open work order commitments"], ["uncommittedForecast", "Uncommitted forecasts"], ["estimatedOutstanding", "Known estimated outstanding"],
                    ["budgetVariance", "Estimated variance"], ["plannedProfit", "Estimated production profit"]];
                root.replaceChildren(section("Project financial forecasts",
                    node("p", "Recorded and estimated project amounts. Wallet verification is unavailable."),
                    table(["Measure", "Known amount", "Projects with data"], fields.map(([key, label]) =>
                        [label, amount(result.totals[key].amount), `${result.totals[key].known} of ${result.totals[key].total}`])),
                    node("p", `${result.missingActual} completed tasks are missing recorded costs.${result.truncated ? " Showing the 40 most recently updated projects in scope." : ""}`),
                    node("p", `Recorded costs on separate work orders · ${amount(result.unlinkedOrders.recorded)} across ${result.unlinkedOrders.count} recorded orders${result.unlinkedOrders.truncated ? " shown" : ""}.`)),
                section("Budgets at risk", table(["Project", "Known exposure", "Projected variance", "Budget less actuals"], result.atRisk.map(row =>
                    [link(row.name, projectUrl(row.id, "Budget and costs")), amount(row.knownExposure), amount(row.variance), amount(row.remaining)]))));
            } else if (current === "agenda") {
                const result = await get("/agenda", { when });
                if (!ready()) return;
                root.replaceChildren(section("Operations agenda", picker([["upcoming", "Upcoming"], ["overdue", "Overdue"], ["completed", "Completed"]],
                    when, "Show", value => { when = value; void draw(); }),
                table(["When (UTC)", "Operation", "Event", "Status"], result.items.map(row => [utc(row.at),
                    link(row.title, row.kind === "project" ? projectUrl(row.id) : row.kind === "availability" ? "/producers.html" : orderUrl(row.id)),
                    wordLabel[row.kind], word(row.status)]), "No events match this filter."),
                ...(result.truncated ? [node("p", "Showing the first 30 matching events.")] : [])));
            } else {
                const result = await get("/activity", { kind });
                if (!ready()) return;
                const activityTable = data => table(["When (UTC)", "Event", "Record", "Actor"], data.items.map(row => [utc(row.at),
                    row.source === "order" ? row.action : word(row.action),
                    link(row.title, row.source === "order" ? orderUrl(row.orderId) : projectUrl(row.projectId,
                        row.source === "allocation" ? "Allocations" : "Activity", row.taskId)), row.actor ?? "—"]));
                const panel = section("Corporate activity", picker([["", "All activity"], ["project", "Projects and proposals"],
                    ["allocation", "Resources"], ["order", "Work orders"]], kind, "Event source", value => { kind = value; void draw(); }), activityTable(result));
                page(panel, result, "nextBefore", cursor => get("/activity", { kind, before: cursor }), activityTable, ready);
                root.replaceChildren(panel);
            }
        } catch (error) {
            if (!ready() || error.status === 401) return;
            if (current === "overview") {
                const panel = [...root.querySelectorAll(".command-panel")].find(node => node.querySelector("h2")?.textContent === "Operational attention");
                panel?.replaceWith(section("Operational attention", node("p", error.message, "command-empty"), button("Try again", draw)));
            } else root.replaceChildren(section("Section unavailable", node("p", error.message, "command-empty"), button("Try again", draw)));
        }
    }

    async function refresh() {
        const request = ++refreshSerial;
        status.textContent = "Refreshing corporate records…";
        try {
            const data = await get();
            if (request !== refreshSerial) return;
            summary = data;
            activate(summary.member);
            if (!summary.member.manager && current === "financial") current = "overview";
            tabs.replaceChildren(...sections.filter(([id]) => id !== "financial" || summary.member.manager).map(([id, label]) => {
                const control = button(label, () => {
                    current = id;
                    const url = new URL(location.href);
                    url.searchParams.set("section", id);
                    history.replaceState(null, "", url);
                    void draw();
                });
                control.dataset.section = id;
                return control;
            }));
            byId("commandMetrics").replaceChildren(...metrics(summary));
            status.textContent = `${summary.environment === "staging" ? "Staging · " : ""}Updated ${utc(summary.asOf)}`;
            notice("");
            await draw();
        } catch (error) {
            if (request === refreshSerial && error.status !== 401) {
                status.textContent = "Refresh unavailable";
                notice(error.message);
                if (!summary) byId("commandCenter").hidden = false;
            }
        }
    }
    byId("commandRefresh").onclick = refresh;
    void refresh();
    return () => {
        ++refreshSerial;
        ++serial;
        summary = undefined;
        root.replaceChildren();
        tabs.replaceChildren();
        byId("commandMetrics").replaceChildren();
    };
}

function page(panel, initial, cursorField, load, render, ready) {
    let cursor = initial[cursorField];
    if (cursor === null) return;
    const action = button("Load more", async () => {
        action.disabled = true;
        try {
            const next = await load(cursor);
            if (!ready()) return;
            action.before(render(next));
            cursor = next[cursorField];
            action.hidden = cursor === null;
        } catch (error) {
            if (ready()) action.before(node("p", error.message, "command-empty"));
        } finally {
            action.disabled = false;
        }
    });
    panel.append(action);
}
