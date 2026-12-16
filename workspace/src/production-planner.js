import { Problem } from "./http.js";

const productionActivities = ["manufacturing", "reaction"];
const strategies = ["produce", "purchase", "inventory", "terminal"];
// EVE SDE groups in Planetary Resources (42) and Planetary Commodities (43), build 3844434.
const planetaryGroups = new Set([1032, 1033, 1034, 1035, 1040, 1041, 1042]);
const mineralGroup = 18;
const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
const recipeKey = ({ blueprintTypeId, activity }) => `${blueprintTypeId}/${activity}`;
const emptyStock = { stockTotal: 0, stockReserved: 0, stockAvailable: 0 };

export class PlanningError extends Problem {
    constructor(code, message, details = {}, status = 422) {
        super(status, message);
        this.issue = { code, message, ...details };
    }
}

function integer(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new PlanningError("INVALID_INPUT", `${label} must be an integer between ${min} and ${max}.`, {}, 400);
    }
    return value;
}

function settings(input) {
    const typeId = integer(input.typeId, "Item type ID", 0, 2147483647);
    const quantity = integer(input.quantity, "Quantity");
    const maxDepth = integer(input.maxDepth ?? 12, "Maximum depth", 1, 16);
    const maxNodes = integer(input.maxNodes ?? 300, "Maximum graph nodes", 1, 500);
    const assumedME = integer(input.assumedME ?? 0, "Assumed ME", 0, 10);
    const useStock = input.useStock ?? true;
    const defaultStrategy = input.defaultStrategy ?? "produce";
    const choices = input.overrides ?? [];
    if (typeof useStock !== "boolean" || !strategies.includes(defaultStrategy) || !Array.isArray(choices) || choices.length > 100) {
        throw new PlanningError("INVALID_INPUT", "Choose a supported sourcing strategy and at most 100 overrides.", {}, 400);
    }
    const overrides = new Map();
    for (const choice of choices) {
        const id = integer(choice?.typeId, "Override item type ID", 0, 2147483647);
        const strategy = choice.strategy ?? "produce";
        const selection = choice.blueprintTypeId !== undefined || choice.activity !== undefined;
        if (overrides.has(id) || !strategies.includes(strategy) || (selection &&
            (strategy !== "produce" || !productionActivities.includes(choice.activity)))) {
            throw new PlanningError("INVALID_OVERRIDE", `Invalid or duplicate sourcing override for type ${id}.`, { typeId: id }, 400);
        }
        overrides.set(id, { strategy, selection: selection ? recipeKey({ activity: choice.activity,
            blueprintTypeId: integer(choice.blueprintTypeId, "Blueprint type ID", 1, 2147483647) }) : null });
    }
    return { typeId, quantity, maxDepth, maxNodes, assumedME, useStock, defaultStrategy, overrides };
}

function checked(value, details) {
    if (value > maxSafe || value < 0n) {
        throw new PlanningError("QUANTITY_OVERFLOW", "A calculated quantity exceeds the safe integer range.", details);
    }
    return Number(value);
}

const add = (a, b, details) => checked(BigInt(a) + BigInt(b), details);
const multiply = (a, b, details) => checked(BigInt(a) * BigInt(b), details);
const ceilDivide = (quantity, perRun) => Number((BigInt(quantity) + BigInt(perRun) - 1n) / BigInt(perRun));

function graphLimit(code, limit, details = {}) {
    throw new PlanningError(code, `The production graph exceeded its ${limit} limit.`, details);
}

