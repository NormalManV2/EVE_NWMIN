import { Problem } from "./http.js";

const messages = {
    manual_planning: "Review manual planning requirements on the project proposal.",
    membership: "This producer is no longer in the corporation.",
    project_inactive: "Activate the project before starting industrial work.",
    plan_revision: "Review the order against the current approved production revision.",
    prerequisites: "Complete the approved prerequisite tasks.",
    facility: "Confirm an operational facility with the approved job modifiers.",
    blueprint: "Reserve the required compatible blueprint for this job.",
    materials: "Transfer the exact approved stock inputs to this order.",
    producer_pool: "Configure an existing producer pool that covers the approved job skills.",
    producer_missing: "Join the corporation producers program.",
    stale_skills: "Refresh the producer skill snapshot.",
    required_skills: "The producer must meet all current pool skill requirements.",
    availability_missing: "Declare production capacity and availability.",
    availability_expired: "Refresh expired production availability.",
    capacity_exhausted: "The producer has no free production slot.",
    producer_capacity: "No producer currently meets the job and availability requirements.",
    order_status: "Approve the order and confirm there is unassigned production work."
};

export const eligibilityReason = code => ({ code, message: messages[code] });
export const productionUnassigned = order => `(${order}.status='APPROVED' OR (${order}.status='BATCHES' AND
    ${order}.quantity>coalesce((SELECT sum(value->>'quantity') FROM json_each(${order}.batches)),0)))`;

export const awaitingPrerequisiteCustody = order => `EXISTS (
    SELECT 1 FROM project_tasks downstream CROSS JOIN json_each(downstream.details,'$.dependencies') d
    JOIN project_tasks upstream ON upstream.corporation=downstream.corporation
        AND upstream.project_id=downstream.project_id AND upstream.id=d.value
    JOIN order_fulfillment f ON f.corporation=upstream.corporation AND f.id=upstream.order_id
    WHERE downstream.corporation=${order}.corporation AND downstream.order_id=${order}.id AND NOT f.fulfilled_order)`;

export async function industrialOrderEligibility(db, corporation, orderId, pilot) {
    const row = await db.prepare(`SELECT CASE WHEN NOT ${productionUnassigned("o")} THEN 'order_status'
        WHEN ${awaitingPrerequisiteCustody("o")} THEN 'prerequisites' ELSE i.blocker END AS blocker,
        p.pilot,p.blocker AS producer_blocker FROM industrial_order_policy i
        JOIN orders o ON o.corporation=i.corporation AND o.id=i.order_id
        LEFT JOIN industrial_order_producers p ON p.corporation=i.corporation AND p.order_id=i.order_id AND p.pilot=?
        WHERE i.corporation=? AND i.order_id=?`).bind(pilot, corporation, orderId).first();
    if (!row) return { strict: false, eligible: true, blockers: [] };
    const code = row.blocker ?? (row.pilot === null ? "producer_missing" : row.producer_blocker);
    return { strict: true, eligible: !code, blockers: code ? [eligibilityReason(code)] : [] };
}

export function requireIndustrialEligibility(result) {
    if (!result.eligible) {
        const error = new Problem(409, result.blockers[0].message);
        error.eligibility = result;
        throw error;
    }
}

export async function dispatchEligibility(db, member, orderId) {
    if (!member.manager) throw new Problem(403, "A corporation manager is required.");
    const row = await db.prepare(`SELECT o.id,i.order_id AS industrial,
        CASE WHEN NOT ${productionUnassigned("o")} THEN 'order_status'
            WHEN ${awaitingPrerequisiteCustody("o")} THEN 'prerequisites' ELSE i.blocker END AS blocker FROM orders o
        LEFT JOIN industrial_order_policy i ON i.corporation=o.corporation AND i.order_id=o.id
        WHERE o.corporation=? AND o.id=?`).bind(member.corporation, orderId).first();
    if (!row) throw new Problem(404, "Work order not found.");
    if (!row.industrial) return { strict: false };
    const { results } = row.blocker ? { results: [] } : await db.prepare(`SELECT pilot,blocker FROM industrial_order_producers
        WHERE corporation=? AND order_id=? ORDER BY pilot`).bind(member.corporation, orderId).all();
    return { strict: true, eligible: results.some(p => !p.blocker),
        blockers: row.blocker ? [eligibilityReason(row.blocker)] : [],
        producers: results.map(({ pilot, blocker }) => ({ pilot, eligible: !blocker, blockers: blocker ? [eligibilityReason(blocker)] : [] })) };
}

