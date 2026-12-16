import { Problem } from "./http.js";
import { PlanningError } from "./production-planner.js";

const skillKey = name => name.trim().toLowerCase();
const expiryMs = 30 * 86400000;

export async function producerCapacity(db, corporation, pools, now) {
    const { results } = await db.prepare(`SELECT p.pilot,p.name,p.skills,p.source,p.updated,p.slots,p.jobs,p.untilUtc,p.base
        FROM producer_load p WHERE p.corporation=? ORDER BY p.pilot LIMIT 201`).bind(corporation).all();
    if (results.length > 200) throw new PlanningError("PRODUCER_LIMIT", "The plan exceeded its 200-profile producer limit.");
    const configured = Object.values(pools);
    const requiredPools = new Map();
    if (configured.length) {
        const { results: known } = await db.prepare(`SELECT name,requirements FROM production_pools WHERE corporation=?
            AND name IN (SELECT value FROM json_each(?))`).bind(corporation, JSON.stringify(configured)).all();
        for (const row of known) requiredPools.set(row.name.toLowerCase(), JSON.parse(row.requirements));
        if (configured.some(name => !requiredPools.has(name.toLowerCase()))) throw new Problem(400, "A selected producer pool is unavailable.");
    }
    return { requiredPools, producers: results.map(profile => ({ ...profile,
        skills: new Map(Object.entries(JSON.parse(profile.skills)).map(([name, level]) => [skillKey(name), level])),
        stale: !Number.isFinite(Date.parse(profile.updated)) || Date.parse(profile.updated) < now - expiryMs,
        free: Date.parse(profile.untilUtc) > now ? Math.max(0, (profile.slots ?? 0) - profile.jobs) : 0 })) };
}

export function eligibility(job, producers, pool) {
    const requirements = new Map();
    const skills = [...job.requiredSkills.map(skill => [skill.name, skill.level]), ...Object.entries(job.modifiers.skills), ...Object.entries(pool ?? {})];
    for (const [name, level] of skills) if (level > 0) {
        const key = name === null ? null : skillKey(name);
        requirements.set(key, Math.max(requirements.get(key) ?? 0, level));
    }
    const candidates = [];
    const counts = { eligible: 0, unknownSkills: 0, staleSkills: 0, insufficientSkills: 0, occupiedSlots: 0, availableSlots: 0 };
    for (const pilot of producers) {
        if (pilot.stale) { counts.staleSkills++; continue; }
        if ([...requirements].some(([key, level]) => pilot.skills.has(key) && pilot.skills.get(key) < level)) {
            counts.insufficientSkills++;
            continue;
        }
        if ([...requirements.keys()].some(key => !pilot.skills.has(key))) { counts.unknownSkills++; continue; }
        counts.eligible++;
        counts.occupiedSlots += pilot.jobs;
        counts.availableSlots += pilot.free;
        if (pilot.free) candidates.push(pilot);
    }
    return { candidates, counts };
}

function earliestLane(ledger, id, count, jobCount) {
    if (!ledger.has(id)) ledger.set(id, Array(Math.min(count, jobCount)).fill(0));
    const lanes = ledger.get(id);
    let index = 0;
    for (let i = 1; i < lanes.length; i++) if (lanes[i] < lanes[index]) index = i;
    return { available: lanes[index], finish: time => { lanes[index] = time; } };
}

function sumTime(a, b) {
    const total = a + b;
    if (!Number.isSafeInteger(total)) throw new PlanningError("DURATION_OVERFLOW", "The proposed schedule exceeds the safe duration range.");
    return total;
}