async function discover(data, snapshot, options) {
    const items = new Map();
    const recipes = new Map();
    let frontier = new Set([options.typeId]);
    let rowBudget = 6000;
    for (let depth = 0; frontier.size; depth++) {
        if (depth > options.maxDepth) graphLimit("DEPTH_LIMIT", `depth ${options.maxDepth}`);
        if (items.size + frontier.size > options.maxNodes) graphLimit("NODE_LIMIT", `${options.maxNodes}-item`);
        const rows = await data.items(snapshot, [...frontier], rowBudget + 1);
        rowBudget -= rows.length;
        if (rowBudget < 0) graphLimit("COMPLEXITY_LIMIT", "6,000 catalog rows");
        for (const row of rows) {
            const item = items.get(row.typeId) ?? { typeId: row.typeId, name: row.name,
                planetary: planetaryGroups.has(row.groupId), mineral: row.groupId === mineralGroup,
                alternatives: [], unsupportedActivities: [], excludedBlueprints: [] };
            items.set(row.typeId, item);
            if (row.blueprintTypeId === null) continue;
            if (productionActivities.includes(row.activity)) {
                const { blueprintTypeId, blueprintName, activity, unitsPerRun } = row;
                const recipes = row.blueprintPublished === 1 ? item.alternatives : item.excludedBlueprints;
                recipes.push({ blueprintTypeId, blueprintName, activity, unitsPerRun });
            } else if (!item.unsupportedActivities.includes(row.activity)) item.unsupportedActivities.push(row.activity);
        }

        const pending = new Map();
        for (const typeId of frontier) {
            const item = items.get(typeId);
            const override = options.overrides.get(typeId);
            if (typeId === options.typeId && item.name === null) {
                throw new PlanningError("UNKNOWN_TARGET", "The target item is absent from the active item catalog.", { typeId }, 404);
            }
            item.strategy = override?.strategy ?? options.defaultStrategy;
            if (item.strategy !== "produce") continue;
            const selected = override?.selection ? item.alternatives.find(candidate => recipeKey(candidate) === override.selection) : item.alternatives[0];
            if (override?.selection && !selected) {
                throw new PlanningError("INVALID_RECIPE", `The selected recipe does not produce type ${typeId}.`, { typeId });
            }
            if (!selected) continue;
            item.recipe = recipeKey(selected);
            if (!recipes.has(item.recipe)) pending.set(item.recipe, selected);
        }
        frontier = new Set();
        if (!pending.size) continue;
        const entries = await data.recipes(snapshot, [...pending.values()].map(recipe => [recipe.blueprintTypeId, recipe.activity]), rowBudget + 1);
        rowBudget -= entries.length;
        if (rowBudget < 0) graphLimit("COMPLEXITY_LIMIT", "6,000 catalog rows");
        for (const row of entries) {
            const key = recipeKey(row);
            const recipe = recipes.get(key) ?? { ...pending.get(key), key, durationSeconds: row.durationSeconds,
                maxProductionLimit: row.maxProductionLimit, materials: new Map(), products: new Map(), skills: new Map() };
            recipes.set(key, recipe);
            if (row.kind === null) continue;
            const values = recipe[row.kind];
            const previous = values.get(row.typeId)?.amount ?? 0;
            const amount = row.kind === "skills" ? Math.max(previous, row.amount) : add(previous, row.amount, { typeId: row.typeId });
            values.set(row.typeId, { typeId: row.typeId, name: row.name, amount, groupId: row.groupId });
            if (row.kind === "materials" && !items.has(row.typeId)) frontier.add(row.typeId);
        }
        for (const key of pending.keys()) if (!recipes.has(key)) {
            throw new PlanningError("CATALOG_CHANGED", "A recipe disappeared during calculation. Retry with the active catalog.", {}, 409);
        }
    }
    return { items, recipes };
}

// Recipes are vertices rather than individual products. Several demanded products can share one activity.
function productionOrder(items, recipes, root, maxDepth) {
    const vertex = id => items.get(id).recipe ?? `item/${id}`;
    const ordered = [];
    const visiting = new Set();
    function visit(key, depth) {
        if (visiting.has(key)) {
            throw new PlanningError("CYCLE", "The selected recipes create a dependency cycle.", { path: [...visiting, key] });
        }
        if (depth > maxDepth) graphLimit("DEPTH_LIMIT", `depth ${maxDepth}`, { node: key });
        if (depth + (distances.get(key) ?? 0) > maxDepth) graphLimit("DEPTH_LIMIT", `depth ${maxDepth}`, { node: key });
        if (distances.has(key)) return distances.get(key);
        visiting.add(key);
        let remaining = 0;
        for (const id of recipes.get(key)?.materials.keys() ?? []) remaining = Math.max(remaining, 1 + visit(vertex(id), depth + 1));
        visiting.delete(key);
        distances.set(key, remaining);
        ordered.push(key);
        return remaining;
    }
    const distances = new Map();
    visit(vertex(root), 0);
    return ordered.reverse();
}

