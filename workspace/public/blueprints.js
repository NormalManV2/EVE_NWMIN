const byId = id => document.getElementById(id);
const feedback = byId("feedback");
const details = byId("details");
const editor = byId("editor");
const recordForm = byId("recordForm");
const runForm = byId("runForm");
const statusNames = { available: "Available", reserved: "Reserved", in_use: "In use", unavailable: "Unavailable" };
const activityNames = { manufacturing: "Manufacturing", reaction: "Reaction", invention: "Invention", copying: "Copying",
    research_material: "Material efficiency research", research_time: "Time efficiency research" };
const recordKinds = { original: "Original", copy: "Copy" };
const blueprintName = item => item.name ?? `Type ${item.typeId}`;
let manager = false;
let selected;
let editing;
let detailRequest = 0;
let runRequest = 0;

function node(tag, text) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
}

function button(label, action) {
    const control = node("button", label);
    control.type = "button";
    control.onclick = action;
    return control;
}

async function api(path, input) {
    const response = await fetch(`/api/${path}`, input === undefined ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    });
    if (response.status === 401 || response.status === 403 && input === undefined) {
        byId("library").hidden = true;
        details.close();
        editor.close();
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
}

function inventorySummary(item) {
    const runs = item.remainingRuns === null ? "Unlimited licensed runs" : `${item.remainingRuns} runs remaining`;
    const custodian = item.custodian === null ? "" : ` · Custodian ${item.custodian}`;
    const holds = item.reservedCapacity === undefined ? "" : ` · ${item.reservedCapacity} held · ${item.availableCapacity} available` +
        (item.kind === "copy" ? ` · ${item.consumedRuns} consumed of ${item.recordedRuns} recorded` : "");
    return `${recordKinds[item.kind]} ×${item.quantity} · ME ${item.me}% · TE ${item.te}% · ${runs}${holds} · ${item.location}${custodian}`;
}

function inventoryRow(item) {
    const article = node("article");
    article.append(node("h3", blueprintName(item)), node("p", `${statusNames[item.status]} · ${inventorySummary(item)}`));
    if (item.notes) article.append(node("p", item.notes));
    article.append(button("Details", () => showDetails(item.typeId)));
    if (manager) article.append(button("Edit", () => editRecord(item, true)));
    return article;
}

function catalogRow(item) {
    const article = node("article");
    article.append(node("h3", blueprintName(item)), node("p", `Type ID ${item.typeId}`),
        button("Details", () => showDetails(item.typeId)));
    if (manager) article.append(button("Register", () => editRecord(item, false)));
    return article;
}

function pagedSearch(formId, resultsId, moreId, load, row, empty) {
    const form = byId(formId);
    const results = byId(resultsId);
    const more = byId(moreId);
    let params;
    let offset;
    let request = 0;
    async function fetchPage(append = false) {
        const version = ++request;
        if (!append) {
            params = new URLSearchParams(new FormData(form));
            offset = 0;
        }
        more.hidden = true;
        try {
            const page = await load(new URLSearchParams(params), offset);
            if (version !== request) return;
            if (!append) results.replaceChildren();
            results.append(...page.items.map(row));
            if (!append && !page.items.length) results.append(node("p", empty));
            offset = page.nextOffset;
            more.hidden = offset === null;
        } catch (error) {
            if (version !== request) return;
            if (!append) results.replaceChildren();
            results.append(node("p", error.message));
            if (byId("library").hidden) feedback.textContent = error.message;
            more.hidden = !append;
        }
    }
    form.onsubmit = event => { event.preventDefault(); void fetchPage(); };
    more.onclick = () => fetchPage(true);
    return fetchPage;
}

const loadInventory = pagedSearch("inventorySearch", "inventoryResults", "moreInventory", async (params, offset) => {
    params.set("offset", offset);
    const page = await api(`blueprint-inventory?${params}`);
    manager = page.member.manager;
    byId("identity").textContent = page.member.name;
    byId("library").hidden = false;
    feedback.textContent = "";
    return page;
}, inventoryRow, "No corporation blueprints match this search.");

const loadCatalog = pagedSearch("catalogSearch", "catalogResults", "moreCatalog", async (params, offset) => {
    const query = params.get("q").trim();
    const search = new URLSearchParams({ offset });
    if (params.get("mode") === "product") {
        if (!query) throw new Error("Enter a manufactured product name or type ID.");
        if (/^\d+$/.test(query)) search.set("productId", query);
        else {
            const { items } = await api(`items?${new URLSearchParams({ name: query })}`);
            if (!items.length) throw new Error("No item matches that name. Enter its exact name or type ID.");
            if (items.length > 1) throw new Error(`Several items share that name. Search by type ID (${items.map(item => item.typeId).join(", ")}).`);
            search.set("productId", items[0].typeId);
        }
    } else search.set("q", query);
    return api(`blueprints?${search}`);
}, catalogRow, "No static blueprints match this search.");

function activityGroup(title, items, describe) {
    const group = node("div");
    group.append(node("h4", title));
    if (!items.length) group.append(node("p", "None listed"));
    else {
        const list = node("ul");
        list.append(...items.map(item => node("li", `${blueprintName(item)} · ${describe(item)}`)));
        group.append(list);
    }
    return group;
}

