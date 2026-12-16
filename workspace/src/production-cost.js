import { Problem } from "./http.js";
import { ceil, decimal, formatDecimal, halfUp, percent, roundISK, SCALE } from "./industrial-math.js";
import { object, whole } from "./production-facilities.js";

const methods = ["manual", "marketBuy", "marketSell", "esiAverage", "esiAdjusted"];
const costFields = ["manual", "marketBuy", "marketSell", "acquisition", "replacement", "adjusted"];
const hundred = 100n * SCALE;
const printed = value => value === null ? null : formatDecimal(value);
const optional = (value, label) => value == null ? null : decimal(value, label);
const rate = (value, label) => value == null ? null : decimal(value, label, SCALE);

function costOptions(input) {
    object(input, "cost inputs");
    const marketMethod = input.marketMethod ?? "manual";
    const inventoryBasis = input.inventoryBasis ?? "replacement";
    const allowStale = input.allowStale ?? false;
    if (!methods.includes(marketMethod) || !["replacement", "acquisition"].includes(inventoryBasis) || typeof allowStale !== "boolean") {
        throw new Problem(400, "Choose a supported price method and inventory basis.");
    }
    const rows = input.prices ?? [];
    if (!Array.isArray(rows) || rows.length > 500) throw new Problem(400, "Enter at most 500 price rows.");
    const prices = new Map();
    for (const row of rows) {
        object(row, "price row");
        const id = whole(row.typeId, 0, 2147483647, "price item ID");
        if (prices.has(id)) throw new Problem(400, "Price item IDs must be unique.");
        prices.set(id, Object.fromEntries(costFields.map(key => [key, optional(row[key], `${key} price`)])));
    }
    const indices = object(input.systemIndices ?? {}, "manual system indices");
    const salesTax = input.salesTax == null ? null : percent(input.salesTax);
    const brokerFee = percent(input.brokerFee ?? "0");
    if ((salesTax ?? 0n) + brokerFee >= hundred) throw new Problem(400, "Combined selling fees must be less than 100%.");
    const alpha = input.alpha ?? false;
    if (typeof alpha !== "boolean") throw new Problem(400, "Select a valid clone type.");
    return { marketMethod, inventoryBasis, allowStale, prices, salesTax, brokerFee, alpha,
        blueprintSourcingCost: optional(input.blueprintSourcingCost, "blueprint sourcing cost"),
        extraExpenses: optional(input.extraExpenses, "additional expenses") ?? 0n, salePrice: optional(input.salePrice, "sale price"),
        customIndices: { manufacturing: rate(indices.manufacturing, "manufacturing index as a fraction"),
            reaction: rate(indices.reaction, "reaction index as a fraction") } };
}

