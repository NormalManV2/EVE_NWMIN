import { productionWorkbench } from "./production-workbench.js";

const byId = id => document.getElementById(id);
const itemSearch = byId("itemSearch");
const form = byId("planForm");
const status = byId("planStatus");
const result = byId("planResult");
const resetOverrides = byId("resetOverrides");
const strategies = { produce: "Produce internally", purchase: "Purchase externally", inventory: "Inventory only", terminal: "Treat as terminal" };
const activityNames = { manufacturing: "Manufacturing", reaction: "Reaction" };
const overrides = new Map();
let searchVersion = 0;
let planVersion = 0;
let lastPlanInput;
const amount = quantity => quantity.toLocaleString();
const name = item => item.name ?? `Type ${item.typeId}`;

function node(tag, text) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
}

async function api(path, input) {
    const response = await fetch(`/api/${path}`, input === undefined ? undefined : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    });
    const payload = await response.json();
    if (!response.ok) {
        const path = payload.issues?.[0]?.path;
        throw new Error(path ? `${payload.error} ${path.join(" → ")}` : payload.error);
    }
    return payload;
}

const workbench = productionWorkbench(api, node, typeId => {
    overrides.set(typeId, { typeId, strategy: "purchase" });
    resetOverrides.hidden = false;
    form.requestSubmit();
});

function clearPlan() {
    planVersion++;
    overrides.clear();
    resetOverrides.hidden = true;
    result.hidden = true;
    lastPlanInput = null;
}

itemSearch.onsubmit = async event => {
    event.preventDefault();
    const version = ++searchVersion;
    const query = itemSearch.elements.query.value.trim();
    const params = new URLSearchParams(/^\d+$/.test(query) ? { id: query } : { q: query });
    try {
        const { items } = await api(`items?${params}`);
        if (version !== searchVersion) return;
        clearPlan();
        form.elements.typeId.replaceChildren(...(items.length ? items.map(item => new Option(`${name(item)} · ${item.typeId}`, item.typeId)) :
            [new Option("No matching items", "")]));
        status.textContent = items.length ? "" : "No matching catalog items.";
    } catch (error) {
        if (version === searchVersion) status.textContent = error.message;
    }
};
form.elements.typeId.onchange = clearPlan;

function itemSource(item) {
    if (item.proposedProduction) return "Internal production";
    if (item.proposedProcurement) return item.planetary ? "External · planetary" : item.strategy === "terminal" ?
        "External · terminal resource" : "External procurement";
    if (item.unresolvedQuantity) return "Inventory shortage";
    return "Covered by stock";
}

function sourcingControls(item) {
    const container = node("div");
    const sourcing = node("select");
    sourcing.setAttribute("aria-label", `Sourcing for ${name(item)}`);
    sourcing.append(new Option("Use default", ""), ...Object.entries(strategies).map(([value, label]) => new Option(label, value)));
    const recipe = node("select");
    recipe.setAttribute("aria-label", `Recipe for ${name(item)}`);
    recipe.append(new Option("Automatic recipe", ""), ...item.alternatives.map(option =>
        new Option(`${option.blueprintName ?? option.blueprintTypeId} · ${activityNames[option.activity]}`, `${option.blueprintTypeId}/${option.activity}`)));
    const previous = overrides.get(item.typeId);
    sourcing.value = previous?.strategy ?? "";
    recipe.value = previous?.blueprintTypeId ? `${previous.blueprintTypeId}/${previous.activity}` : "";
    recipe.hidden = item.alternatives.length < 2;
    function changed() {
        if (sourcing.value && sourcing.value !== "produce") recipe.value = "";
        if (recipe.value) {
            sourcing.value = "produce";
            const [blueprintTypeId, activity] = recipe.value.split("/");
            overrides.set(item.typeId, { typeId: item.typeId, strategy: "produce", blueprintTypeId: Number(blueprintTypeId), activity });
        } else if (sourcing.value) overrides.set(item.typeId, { typeId: item.typeId, strategy: sourcing.value });
        else overrides.delete(item.typeId);
        resetOverrides.hidden = !overrides.size;
        status.textContent = "Sourcing changed. Calculate again to update the plan.";
    }
    recipe.onchange = () => { if (recipe.value) sourcing.value = "produce"; changed(); };
    sourcing.onchange = changed;
    container.append(sourcing, recipe);
    return container;
}

