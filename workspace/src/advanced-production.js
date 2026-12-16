import { industryReference } from "./industry-cache.js";
import { marketQuotes, marketRegion } from "./industry-market.js";
import { facilities } from "./production-facilities.js";
import { calculateCosts } from "./production-cost.js";
import { productionData } from "./production-data.js";
import { buildJobs, jobParameters } from "./production-jobs.js";
import { calculateProduction } from "./production-planner.js";
import { producerCapacity, scheduleProduction } from "./production-schedule.js";

export async function advancedProduction(db, member, input, now = Date.now()) {
    const profiles = await facilities(db, member.corporation);
    const options = jobParameters(input.advanced, profiles);
    const plan = await calculateProduction(productionData(db, member.corporation), input, buildJobs(profiles, options));
    const ids = plan.requirements.map(row => row.typeId);
    const asOf = new Date(now).toISOString();
    const [capacity, reference, market] = await Promise.all([
        producerCapacity(db, member.corporation, options.pools, now),
        industryReference(db, ids, [...new Set(profiles.filter(profile =>
            Object.values(options.selected).includes(profile.id)).map(profile => profile.systemId))], asOf),
        marketQuotes(db, marketRegion(input.advanced.costs?.marketRegionId), ids, asOf)
    ]);
    reference.market = market;
    const scheduled = scheduleProduction(plan, profiles, capacity, options, member, now);
    const costs = calculateCosts(plan, scheduled.jobs, profiles, reference, input.advanced.costs);
    const installation = new Map(costs.jobs.map(cost => [cost.jobId, cost.installationCost]));
    const jobGroups = plan.production.map(({ jobs, ...recipe }) => ({ ...recipe, jobIds: jobs.map(job => job.id) }));
    const scheduleByRecipe = new Map();
    for (const job of scheduled.jobs) {
        const state = scheduleByRecipe.get(job.recipeId) ?? { capacityConfirmed: true, eligibleProducers: 0 };
        state.capacityConfirmed &&= job.proposed !== null;
        state.eligibleProducers = Math.max(state.eligibleProducers, job.producers.eligible);
        scheduleByRecipe.set(job.recipeId, state);
    }
    for (const comparison of costs.comparisons) {
        const recipeId = plan.requirements.find(row => row.typeId === comparison.typeId)?.productionId;
        Object.assign(comparison, scheduleByRecipe.get(recipeId));
    }
    return { ...plan, production: jobGroups, jobs: scheduled.jobs.map(job => ({ ...job, installationCost: installation.get(job.id) })),
        facilityProfiles: profiles, schedule: scheduled.schedule, costs,
        assumptions: { ...plan.assumptions,
            timing: "Production jobs use blueprint TE, listed character time skills, and manually scoped facility bonuses. Durations round up to whole seconds for planning. Advanced science skills, implants and exact in-game queue time are excluded.",
            runLimit: "Jobs use the configured run ceiling and a conservative 30-day modeled limit, allowing at least one run. Blueprint copies cannot exceed their recorded licensed runs. SDE maximum production limit is a copying limit.",
            scheduling: scheduled.schedule.assumptions, valuation: costs.assumptions } };
}