export function calculateCosts(plan, jobs, profiles, reference, input = {}) {
    const options = costOptions(input);
    const facilities = new Map(profiles.map(profile => [profile.id, profile]));
    const issues = new Map();
    const staleSources = new Set();
    const issue = (code, key, details = {}) => issues.set(`${code}/${key}`, { code, ...details });
    function cached(feed, id, offset, parser) {
        const record = reference[feed].get(id);
        const value = record?.values[offset];
        if (value == null) return null;
        if (record.stale) {
            staleSources.add(feed);
            if (!options.allowStale) return null;
        }
        return parser(value);
    }

    function quote(typeId) {
        const overridden = options.prices.get(typeId);
        if (overridden?.manual != null) return { price: overridden.manual, method: "manual" };
        const method = options.marketMethod;
        if (method === "marketBuy" || method === "marketSell") {
            if (overridden?.[method] != null) return { price: overridden[method], method: `supplied ${method}` };
            const entry = reference.market?.get(typeId);
            const value = method === "marketBuy" ? entry?.bid : entry?.ask;
            if (value == null) return { price: null, method };
            if (entry.stale) staleSources.add("market");
            return { price: entry.stale && !options.allowStale ? null : decimal(value, "cached market price"), method,
                sourceAt: entry.sourceAt, region: entry.region };
        }
        const price = method === "manual" ? null :
            cached("prices", typeId, method === "esiAverage" ? 1 : 0, value => decimal(value, "ESI price"));
        return { price, method };
    }

    const rowCosts = new Map();
    const resourceValues = new Map();
    let procurement = 0n;
    let acquisition = 0n;
    let replacement = 0n;
    let acquisitionKnown = true;
    let replacementKnown = true;
    let procurementKnown = true;
    for (const row of plan.requirements) {
        if (!row.stockAllocated && !row.proposedProcurement) continue;
        const quoted = quote(row.typeId);
        const entry = options.prices.get(row.typeId);
        const purchase = row.proposedProcurement && quoted.price === null ? null : BigInt(row.proposedProcurement) * (quoted.price ?? 0n);
        const book = !row.stockAllocated ? 0n : entry?.acquisition == null ? null : BigInt(row.stockAllocated) * entry.acquisition;
        const replacementPrice = entry?.replacement ?? quoted.price;
        const stockValue = !row.stockAllocated ? 0n : replacementPrice === null ? null : BigInt(row.stockAllocated) * replacementPrice;
        if (purchase === null) { procurementKnown = false; issue("PROCUREMENT_PRICE_MISSING", row.typeId, { typeId: row.typeId }); }
        if (book === null) acquisitionKnown = false;
        if (stockValue === null) replacementKnown = false;
        if (options.inventoryBasis === "acquisition" ? book === null : stockValue === null) {
            issue("INVENTORY_PRICE_MISSING", row.typeId, { typeId: row.typeId, basis: options.inventoryBasis });
        }
        procurement += purchase ?? 0n;
        acquisition += book ?? 0n;
        replacement += stockValue ?? 0n;
        rowCosts.set(row.typeId, { typeId: row.typeId, quoteMethod: quoted.method, quotedUnitPrice: printed(quoted.price),
            ...(quoted.sourceAt ? { sourceAt: quoted.sourceAt, region: quoted.region } : {}),
            marketPurchase: printed(purchase), acquisitionValue: printed(book), replacementValue: printed(stockValue) });
        resourceValues.set(row.typeId, { purchase, stock: options.inventoryBasis === "acquisition" ? book : stockValue });
    }

    const installments = new Map();
    const jobCosts = [];
    const byActivity = { manufacturing: 0n, reaction: 0n };
    const activityIncomplete = new Set();
    let fees = 0n;
    let facilityTaxes = 0n;
    let systemCharges = 0n;
    let surcharges = 0n;
    for (const job of jobs) {
        const facility = facilities.get(job.facilityId);
        const profile = facility?.activities[job.activity];
        let eiv = 0n;
        const missingAdjustedPrices = [];
        for (const item of job.materials) {
            const price = options.prices.get(item.typeId)?.adjusted ?? cached("prices", item.typeId, 0, value => decimal(value, "ESI adjusted price"));
            if (price === null) {
                missingAdjustedPrices.push(item.typeId);
                issue("ADJUSTED_PRICE_MISSING", item.typeId, { typeId: item.typeId });
            } else eiv += BigInt(item.baseQuantity) * price;
        }
        const customIndex = options.customIndices[job.activity];
        const index = customIndex ?? (facility ? cached("systems", facility.systemId, job.activity === "reaction" ? 1 : 0,
            value => rate(value, "ESI cost index")) : null);
        if (!facility) issue("FACILITY_MISSING", job.recipeId, { recipeId: job.recipeId });
        else if (facility.security === "starter") issue("STARTER_SYSTEM_SURCHARGE_UNMODELED", facility.id, { facilityId: facility.id });
        else if (index === null) issue("SYSTEM_INDEX_MISSING", `${facility.systemId}/${job.activity}`, { systemId: facility.systemId, activity: job.activity });
        if (!facility || facility.security === "starter" || index === null || missingAdjustedPrices.length) {
            activityIncomplete.add(job.activity);
            installments.set(job.id, null);
            jobCosts.push({ jobId: job.id, installationCost: null, estimatedItemValue: missingAdjustedPrices.length ? null : printed(eiv), missingAdjustedPrices });
            continue;
        }
        const sci = roundISK(halfUp(eiv * index * (hundred - percent(profile.indexReduction)), SCALE * hundred));
        const tax = roundISK(halfUp(eiv * percent(profile.tax), hundred));
        const scc = roundISK(halfUp(eiv * 4n, 100n));
        const alphaTax = options.alpha ? roundISK(halfUp(eiv, 400n)) : 0n;
        const total = sci + tax + scc + alphaTax;
        fees += total;
        facilityTaxes += tax;
        systemCharges += sci;
        surcharges += scc + alphaTax;
        byActivity[job.activity] += total;
        installments.set(job.id, total);
        jobCosts.push({ jobId: job.id, estimatedItemValue: printed(eiv), indexSource: customIndex === null ? "ESI" : "manual",
            systemCostIndex: printed(index), systemCharge: printed(sci), facilityTax: printed(tax), scc: printed(scc),
            alphaTax: printed(alphaTax), installationCost: printed(total) });
    }

    const requirements = new Map(plan.requirements.map(row => [row.typeId, row]));
    const outputValues = new Map();
    const comparisons = [];
    for (const recipe of [...plan.production].reverse()) {
        const outputs = recipe.products.filter(row => row.used > 0);
        let buildCost = 0n;
        let valued = outputs.length === 1;
        for (const job of recipe.jobs) {
            const fee = installments.get(job.id);
            if (fee === null) valued = false;
            else buildCost += fee;
        }
        for (const material of recipe.materials) {
            const row = requirements.get(material.typeId);
            const costs = resourceValues.get(material.typeId);
            const internal = outputValues.get(row.typeId);
            if (row.unresolvedQuantity || (row.stockAllocated && costs?.stock == null) || (row.proposedProcurement && costs?.purchase == null) ||
                (row.proposedProduction && !internal)) {
                valued = false;
                continue;
            }
            const effective = BigInt(row.proposedProduction ? row.shortage : 0);
            const combined = (costs?.stock ?? 0n) + (costs?.purchase ?? 0n) +
                (internal ? halfUp(internal.cost * effective, BigInt(internal.produced)) : 0n);
            buildCost += halfUp(combined * BigInt(material.adjustedQuantity), BigInt(row.grossRequired));
        }
        if (valued) outputValues.set(outputs[0].typeId, { cost: buildCost, produced: outputs[0].produced });
        for (const output of outputs) {
            const quoted = quote(output.typeId);
            const buy = quoted.price === null ? null : quoted.price * BigInt(output.used);
            comparisons.push({ typeId: output.typeId, name: output.name, plannedUnits: output.used, produceRuns: recipe.runs,
                estimatedBuildCost: printed(valued ? buildCost : null), estimatedBuyCost: printed(buy),
                estimatedInstallationCost: printed(recipe.jobs.every(job => installments.get(job.id) !== null) ?
                    recipe.jobs.reduce((cost, job) => cost + installments.get(job.id), 0n) : null),
                estimatedBuildJobSeconds: recipe.jobs.reduce((time, job) => time + job.durationSeconds, 0),
                blueprintRunsUncovered: recipe.blueprint.uncoveredRuns,
                facilityAvailable: recipe.jobs.every(job => job.facilityId !== null),
                lowerQuotedCost: !valued || buy === null ? null : buildCost < buy ? "produce" : buildCost > buy ? "purchase" : "equal" });
        }
    }

    if (!plan.supplyComplete) issue("UNSOURCED_REQUIREMENTS", "plan");
    if (!plan.blueprintsReady && options.blueprintSourcingCost === null) issue("BLUEPRINT_SOURCING_COST_UNKNOWN", "plan");
    const complete = issues.size === 0;
    const fixed = (options.blueprintSourcingCost ?? 0n) + options.extraExpenses;
    const inventory = options.inventoryBasis === "acquisition" ? acquisition : replacement;
    const cash = procurementKnown && !activityIncomplete.size && plan.supplyComplete && (plan.blueprintsReady ||
        options.blueprintSourcingCost !== null) ? procurement + fees + fixed : null;
    const total = complete ? procurement + fees + fixed + inventory : null;
    const quantity = BigInt(plan.target.quantity);
    const proceeds = options.salePrice === null ? null : roundISK(options.salePrice * quantity);
    const salesTax = proceeds === null || options.salesTax === null ? null : roundISK(halfUp(proceeds * options.salesTax, hundred));
    const brokerRaw = proceeds === null ? null : roundISK(halfUp(proceeds * options.brokerFee, hundred));
    const broker = brokerRaw !== null && options.brokerFee > 0n && brokerRaw < 100n * SCALE ? 100n * SCALE : brokerRaw;
    const netProceeds = proceeds === null || salesTax === null ? null : proceeds - salesTax - broker;
    const profit = total === null || netProceeds === null ? null : netProceeds - total;
    const salesRounding = options.salesTax > 0n ? SCALE / 200n : 0n;
    const brokerRounding = options.brokerFee > 0n ? SCALE / 200n : 0n;
    const proportionalBreakEven = total === null || options.salesTax === null ? null : ceil((total + salesRounding + brokerRounding) * hundred,
        hundred - options.salesTax - options.brokerFee);
    const minimumBrokerBreakEven = total !== null && options.salesTax !== null && options.brokerFee > 0n ?
        ceil((total + 100n * SCALE + salesRounding) * hundred, hundred - options.salesTax) : 0n;
    const breakEvenGross = proportionalBreakEven === null ? null : proportionalBreakEven > minimumBrokerBreakEven ? proportionalBreakEven : minimumBrokerBreakEven;
    const asPercent = (numerator, denominator) => numerator === null || !denominator ? null :
        printed((numerator < 0n ? -1n : 1n) * halfUp((numerator < 0n ? -numerator : numerator) * hundred, denominator));

    return { complete, profitComplete: profit !== null, marketMethod: options.marketMethod, inventoryBasis: options.inventoryBasis,
        reference: reference.metadata, staleSources: [...staleSources], usesStalePrices: options.allowStale && staleSources.size > 0,
        issues: [...issues.values()], items: [...rowCosts.values()], jobs: jobCosts, comparisons,
        profitIssues: [...(options.salePrice === null ? ["SALE_PRICE_MISSING"] : []),
            ...(options.salesTax === null ? ["SALES_TAX_ASSUMPTION_MISSING"] : [])],
        procurement: printed(procurementKnown ? procurement : null), inventoryAcquisition: printed(acquisitionKnown ? acquisition : null),
        inventoryReplacement: printed(replacementKnown ? replacement : null), projectedCash: printed(cash), total: printed(total),
        installationCosts: { manufacturing: printed(activityIncomplete.has("manufacturing") ? null : byActivity.manufacturing),
            reaction: printed(activityIncomplete.has("reaction") ? null : byActivity.reaction),
            facilityTaxes: printed(activityIncomplete.size ? null : facilityTaxes), systemCharges: printed(activityIncomplete.size ? null : systemCharges),
            surcharges: printed(activityIncomplete.size ? null : surcharges), total: printed(activityIncomplete.size ? null : fees) },
        additionalExpenses: printed(options.extraExpenses), blueprintSourcingCost: printed(options.blueprintSourcingCost),
        costPerOutputUnit: printed(total === null ? null : halfUp(total, quantity)), grossSaleProceeds: printed(proceeds),
        marketFees: { salesTax: printed(salesTax), broker: printed(broker) }, netSaleProceeds: printed(netProceeds), profit: printed(profit),
        profitMarginPercent: asPercent(profit, proceeds), returnOnInvestmentPercent: asPercent(profit, total),
        breakEvenUnitPrice: printed(breakEvenGross === null ? null : ceil(breakEvenGross, quantity * (SCALE / 100n)) * (SCALE / 100n)),
        assumptions: "Economic cost counts external purchases, allocated stock under the selected valuation basis, and each installation once. Revenue covers the requested quantity only. Broker minimum assumes one listing when a broker rate is supplied. Make-or-buy estimates use blended internal unit costs, leave joint-output jobs unallocated, and exclude shared expenses and delivery. Surplus is not valued." };
}