function renderTree(plan, items, recipes) {
    const expanded = new Set();
    function branch(typeId, needed) {
        const item = items.get(typeId);
        const title = `${name(item)} × ${amount(needed)} · ${itemSource(item)}`;
        const recipe = item.proposedProduction ? recipes.get(item.productionId) : null;
        if (!recipe) return node("p", title);
        const detail = node("details");
        detail.append(node("summary", title));
        detail.addEventListener("toggle", () => {
            if (!detail.open || detail.children.length > 1) return;
            if (expanded.has(recipe.id)) {
                const link = node("a", "See shared production requirement");
                link.href = `#plan-recipe-${recipe.blueprintTypeId}-${recipe.activity}`;
                detail.append(link);
                return;
            }
            expanded.add(recipe.id);
            const container = node("div");
            container.className = "dependency-branch";
            container.append(node("p", `${activityNames[recipe.activity]} · ${amount(recipe.runs)} consolidated runs`),
                ...recipe.materials.map(material => branch(material.typeId, material.adjustedQuantity)));
            detail.append(container);
        });
        return detail;
    }
    const root = branch(plan.target.typeId, plan.target.quantity);
    if (root.tagName === "DETAILS") root.open = true;
    byId("planTree").replaceChildren(root);
}

function requirementTable(requirements) {
    const table = node("table");
    const headings = node("tr");
    for (const label of ["Item", "Gross", "Total stock", "Reserved", "Available", "Allocated", "Shortage", "Produce", "Procure", "Sourcing"]) {
        const cell = node("th", label);
        cell.scope = "col";
        headings.append(cell);
    }
    table.createTHead().append(headings);
    const body = table.createTBody();
    for (const item of requirements) {
        const row = body.insertRow();
        row.append(node("td", name(item)), ...[item.grossRequired, item.stockTotal, item.stockReserved, item.stockAvailable,
            item.stockAllocated, item.shortage, item.proposedProduction, item.proposedProcurement].map(value => node("td", amount(value))));
        const cell = node("td", itemSource(item));
        cell.append(sourcingControls(item));
        row.append(cell);
    }
    return table;
}

function recipeRow(recipe) {
    const detail = node("details");
    detail.id = `plan-recipe-${recipe.blueprintTypeId}-${recipe.activity}`;
    const availability = recipe.blueprint.uncoveredRuns ? `${amount(recipe.blueprint.uncoveredRuns)} runs lack modeled blueprint capacity` :
        "Modeled blueprint capacity covers runs";
    detail.append(node("summary", `${activityNames[recipe.activity]} · ${recipe.blueprintName ?? recipe.blueprintTypeId} · ${amount(recipe.runs)} runs · ${availability}`),
        node("p", `${amount(recipe.baseDurationSeconds)} base activity seconds`));
    for (const [heading, lines] of [
        ["Job batches", recipe.blueprint.batches.map(batch => `${amount(batch.runs)} runs · ${batch.kind}${batch.me === null ? "" : ` · ME ${batch.me}%`}${batch.location ? ` · ${batch.location}` : ""}`)],
        ["Outputs", recipe.products.map(item => `${name(item)} · ${amount(item.produced)} produced · ${amount(item.surplus)} surplus`)],
        ["Materials", recipe.materials.map(item => `${name(item)} · ${amount(item.adjustedQuantity)} adjusted · ${amount(item.baseQuantity)} base`)]
    ]) {
        const list = node("ul");
        list.append(...lines.map(line => node("li", line)));
        detail.append(node("h3", heading), list);
    }
    return detail;
}