async function loadStock(data, snapshot, warnings, itemIds) {
    let rows = await data.stock();
    if (rows.length > 1000 && data.scopedStock) {
        rows = await data.scopedStock(snapshot, itemIds);
        warnings.push({ code: "SCOPED_STOCK", message: "Stock checks were limited to names relevant to this plan." });
    }
    if (rows.length > 1000) graphLimit("STOCK_LIMIT", "1,000 matching stock rows");
    const names = [...new Set(rows.map(row => row.item.trim().toLowerCase()))];
    const matches = new Map((await data.stockTypes(snapshot, names)).map(row => [row.nameKey, row]));
    const balances = new Map();
    for (const row of rows) {
        const match = matches.get(row.item.trim().toLowerCase());
        if (match?.matches !== 1) {
            warnings.push({ code: match ? "AMBIGUOUS_STOCK_NAME" : "UNRESOLVED_STOCK_NAME", stockName: row.item,
                message: `Stock entry “${row.item}” was excluded because it does not identify exactly one EVE item.` });
            continue;
        }
        const balance = balances.get(match.typeId) ?? { ...emptyStock };
        const available = Math.max(0, Math.min(row.available, row.quantity));
        if (row.available !== available) warnings.push({ code: "INVALID_STOCK_BALANCE", typeId: match.typeId,
            message: `The reserved balance for “${row.item}” falls outside its recorded stock.` });
        balance.stockAvailable = add(balance.stockAvailable, available, match);
        balance.stockReserved = add(balance.stockReserved, row.quantity - available, match);
        balance.stockTotal = add(balance.stockTotal, row.quantity, match);
        balances.set(match.typeId, balance);
    }
    return balances;
}

function allocateBlueprints(recipe, holdings, runs, assumedME) {
    const eligible = holdings.filter(record => record.blueprintTypeId === recipe.blueprintTypeId &&
        (recipe.activity === "manufacturing" || record.kind === "original"));
    // Prefer an original's single batch when ME ties. Blueprint copies are individual job batches.
    eligible.sort((a, b) => (recipe.activity === "manufacturing" ? b.me - a.me : 0) ||
        Number(b.kind === "original") - Number(a.kind === "original") || (a.id < b.id ? -1 : 1));
    let uncoveredRuns = runs;
    let copyRuns = 0;
    let originalQuantity = 0;
    const batches = [];
    for (const record of eligible) {
        const original = record.kind === "original";
        if (original) originalQuantity = add(originalQuantity, record.quantity, { recipe: recipe.key });
        else copyRuns = add(copyRuns, record.remainingRuns, { recipe: recipe.key });
        const assigned = original ? uncoveredRuns : Math.min(uncoveredRuns, record.remainingRuns);
        if (assigned) batches.push({ recordId: record.id, kind: record.kind, location: record.location, runs: assigned,
            me: recipe.activity === "manufacturing" ? record.me : null, te: recipe.activity === "manufacturing" ? record.te : null,
            parallelUnits: original ? record.quantity : 1 });
        uncoveredRuns -= assigned;
    }
    if (uncoveredRuns) batches.push({ recordId: null, kind: "assumed", runs: uncoveredRuns,
        me: recipe.activity === "manufacturing" ? assumedME : null });
    return { originalQuantity, copyRuns, uncoveredRuns, batches };
}

function jobMaterials(perRun, batches, context) {
    // With only blueprint ME, the exact percentage already has at most two decimal places.
    const required = batches.reduce((total, batch) => {
        const runs = BigInt(batch.runs);
        const adjusted = (BigInt(perRun) * runs * BigInt(100 - (batch.me ?? 0)) + 99n) / 100n;
        return total + (adjusted > runs ? adjusted : runs);
    }, 0n);
    return checked(required, context);
}