// Query this against the same pre-update state as the mutation or dashboard read.
export const industrialReady = (order, pilot = null) => `(NOT ${awaitingPrerequisiteCustody(order)} AND EXISTS (
    SELECT 1 FROM industrial_order_producers ip WHERE ip.corporation=${order}.corporation AND ip.order_id=${order}.id
    AND ip.blocker IS NULL ${pilot === null ? "" : `AND ip.pilot=${pilot}`}))`;

export const isIndustrial = order => `EXISTS (SELECT 1 FROM industrial_order_policy policy
    WHERE policy.corporation=${order}.corporation AND policy.order_id=${order}.id)`;

export async function industrialJobReferences(db, corporation, projectId) {
    const [holds, facilities] = await db.batch([
        db.prepare(`SELECT job_id AS jobId,task_id AS taskId,allocation_id AS allocationId,order_id AS orderId
            FROM industrial_job_blueprint_holds WHERE corporation=? AND project_id=? ORDER BY allocation_id`).bind(corporation, projectId),
        db.prepare(`SELECT DISTINCT job_id AS jobId,facility_id AS facilityId FROM industrial_job_facilities
            WHERE corporation=? AND project_id=?`).bind(corporation, projectId)
    ]);
    return { holds: holds.results, facilities: facilities.results };
}

const skillKey = name => name == null ? null : name.trim().toLowerCase();
const expiryMs = 30 * 86400000;

function jobSkills(job) {
    return [...job.requiredSkills.map(skill => [skill.name, skill.level]), ...Object.entries(job.modifiers.skills)];
}

export function poolCoversJob(job, pool) {
    const declared = new Map(Object.entries(pool ?? {}).map(([name, level]) => [skillKey(name), level]));
    return pool != null && jobSkills(job).every(([name, level]) => level <= 0 ||
        (declared.get(skillKey(name)) ?? 0) >= level);
}

export function producerSnapshot(profile, now) {
    const until = Date.parse(profile.untilUtc);
    const availability = profile.slots == null || profile.untilUtc == null ? "availability_missing" :
        !Number.isFinite(until) || until <= now ? "availability_expired" :
            profile.jobs >= profile.slots ? "capacity_exhausted" : null;
    const updated = Date.parse(profile.updated);
    return { ...profile, skills: new Map(Object.entries(JSON.parse(profile.skills)).map(([name, level]) => [skillKey(name), level])),
        stale: !Number.isFinite(updated) || updated < now - expiryMs, availability, free: availability ? 0 : profile.slots - profile.jobs };
}

export function eligibility(job, producers, pool) {
    const requirements = new Map();
    for (const [name, level] of [...jobSkills(job), ...Object.entries(pool ?? {})]) if (level > 0) {
        const key = skillKey(name);
        requirements.set(key, Math.max(requirements.get(key) ?? 0, level));
    }
    const candidates = [];
    const blocked = {};
    const counts = { eligible: 0, unknownSkills: 0, staleSkills: 0, insufficientSkills: 0, occupiedSlots: 0, availableSlots: 0 };
    for (const pilot of producers) {
        let code;
        if (pilot.stale) { counts.staleSkills++; code = "stale_skills"; }
        else if ([...requirements].some(([key, level]) => pilot.skills.has(key) && pilot.skills.get(key) < level)) {
            counts.insufficientSkills++; code = "required_skills";
        } else if ([...requirements.keys()].some(key => !pilot.skills.has(key))) {
            counts.unknownSkills++; code = "required_skills";
        } else {
            counts.eligible++;
            counts.occupiedSlots += pilot.jobs;
            counts.availableSlots += pilot.free;
            code = pilot.availability;
        }
        if (code) blocked[code] = (blocked[code] ?? 0) + 1;
        else candidates.push(pilot);
    }
    return { candidates, counts, eligible: candidates.length > 0,
        blockers: Object.entries(blocked).map(([code, count]) => ({ ...eligibilityReason(code), count })) };
}
