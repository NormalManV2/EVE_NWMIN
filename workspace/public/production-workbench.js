const byId = id => document.getElementById(id);
const activities = ["manufacturing", "reaction"];
const priceFields = ["manual", "marketBuy", "marketSell", "acquisition", "replacement", "adjusted"];
const amount = value => value == null ? "Unavailable" : `${value} ISK`;
const label = value => value?.replaceAll("_", " ").toLowerCase();
const item = row => row.name ?? `Type ${row.typeId}`;

export function productionWorkbench(api, node, purchaseOverride) {
    let profiles = [];
    const facilityForm = byId("facilityForm");
    const selection = facilityForm.elements.existing;
    const sets = {};
    const text = id => byId(id).value.trim();
    const lines = value => value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const scopedIds = value => value.trim().split(/\s+/).filter(Boolean).map(Number);

    for (const activity of activities) {
        const group = node("fieldset");
        group.className = "bar";
        group.append(node("legend", activity === "manufacturing" ? "Manufacturing" : "Reactions"));
        const controls = {};
        for (const [key, caption, type] of [["enabled", "Supported", "checkbox"], ["materialReduction", "Material reduction (%)", "text"],
            ["timeReduction", "Time reduction (%)", "text"], ["indexReduction", "Index charge reduction (%)", "text"],
            ["tax", "Facility tax (%)", "text"], ["slots", "Known free lanes before producer constraints", "number"],
            ["blueprintTypeIds", "Allowed blueprint IDs (space-separated, optional)", "text"]]) {
            const holder = node("label", caption);
            const input = node("input");
            input.type = type;
            controls[key] = input;
            holder.append(input);
            group.append(holder);
        }
        sets[activity] = controls;
        byId("facilityActivities").append(group);
    }

    function editFacility() {
        const profile = profiles.find(candidate => candidate.id === selection.value);
        for (const key of ["name", "structureType", "systemId", "security"]) facilityForm.elements[key].value = profile?.[key] ?? (key === "security" ? "high" : "");
        facilityForm.elements.operational.checked = profile?.operational ?? true;
        facilityForm.elements.capital.checked = profile?.capital ?? false;
        facilityForm.elements.supercapital.checked = profile?.supercapital ?? false;
        facilityForm.elements.rigs.value = (profile?.rigs ?? []).map(rig => [rig.name, rig.activity, rig.blueprintTypeIds.join(" "),
            rig.materialReduction, rig.timeReduction, rig.securityMultiplier].join(", ")).join("\n");
        for (const activity of activities) {
            const settings = profile?.activities[activity];
            for (const [key, input] of Object.entries(sets[activity])) {
                if (key === "enabled") input.checked = Boolean(settings) || (!profile && activity === "manufacturing");
                else input.value = key === "blueprintTypeIds" ? (settings?.[key] ?? []).join(" ") : settings?.[key] ?? "";
            }
        }
    }

    async function loadFacilities() {
        const result = await api("production-facilities");
        profiles = result.items;
        byId("facilityManager").hidden = !result.manager;
        for (const activity of activities) {
            const select = byId(`${activity}Facility`);
            const saved = select.value;
            select.replaceChildren(new Option("No facility selected", ""), ...profiles.filter(profile => profile.operational && profile.activities[activity])
                .map(profile => new Option(`${profile.name} · manual`, profile.id)));
            if ([...select.options].some(option => option.value === saved)) select.value = saved;
        }
        selection.replaceChildren(new Option("New facility", ""), ...profiles.map(profile => new Option(profile.name, profile.id)));
        editFacility();
    }

    selection.onchange = editFacility;
    facilityForm.onsubmit = async event => {
        event.preventDefault();
        const profile = profiles.find(candidate => candidate.id === selection.value);
        const form = facilityForm.elements;
        const submit = facilityForm.querySelector("[type=submit]");
        submit.disabled = true;
        try {
            const configured = {};
            for (const activity of activities) {
                const fields = sets[activity];
                if (!fields.enabled.checked) continue;
                configured[activity] = { materialReduction: fields.materialReduction.value.trim() || "0", timeReduction: fields.timeReduction.value.trim() || "0",
                    indexReduction: fields.indexReduction.value.trim() || "0", tax: fields.tax.value.trim() || "0",
                    slots: fields.slots.value ? fields.slots.valueAsNumber : null,
                    blueprintTypeIds: fields.blueprintTypeIds.value.trim() ? scopedIds(fields.blueprintTypeIds.value) : null };
            }
            const rigs = lines(form.rigs.value).map(line => {
                const [name, activity, ids, materialReduction, timeReduction, securityMultiplier] = line.split(",").map(part => part.trim());
                if (!ids) throw new Error("Each rig row needs a name, activity and scoped blueprint IDs.");
                return { name, activity, blueprintTypeIds: scopedIds(ids), materialReduction, timeReduction, securityMultiplier };
            });
            const saved = await api(`production-facilities${profile ? `/${profile.id}` : ""}`, { name: form.name.value,
                structureType: form.structureType.value, systemId: form.systemId.valueAsNumber, security: form.security.value,
                operational: form.operational.checked, capital: form.capital.checked, supercapital: form.supercapital.checked,
                activities: configured, rigs, revision: profile?.revision });
            await loadFacilities();
            selection.value = saved.id;
            editFacility();
            byId("facilityFeedback").textContent = "Manual facility profile saved.";
        } catch (error) {
            byId("facilityFeedback").textContent = error.message;
        } finally { submit.disabled = false; }
    };

    function referenceStatus(feeds) {
        byId("referenceStatus").textContent = ["prices", "systems"].map(key => {
            const entry = feeds[key];
            return `${key === "prices" ? "Prices" : "System indices"} ${entry?.missing ? "not cached" :
                `${entry?.stale ? "stale" : "current"} · ${entry?.sourceAt?.replace("T", " ").slice(0, 16)} UTC`}`;
        }).join(" | ");
    }

    byId("refreshReference").onclick = async event => {
        event.target.disabled = true;
        try {
            const result = await api("industry-reference/refresh", {});
            referenceStatus(result.feeds);
            if (Object.values(result.outcomes).includes("unavailable")) byId("referenceStatus").textContent += " · ESI refresh unavailable.";
        } catch (error) { byId("referenceStatus").textContent = error.message; }
        finally { event.target.disabled = false; }
    };
    byId("refreshMarket").onclick = async event => {
        event.target.disabled = true;
        const regionId = byId("marketRegion").valueAsNumber;
        const typeId = byId("marketType").valueAsNumber || Number(byId("planForm").elements.typeId.value);
        try {
            if (!regionId || !typeId) throw new Error("Enter a market region and select or enter an item type ID.");
            const { outcome, quote } = await api("industry-reference/market-quote", { regionId, typeId });
            byId("marketStatus").textContent = quote ? `Type ${typeId} · bid ${amount(quote.bid)} · ask ${amount(quote.ask)} · ` +
                `${quote.sourceAt.replace("T", " ").slice(0, 16)} UTC${quote.stale ? " · stale" : ""} · ${label(outcome)}` : label(outcome);
        } catch (error) { byId("marketStatus").textContent = error.message; }
        finally { event.target.disabled = false; }
    };

    const panels = [...document.querySelectorAll("[data-view]")];
    function switchView(selected) {
        for (const panel of panels) panel.hidden = panel.dataset.view !== selected;
        for (const button of byId("planningViews").children) button.setAttribute("aria-pressed", String(button.textContent === selected));
    }
    for (const panel of panels) {
        const button = node("button", panel.dataset.view);
        button.type = "button";
        button.onclick = () => switchView(panel.dataset.view);
        byId("planningViews").append(button);
    }
    switchView("Dependencies");

    function configuration() {
        const prices = lines(text("jobPrices")).map(line => {
            const [id, ...values] = line.split(",").map(part => part.trim());
            if (!/^\d+$/.test(id) || values.length > priceFields.length) throw new Error("Enter a type ID and up to six price columns per row.");
            return { typeId: Number(id), ...Object.fromEntries(priceFields.flatMap((key, index) => values[index] ? [[key, values[index]]] : [])) };
        });
        return { facilityIds: Object.fromEntries(activities.filter(key => text(`${key}Facility`)).map(key => [key, text(`${key}Facility`)])),
            pools: Object.fromEntries(activities.filter(key => text(`${key}Pool`)).map(key => [key, text(`${key}Pool`)])),
            maxRunsPerJob: byId("maximumRuns").valueAsNumber, assumedTE: byId("assumedTE").valueAsNumber,
            skills: { industry: byId("industrySkill").valueAsNumber, advancedIndustry: byId("advancedIndustrySkill").valueAsNumber, reactions: byId("reactionsSkill").valueAsNumber },
            costs: { prices, marketMethod: text("priceMethod"), inventoryBasis: text("inventoryBasis"),
                marketRegionId: byId("marketRegion").value ? byId("marketRegion").valueAsNumber : null,
                salePrice: text("salePrice") || null, salesTax: text("salesTax") || null, brokerFee: text("brokerFee") || "0",
                extraExpenses: text("extraExpenses") || "0", blueprintSourcingCost: text("blueprintSourcingCost") || null,
                alpha: byId("cloneAlpha").checked, allowStale: byId("allowStale").checked,
                systemIndices: { manufacturing: text("manufacturingIndex") || null, reaction: text("reactionIndex") || null } } };
    }

    function list(entries) {
        const container = node("ul");
        container.append(...entries.map(value => node("li", value)));
        return container;
    }
    function breakdown(id, values) { byId(id).replaceChildren(list(values.map(([key, value]) => `${key} · ${amount(value)}`))); }
    function jobTitle(job) { return `${job.outputs.map(output => `${item(output)} × ${output.quantity}`).join(", ")} · ${job.activity} · ${job.runs} runs`; }

    function render(plan) {
        const { costs, jobs, schedule } = plan;
        if (!jobs) {
            for (const id of ["advancedJobs", "advancedBlueprints", "advancedCapacity", "advancedSchedule", "advancedCosts", "advancedProfit", "advancedCompare"]) {
                byId(id).replaceChildren(node("p", "Enable proposed jobs to calculate this view."));
            }
            return;
        }
        const facility = id => plan.facilityProfiles.find(profile => profile.id === id)?.name ?? "No selected facility";
        byId("advancedJobs").replaceChildren(...jobs.map(job => {
            const details = node("details");
            details.append(node("summary", jobTitle(job)), node("p", `Blueprint ${job.blueprintTypeId} · ${job.durationSeconds} seconds · installation ${amount(job.installationCost)}`),
                node("p", `Prerequisites · ${job.prerequisiteRecipeIds.join(", ") || "None"}`),
                list(job.materials.map(row => `${item(row)} · ${row.quantity} adjusted / ${row.baseQuantity} base`)));
            return details;
        }));
        byId("advancedBlueprints").replaceChildren(list(plan.production.map(recipe =>
            `${recipe.blueprintName ?? recipe.blueprintTypeId} · ${recipe.runs} planned runs · ${recipe.blueprint.uncoveredRuns} uncovered · ` +
            recipe.blueprint.batches.map(batch => `${batch.kind} ${batch.runs} runs${batch.me == null ? "" : `, ME ${batch.me}%`}${batch.location ? ` at ${batch.location}` : ""}`).join("; "))));
        byId("advancedCapacity").replaceChildren(list(jobs.map(job => `${jobTitle(job)} · ${facility(job.facilityId)} · ` +
            `${job.producers.eligible} eligible, ${job.producers.availableSlots} free / ${job.producers.occupiedSlots} occupied slots, ` +
            `${job.producers.unknownSkills} unknown, ${job.producers.staleSkills} stale, ${job.producers.insufficientSkills} below requirements` +
            (job.proposed?.producer ? ` · ${job.proposed.producer.name}` : ""))));
        const utc = offset => new Date(Date.parse(schedule.asOf) + offset * 1000).toISOString();
        byId("advancedSchedule").replaceChildren(node("p", `Critical path ${schedule.criticalPathSeconds} s · constrained duration ${schedule.projectedDurationSeconds == null ? "unavailable" : `${schedule.projectedDurationSeconds} s`}`),
            node("p", schedule.assumptions), list(jobs.map(job => `${jobTitle(job)} · ` + (job.proposed ?
                `${utc(job.proposed.startSeconds)} to ${utc(job.proposed.endSeconds)}` : label(job.scheduleBlocker)))));
        breakdown("advancedCosts", [["Procurement", costs.procurement], ["Inventory acquisition", costs.inventoryAcquisition],
            ["Inventory replacement", costs.inventoryReplacement], ["Manufacturing installations", costs.installationCosts.manufacturing],
            ["Reaction installations", costs.installationCosts.reaction], ["Facility taxes included above", costs.installationCosts.facilityTaxes],
            ["Other expenses", costs.additionalExpenses], ["Blueprint sourcing", costs.blueprintSourcingCost],
            ["Projected cash expenditure", costs.projectedCash], ["Economic cost", costs.total], ["Cost per requested unit", costs.costPerOutputUnit]]);
        if (costs.staleSources.length || costs.issues.length) byId("advancedCosts").append(node("p", costs.usesStalePrices ?
            `Uses stale reference data · ${costs.staleSources.join(", ")}` : costs.staleSources.length ? "Stale reference values were excluded." : "Some costs are unavailable."),
        list(costs.issues.map(issue => `${label(issue.code)}${issue.typeId === undefined ? "" : ` · Type ${issue.typeId}`}${issue.systemId === undefined ? "" : ` · System ${issue.systemId}`}`)));
        const cachedQuotes = costs.items.filter(row => row.sourceAt);
        if (cachedQuotes.length) byId("advancedCosts").append(node("h3", "Regional quote inputs"), list(cachedQuotes.map(row =>
            `Type ${row.typeId} · region ${row.region} · ${amount(row.quotedUnitPrice)} · ${row.sourceAt}`)));
        breakdown("advancedProfit", [["Gross sale proceeds", costs.grossSaleProceeds], ["Sales tax", costs.marketFees.salesTax],
            ["Broker fee", costs.marketFees.broker], ["Net sale proceeds", costs.netSaleProceeds], ["Estimated profit", costs.profit],
            ["Break-even unit price", costs.breakEvenUnitPrice]]);
        byId("advancedProfit").append(node("p", `Margin ${costs.profitMarginPercent ?? "unavailable"}${costs.profitMarginPercent == null ? "" : "%"} · ROI ${costs.returnOnInvestmentPercent ?? "unavailable"}${costs.returnOnInvestmentPercent == null ? "" : "%"}`));
        if (costs.usesStalePrices || !costs.complete) byId("advancedProfit").append(node("p", costs.complete ?
            "This profitability estimate uses stale reference values." : "Profitability is unavailable while costs are incomplete. See Cost breakdown."));
        if (costs.profitIssues.length) byId("advancedProfit").append(list(costs.profitIssues.map(issue => label(issue))));
        byId("advancedCompare").replaceChildren(node("p", costs.assumptions), ...costs.comparisons.map(row => {
            const entry = node("article");
            const action = node("button", "Use purchase sourcing");
            action.type = "button";
            action.onclick = () => purchaseOverride(row.typeId);
            entry.append(node("h3", item(row)), node("p", `Make ${amount(row.estimatedBuildCost)} · buy ${amount(row.estimatedBuyCost)} · ${row.estimatedBuildJobSeconds} s direct job time · ${row.blueprintRunsUncovered} uncovered runs · ${row.capacityConfirmed ? "capacity scheduled" : "capacity unresolved"}`),
                node("p", row.lowerQuotedCost ? `Lower quoted cost · ${row.lowerQuotedCost}` : "Comparable prices unavailable."), action);
            return entry;
        }));
    }

    void loadFacilities().catch(error => { byId("referenceStatus").textContent = error.message; });
    void api("industry-reference").then(referenceStatus).catch(error => { byId("referenceStatus").textContent = error.message; });
    return { configuration, render };
}