export function scheduleProduction(plan, facilities, capacity, options, member, now) {
    const requirements = new Map(plan.requirements.map(item => [item.typeId, item]));
    const jobCount = plan.production.reduce((total, recipe) => total + recipe.jobs.length, 0);
    const facilityMap = new Map(facilities.map(profile => [profile.id, profile]));
    const blueprintLanes = new Map();
    const facilityLanes = new Map();
    const pilotLanes = new Map();
    const groupEnds = new Map();
    const theoreticalEnds = new Map();
    const jobs = [];
    const blockers = new Set();
    for (const recipe of [...plan.production].reverse()) {
        const prerequisiteRecipeIds = [...new Set(recipe.materials.map(row => requirements.get(row.typeId))
            .filter(row => row?.proposedProduction).map(row => row.productionId))];
        const earliest = prerequisiteRecipeIds.reduce((time, id) => Math.max(time, theoreticalEnds.get(id)), 0);
        const dependencyEnds = prerequisiteRecipeIds.map(id => groupEnds.get(id));
        const allPredecessorsKnown = dependencyEnds.every(value => value !== null);
        const startAfter = allPredecessorsKnown ? Math.max(0, ...dependencyEnds) : null;
        let groupEnd = 0;
        let theoreticalEnd = 0;
        for (const job of recipe.jobs) {
            const poolName = options.pools[job.activity] ?? null;
            const { candidates, counts } = eligibility(job, capacity.producers, capacity.requiredPools.get(poolName?.toLowerCase()));
            const facility = facilityMap.get(job.facilityId);
            const slots = facility?.activities[job.activity]?.slots;
            theoreticalEnd = Math.max(theoreticalEnd, sumTime(earliest, job.durationSeconds));
            let proposed = null;
            let reason = null;
            if (!allPredecessorsKnown) reason = "PREREQUISITE_UNSCHEDULED";
            else if (job.materials.some(material => requirements.get(material.typeId)?.unresolvedQuantity)) reason = "MATERIAL_SHORTAGE";
            else if (!job.blueprint.recordId) reason = "BLUEPRINT_UNAVAILABLE";
            else if (!slots) reason = "FACILITY_CAPACITY_UNKNOWN";
            else if (!candidates.length) reason = "NO_CONFIRMED_PRODUCER";
            else {
                const blueprint = earliestLane(blueprintLanes, job.blueprint.recordId, job.blueprint.parallelUnits, jobCount);
                const facilityLane = earliestLane(facilityLanes, `${job.facilityId}/${job.activity}`, slots, jobCount);
                let chosen;
                for (const pilot of candidates) {
                    const lane = earliestLane(pilotLanes, pilot.pilot, pilot.free, jobCount);
                    const start = Math.max(startAfter, blueprint.available, facilityLane.available, lane.available);
                    const end = sumTime(start, job.durationSeconds);
                    if (end <= (Date.parse(pilot.untilUtc) - now) / 1000 && (!chosen || end < chosen.end)) chosen = { pilot, lane, start, end };
                }
                if (chosen) {
                    for (const lane of [blueprint, facilityLane, chosen.lane]) lane.finish(chosen.end);
                    const canSee = member.manager || member.pilot === chosen.pilot.pilot;
                    proposed = { startSeconds: chosen.start, endSeconds: chosen.end, producer: canSee ?
                        { pilot: chosen.pilot.pilot, name: chosen.pilot.name, source: chosen.pilot.source, base: chosen.pilot.base } : null };
                } else reason = "PRODUCER_WINDOW_TOO_SHORT";
            }
            if (reason) blockers.add(reason);
            groupEnd = proposed && groupEnd !== null ? Math.max(groupEnd, proposed.endSeconds) : null;
            jobs.push({ ...job, prerequisiteRecipeIds, producers: { ...counts, pool: poolName }, earliestTheoreticalStartSeconds: earliest,
                proposed, scheduleBlocker: reason });
        }
        groupEnds.set(recipe.id, groupEnd);
        theoreticalEnds.set(recipe.id, theoreticalEnd);
    }
    if (!plan.supplyComplete) blockers.add("MATERIAL_SHORTAGE");
    return { jobs, schedule: { asOf: new Date(now).toISOString(), criticalPathSeconds: Math.max(0, ...theoreticalEnds.values()),
        projectedDurationSeconds: blockers.size ? null : Math.max(0, ...groupEnds.values()), blockers: [...blockers],
        assumptions: "The critical path ignores resource limits. The proposed sequence uses recorded free lanes and waits for all batches of each prerequisite. Inputs and blueprints are assumed to be in place; procurement, transport and in-game facility access are unverified." } };
}
