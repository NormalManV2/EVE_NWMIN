import { durationForJob, jobRunLimit, materialForJob, modifiers } from "./industrial-math.js";
import { activities, facilityIdPattern, object, whole } from "./production-facilities.js";
import { PlanningError } from "./production-planner.js";
import { Problem } from "./http.js";

const skillNames = { industry: "Industry", advancedIndustry: "Advanced Industry", reactions: "Reactions" };
// Pinned Tranquility SDE ship groups. Freighters and jump freighters have different restrictions.
const capitalGroups = new Set([485, 547, 883, 1538, 4594]);
const supercapitalGroups = new Set([30, 659]);

export function jobParameters(input, facilities) {
    const config = object(input, "advanced parameters");
    const selected = object(config.facilityIds ?? {}, "facility selections");
    const pools = object(config.pools ?? {}, "producer pools");
    for (const [activity, id] of Object.entries(selected)) {
        if (!activities.includes(activity) || typeof id !== "string" || !facilityIdPattern.test(id) || !facilities.some(f => f.id === id)) {
            throw new Problem(400, "Choose a facility from your corporation's profiles.");
        }
    }
    for (const [activity, name] of Object.entries(pools)) {
        if (!activities.includes(activity) || typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > 80) {
            throw new Problem(400, "Choose a valid producer pool for each activity.");
        }
    }
    const skills = object(config.skills ?? {}, "assumed character skills");
    const maxRunsPerJob = whole(config.maxRunsPerJob ?? 1000000, 1, 1000000, "job run limit");
    const assumedTE = whole(config.assumedTE ?? 0, 0, 20, "assumed TE from 0 to 20");
    return { selected, pools, maxRunsPerJob, assumedTE, skills: Object.fromEntries(Object.entries(skillNames).map(([key, name]) =>
        [key, whole(skills[key] ?? 0, 0, 5, `${name} level from 0 to 5`)])) };
}

function safe(value, recipe) {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new PlanningError("QUANTITY_OVERFLOW", "A proposed job exceeds the safe arithmetic range.", { recipe });
    return Number(value);
}

export function buildJobs(facilities, options) {
    let jobsCount = 0;
    let materialCount = 0;
    return (recipe, blueprint, skills) => {
        const productGroups = [...recipe.products.values()].map(output => output.groupId);
        const capital = productGroups.some(group => capitalGroups.has(group));
        const supercapital = productGroups.some(group => supercapitalGroups.has(group));
        const eligibleFacilities = facilities.filter(facility => {
            const activity = facility.activities[recipe.activity];
            return facility.operational && activity && (!capital || facility.capital) && (!supercapital || facility.supercapital) &&
                (!activity.blueprintTypeIds || activity.blueprintTypeIds.includes(recipe.blueprintTypeId));
        });
        const facility = eligibleFacilities.find(f => f.id === options.selected[recipe.activity]);
        const profile = facility?.activities[recipe.activity];
        const rig = facility?.rigs.find(rule => rule.activity === recipe.activity && rule.blueprintTypeIds.includes(recipe.blueprintTypeId));
        const materials = new Map();
        const jobs = [];
        const timingSkills = recipe.activity === "manufacturing" ? ["industry", "advancedIndustry"] : ["reactions"];
        for (const batch of blueprint.batches) {
            const effects = modifiers(recipe.activity, { ...batch, te: batch.kind === "assumed" ? options.assumedTE : batch.te }, profile, rig, options.skills);
            const limit = jobRunLimit(recipe.durationSeconds, effects.time, options.maxRunsPerJob);
            for (let remaining = batch.runs; remaining > 0;) {
                if (++jobsCount > 500 || (materialCount += recipe.materials.size) > 10000) {
                    throw new PlanningError("JOB_LIMIT", "The plan exceeds 500 proposed jobs or 10,000 job materials. Reduce the quantity or raise the selected run limit.");
                }
                const runs = Math.min(limit, remaining);
                remaining -= runs;
                const required = [...recipe.materials.values()].map(({ typeId, name, amount }) => {
                    const adjusted = materialForJob(amount, runs, effects.material);
                    materials.set(typeId, (materials.get(typeId) ?? 0n) + adjusted);
                    return { typeId, name, baseQuantity: safe(BigInt(amount) * BigInt(runs), recipe.key),
                        quantity: safe(adjusted, recipe.key) };
                });
                jobs.push({ id: `${recipe.key}/${jobs.length + 1}`, recipeId: recipe.key, blueprintTypeId: recipe.blueprintTypeId,
                    activity: recipe.activity, runs, maxRuns: limit,
                    outputs: [...recipe.products.values()].map(({ typeId, name, amount }) => ({ typeId, name,
                        quantity: safe(BigInt(amount) * BigInt(runs), recipe.key) })), materials: required, requiredSkills: skills,
                    durationSeconds: safe(durationForJob(recipe.durationSeconds, runs, effects.time), recipe.key),
                    facilityId: facility?.id ?? null, eligibleFacilityIds: eligibleFacilities.map(f => f.id), capital, supercapital,
                    blueprint: { recordId: batch.recordId, location: batch.location ?? null, kind: batch.kind,
                        parallelUnits: batch.parallelUnits ?? 0, me: effects.me, te: effects.te },
                    modifiers: { facility: profile ?? null, rig: rig ?? null,
                        skills: Object.fromEntries(timingSkills.map(key => [skillNames[key], options.skills[key]])) } });
            }
        }
        return { jobs, materials };
    };
}