async function showDetails(typeId) {
    const version = ++detailRequest;
    runRequest++;
    try {
        const item = await api(`blueprints/${typeId}`);
        if (version !== detailRequest) return;
        selected = item;
        byId("definitionTitle").textContent = blueprintName(item);
        const limit = item.maxProductionLimit === null ? "" : ` · SDE production limit ${item.maxProductionLimit}`;
        byId("definitionInfo").textContent = `Type ID ${item.typeId} · SDE build ${item.build}${limit}`;
        const activities = Object.entries(item.activities);
        const output = activities.map(([kind, activity]) => {
            const block = node("details");
            block.append(node("summary", `${activityNames[kind]} · ${activity.durationSeconds.toLocaleString()} seconds`),
                activityGroup("Materials", activity.materials, item => `×${item.quantity}`),
                activityGroup("Products", activity.products, item => `×${item.quantity}` +
                    (item.probability === undefined ? "" : ` · ${(item.probability * 100).toLocaleString()}% base chance`)),
                activityGroup("Skills", activity.skills, item => `Level ${item.level}`));
            return block;
        });
        byId("activities").replaceChildren(...(output.length ? output : [node("p", "No activities listed.")]));
        const kinds = ["manufacturing", "reaction", "invention"].filter(kind => item.activities[kind]);
        runForm.reset();
        runForm.elements.activity.replaceChildren(...kinds.map(kind => new Option(activityNames[kind], kind)));
        runForm.hidden = !kinds.length;
        byId("runResult").textContent = "";
        byId("runRecords").replaceChildren();
        if (!details.open) details.showModal();
    } catch (error) {
        if (version === detailRequest) feedback.textContent = error.message;
    }
}

runForm.onsubmit = async event => {
    event.preventDefault();
    const version = ++runRequest;
    try {
        const result = await api(`blueprints/${selected.typeId}/availability?${new URLSearchParams(new FormData(runForm))}`);
        if (version !== runRequest || !details.open) return;
        const supply = result.unlimited ? `${result.originalQuantity} available originals with unlimited licensed runs` :
            `${result.copyRuns} runs across available copies`;
        const coverage = result.enough ? `Enough blueprint runs for ${result.requestedRuns} requested.` :
            `${result.missingRuns} more runs needed for ${result.requestedRuns} requested.`;
        byId("runResult").textContent = `${coverage} ${supply}.`;
        byId("runRecords").replaceChildren(...result.records.map(record => node("p", inventorySummary(record))));
    } catch (error) {
        if (version === runRequest) {
            byId("runResult").textContent = error.message;
            byId("runRecords").replaceChildren();
        }
    }
};

function syncRecordKind() {
    const copy = recordForm.elements.kind.value === "copy";
    const runs = recordForm.elements.remainingRuns;
    runs.disabled = !copy;
    runs.required = copy;
    runs.closest("label").hidden = !copy;
    recordForm.elements.quantity.readOnly = copy;
    if (copy) recordForm.elements.quantity.value = 1;
}

function editRecord(item, existing) {
    editing = existing ? item : { typeId: item.typeId, id: crypto.randomUUID() };
    recordForm.reset();
    byId("recordFeedback").textContent = "";
    byId("editorTitle").textContent = `${existing ? "Edit" : "Register"} ${blueprintName(item)}`;
    byId("archive").hidden = !existing;
    if (existing) {
        for (const name of ["kind", "me", "te", "remainingRuns", "quantity", "location", "custodian", "status", "notes"]) {
            recordForm.elements[name].value = (name === "remainingRuns" ? item.recordedRuns : item[name]) ?? "";
        }
    }
    syncRecordKind();
    editor.showModal();
}

async function writeRecord(payload) {
    const controls = editor.querySelectorAll("button");
    controls.forEach(control => { control.disabled = true; });
    editor.oncancel = event => event.preventDefault();
    try {
        const path = editing.revision ? `blueprint-inventory/${editing.id}` : "blueprint-inventory";
        await api(path, { ...payload, id: editing.id, typeId: editing.typeId, revision: editing.revision });
        editor.close();
        await loadInventory();
        feedback.textContent = payload.operation === "archive" ? "Blueprint archived." : "Blueprint saved.";
    } catch (error) {
        byId("recordFeedback").textContent = error.message;
    } finally {
        editor.oncancel = null;
        controls.forEach(control => { control.disabled = false; });
    }
}

recordForm.elements.kind.onchange = syncRecordKind;
recordForm.onsubmit = event => {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(recordForm));
    payload.custodian ||= null;
    void writeRecord(payload);
};
byId("archive").onclick = () => {
    if (window.confirm("Archive this blueprint record?")) void writeRecord({ operation: "archive" });
};
for (const close of document.querySelectorAll("[data-close]")) close.onclick = () => close.closest("dialog").close();
details.addEventListener("close", () => { runRequest++; });
feedback.textContent = "Loading blueprint library…";
await loadInventory();
if (!byId("library").hidden) await loadCatalog();