export async function calculateProduction(data, input, jobBuilder) {
    const options = settings(input);
    const catalog = await data.catalog();
    if (!catalog) throw new PlanningError("CATALOG_REQUIRED", "Load a combined item and blueprint SDE release before planning.", {}, 503);
    const { build, release, snapshot } = catalog;
    const { items, recipes } = await discover(data, snapshot, options);
    const order = productionOrder(items, recipes, options.typeId, options.maxDepth);
    const warnings = [];
    const selectedBlueprints = [...new Set([...recipes.values()].map(recipe => recipe.blueprintTypeId))];
    const holdings = await data.holdings(selectedBlueprints);
    if (holdings.length > 2000) graphLimit("BLUEPRINT_LIMIT", "2,000 blueprint holdings");
    const balances = await loadStock(data, snapshot, warnings, [...items.keys()]);
    if ((await data.catalog())?.snapshot !== snapshot) {
        throw new PlanningError("CATALOG_CHANGED", "The active SDE release changed during calculation. Retry.", {}, 409);
    }
    const demand = new Map([[options.typeId, options.quantity]]);
    const ledger = new Map();
    const recipeItems = new Map();
    for (const item of items.values()) {
        if (!item.recipe) continue;
        const products = recipeItems.get(item.recipe) ?? [];
        products.push(item);
        recipeItems.set(item.recipe, products);
    }

    function allocateItem(item) {
        const { typeId, name, planetary, mineral, alternatives, unsupportedActivities, excludedBlueprints, strategy } = item;
        const grossRequired = demand.get(typeId) ?? 0;
        if (!grossRequired) return;
        const stock = balances.get(typeId) ?? emptyStock;
        const stockAllocated = options.useStock || strategy === "inventory" ? Math.min(stock.stockAvailable, grossRequired) : 0;
        const shortage = grossRequired - stockAllocated;
        const unsupportedMechanisms = [...unsupportedActivities];
        if (planetary) unsupportedMechanisms.push("planetary");
        if (mineral) unsupportedMechanisms.push("reprocessing");
        const result = { typeId, name, strategy, planetary, unsupportedActivities, unsupportedMechanisms, alternatives, excludedBlueprints, grossRequired,
            ...stock, stockAllocated, shortage, proposedProduction: 0, proposedProcurement: 0, unresolvedQuantity: 0,
            productionId: item.recipe ?? null };
        ledger.set(typeId, result);
        if (item.recipe || !shortage) return result;
        if (strategy === "inventory") {
            result.unresolvedQuantity = shortage;
            warnings.push({ code: "INVENTORY_SHORTAGE", typeId, message: "Inventory-only sourcing has an uncovered shortage." });
        } else {
            result.proposedProcurement = shortage;
            if (strategy === "produce") {
                const code = planetary ? "PLANETARY_NOT_MODELED" : mineral ? "REPROCESSING_NOT_MODELED" :
                    unsupportedActivities.length ? "UNSUPPORTED_ACTIVITY" : excludedBlueprints.length ? "UNPUBLISHED_RECIPE" : "NO_PRODUCTION_RECIPE";
                const message = planetary ? "Planetary production and extraction require external sourcing." :
                    mineral ? "Mineral sourcing through reprocessing is outside this plan." :
                    unsupportedActivities.length ? `The catalog lists unsupported output activities (${unsupportedActivities.join(", ")}).` :
                    excludedBlueprints.length ? "Only unpublished or unresolved blueprint types have a production recipe for this item." :
                    "No manufacturing or reaction recipe exists in this SDE catalog.";
                warnings.push({ code, typeId, message });
            }
        }
        if (name === null) warnings.push({ code: "UNRESOLVED_ITEM_ID", typeId, message: "The recipe refers to a type ID missing from the item table." });
        return result;
    }

    const production = [];
    const surplus = new Map();
    const skills = new Map();
    let totalBaseDurationSeconds = 0;
    for (const key of order) {
        const recipe = recipes.get(key);
        if (!recipe) {
            allocateItem(items.get(Number(key.slice("item/".length))));
            continue;
        }
        const requiredProducts = new Map();
        let runs = 0;
        for (const item of recipeItems.get(key)) {
            const row = allocateItem(item);
            if (!row) continue;
            const product = recipe.products.get(item.typeId);
            if (!product?.amount) throw new PlanningError("INVALID_RECIPE", "A selected recipe lacks a valid output.", { typeId: item.typeId });
            runs = Math.max(runs, ceilDivide(row.shortage, product.amount));
            requiredProducts.set(item.typeId, row);
        }
        if (!runs) continue;
        const context = { recipe: key };
        const blueprint = allocateBlueprints(recipe, holdings, runs, options.assumedME);
        if (blueprint.uncoveredRuns) warnings.push({ code: "BLUEPRINT_RUN_SHORTAGE", ...context,
            runs: blueprint.uncoveredRuns, message: "Some planned runs require additional blueprints and use assumed material efficiency where applicable." });
        const products = [...recipe.products.values()].map(({ typeId, name, amount }) => {
            const produced = multiply(amount, runs, { ...context, typeId });
            const required = requiredProducts.get(typeId);
            const used = required?.shortage ?? 0;
            if (required) required.proposedProduction = produced;
            const excess = produced - used;
            if (excess) surplus.set(typeId, { typeId, name, quantity: add(surplus.get(typeId)?.quantity ?? 0, excess, { typeId }) });
            return { typeId, name, unitsPerRun: amount, produced, used, surplus: excess };
        });
        const requiredSkills = [...recipe.skills.values()].map(({ typeId, name, amount: level }) => ({ typeId, name, level }));
        const jobPlan = jobBuilder?.(recipe, blueprint, requiredSkills);
        const materials = [...recipe.materials.values()].map(({ typeId, name, amount }) => {
            const baseQuantity = multiply(amount, runs, { ...context, typeId });
            const adjustedQuantity = jobPlan ? checked(jobPlan.materials.get(typeId), { ...context, typeId }) :
                recipe.activity === "manufacturing" ? jobMaterials(amount, blueprint.batches, { ...context, typeId }) : baseQuantity;
            demand.set(typeId, add(demand.get(typeId) ?? 0, adjustedQuantity, { typeId }));
            return { typeId, name, unitsPerRun: amount, baseQuantity, adjustedQuantity };
        });
        for (const skill of requiredSkills) if (!skills.has(skill.typeId) || skills.get(skill.typeId).level < skill.level) skills.set(skill.typeId, skill);
        const baseDurationSeconds = multiply(recipe.durationSeconds, runs, context);
        totalBaseDurationSeconds = add(totalBaseDurationSeconds, baseDurationSeconds, context);
        production.push({ id: key, blueprintTypeId: recipe.blueprintTypeId, blueprintName: recipe.blueprintName, activity: recipe.activity,
            runs, baseDurationSecondsPerRun: recipe.durationSeconds, baseDurationSeconds, maxProductionLimit: recipe.maxProductionLimit,
            blueprint, products, materials, requiredSkills, ...(jobPlan ? { jobs: jobPlan.jobs } : {}) });
    }

    const requirements = [...ledger.values()].sort((a, b) => a.typeId - b.typeId);
    const consolidated = { intermediateTypeIds: [], terminalTypeIds: [], stockAllocationTypeIds: [], shortageTypeIds: [] };
    for (const item of requirements) {
        if (item.proposedProduction && item.typeId !== options.typeId) consolidated.intermediateTypeIds.push(item.typeId);
        if (!item.proposedProduction) consolidated.terminalTypeIds.push(item.typeId);
        if (item.stockAllocated) consolidated.stockAllocationTypeIds.push(item.typeId);
        if (item.shortage) consolidated.shortageTypeIds.push(item.typeId);
    }
    return { complete: true, supplyComplete: requirements.every(item => !item.unresolvedQuantity),
        blueprintsReady: production.every(recipe => !recipe.blueprint.uncoveredRuns),
        target: { typeId: options.typeId, name: items.get(options.typeId).name, quantity: options.quantity }, catalog: { build, release },
        requirements, consolidated, production, surplus: [...surplus.values()].sort((a, b) => a.typeId - b.typeId),
        requiredSkills: [...skills.values()].sort((a, b) => a.typeId - b.typeId), totalBaseDurationSeconds, warnings,
        assumptions: { defaultStrategy: options.defaultStrategy, useStock: options.useStock, assumedME: options.assumedME,
            maxDepth: options.maxDepth, maxNodes: options.maxNodes,
            recipeSelection: "Among published blueprints, manufacturing comes before reaction, then lowest blueprint type ID, unless overridden.",
            batching: jobBuilder ? "Material demand uses individually rounded proposed jobs, split before expanding downstream requirements." :
                "Each allocated copy is one modeled job. Original and assumed runs are grouped by blueprint assignment. Actual runtime-based job splits may change material rounding.",
            materialEfficiency: jobBuilder ? "Manufacturing uses blueprint ME plus scoped facility modifiers. Reactions exclude blueprint ME and use only applicable facility or rig inputs." :
                "Manufacturing uses the recorded blueprint ME or assumed ME for uncovered runs. Reactions use base SDE quantities. Facility and rig modifiers are excluded.",
            productionLimit: "SDE maximum production limits describe copying, not manufacturing run capacity. Owned copies cannot exceed their recorded remaining runs.",
            surplus: "Products from the same selected activity share runs. Surplus is not credited to separate recipes or external sourcing decisions.",
            sourcing: "External procurement is a proposal. Inventory-only shortages require a sourcing change.",
            timing: "Base activity seconds are summed across all runs. This is not a schedule or an elapsed-time estimate." } };
}