function render(plan) {
    const items = new Map(plan.requirements.map(item => [item.typeId, item]));
    const recipes = new Map(plan.production.map(recipe => [recipe.id, recipe]));
    byId("planTitle").textContent = `${name(plan.target)} × ${amount(plan.target.quantity)}`;
    byId("planSummary").textContent = `SDE build ${plan.catalog.build} · ${amount(plan.totalBaseDurationSeconds)} base activity seconds` +
        (plan.blueprintsReady ? "" : " · Blueprint coverage incomplete") + (plan.supplyComplete ? "" : " · Inventory-only requirements uncovered");
    byId("planRequirements").replaceChildren(requirementTable(plan.requirements));
    renderTree(plan, items, recipes);
    byId("planProduction").replaceChildren(...(plan.production.length ? plan.production.map(recipeRow) : [node("p", "No internal production required.")]));
    byId("planSurplus").replaceChildren(...(plan.surplus.length ? plan.surplus.map(item => node("li", `${name(item)} · ${amount(item.quantity)} surplus`)) : [node("li", "No surplus.")]));
    byId("planSkills").replaceChildren(...(plan.requiredSkills.length ? plan.requiredSkills.map(item => node("li", `${name(item)} · level ${item.level}`)) : [node("li", "No skills listed for selected activities.")]));
    const warnings = byId("planWarnings");
    warnings.hidden = !plan.warnings.length;
    warnings.querySelector("summary").textContent = `Warnings (${plan.warnings.length})`;
    warnings.querySelector("ul").replaceChildren(...plan.warnings.map(issue => node("li", (issue.typeId === undefined ? "" :
        `${name(items.get(issue.typeId) ?? { typeId: issue.typeId })} · `) + issue.message)));
    byId("planAssumptions").replaceChildren(...Object.values(plan.assumptions).filter(value => typeof value === "string").map(value => node("li", value)));
    workbench.render(plan);
    result.hidden = false;
}

form.onsubmit = async event => {
    event.preventDefault();
    const version = ++planVersion;
    status.textContent = "Calculating production requirements…";
    try {
        const input = { typeId: Number(form.elements.typeId.value), quantity: form.elements.quantity.valueAsNumber,
            defaultStrategy: form.elements.strategy.value, assumedME: form.elements.me.valueAsNumber,
            useStock: form.elements.stock.checked, overrides: [...overrides.values()],
            advanced: form.elements.advancedJobs.checked ? workbench.configuration() : undefined };
        const plan = await api("production-plan", input);
        if (version !== planVersion) return;
        render(plan);
        lastPlanInput = structuredClone(input);
        status.textContent = "";
    } catch (error) {
        if (version === planVersion) {
            status.textContent = error.message + (result.hidden ? "" : " The previous successful plan is still shown.");
        }
    }
};
resetOverrides.onclick = () => {
    overrides.clear();
    resetOverrides.hidden = true;
    form.requestSubmit();
};

const draft = byId("projectDraft");
const draftForm = byId("projectDraftForm");
byId("createProject").onclick = () => {
    if (!lastPlanInput) return;
    draftForm.elements.name.value = byId("planTitle").textContent.slice(0, 120);
    byId("projectDraftFeedback").textContent = "";
    draft.showModal();
};
byId("dismissProjectDraft").onclick = () => draft.close();
draftForm.onsubmit = async event => {
    event.preventDefault();
    const submit = draftForm.querySelector("[type=submit]");
    submit.disabled = true;
    try {
        const project = await api("projects", { name: draftForm.elements.name.value, category: "manufacturing_campaign", plan: lastPlanInput });
        location.href = `/projects.html?id=${encodeURIComponent(project.id)}`;
    } catch (error) { byId("projectDraftFeedback").textContent = error.message; }
    finally { submit.disabled = false; }
};
