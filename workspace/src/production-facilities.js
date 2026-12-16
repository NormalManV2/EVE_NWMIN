import { Problem } from "./http.js";
import { decimal, percent, SCALE } from "./industrial-math.js";

export const activities = ["manufacturing", "reaction"];
const securityClasses = ["starter", "high", "low", "null", "wormhole"];
export const facilityIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function whole(value, min, max, label) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Problem(400, `Enter a valid ${label}.`);
    return value;
}

export function object(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Problem(400, `Enter ${label} as an object.`);
    return value;
}

function label(value, field) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 100) throw new Problem(400, `Enter ${field}.`);
    return value.trim();
}

function reduction(value) {
    const rate = value ?? "0";
    if (percent(rate) >= 100n * SCALE) throw new Problem(400, "A reduction must be less than 100%.");
    return rate;
}

function blueprintIds(ids, required = false) {
    if (ids == null && !required) return null;
    if (!Array.isArray(ids) || !ids.length || ids.length > 250) throw new Problem(400, "Enter up to 250 applicable blueprint IDs.");
    return [...new Set(ids.map(value => whole(value, 1, 2147483647, "blueprint type ID")))];
}

function normalized(input) {
    const security = input.security;
    if (!securityClasses.includes(security) || typeof input.operational !== "boolean") throw new Problem(400, "Choose security and operational status.");
    const structureType = label(input.structureType, "a structure type");
    const capital = input.capital ?? false;
    const supercapital = input.supercapital ?? false;
    if (typeof capital !== "boolean" || typeof supercapital !== "boolean" || (capital && ["starter", "high"].includes(security)) ||
        (supercapital && (security !== "null" || structureType.toLowerCase() !== "sotiyo"))) {
        throw new Problem(400, "Capital capability requires low, null, or wormhole security. Supercapitals require a suitable sovereign nullsec Sotiyo.");
    }
    const supported = {};
    for (const [activity, profile] of Object.entries(object(input.activities, "activities"))) {
        if (!activities.includes(activity) || (["starter", "high"].includes(security) && activity === "reaction")) {
            throw new Problem(400, "Select manufacturing or reactions in a non-high-security system.");
        }
        object(profile, "activity profile");
        const tax = profile.tax ?? "0";
        percent(tax);
        supported[activity] = { materialReduction: reduction(profile.materialReduction), timeReduction: reduction(profile.timeReduction),
            indexReduction: reduction(profile.indexReduction), tax,
            slots: profile.slots == null ? null : whole(profile.slots, 1, 100, "facility capacity"),
            blueprintTypeIds: blueprintIds(profile.blueprintTypeIds) };
    }
    if (!Object.keys(supported).length) throw new Problem(400, "Select at least one supported activity.");
    if (!Array.isArray(input.rigs ?? []) || (input.rigs?.length ?? 0) > 12) throw new Problem(400, "Enter up to 12 rig rules.");
    const scoped = new Set();
    const rigs = (input.rigs ?? []).map(rule => {
        object(rule, "rig rule");
        if (!Object.hasOwn(supported, rule.activity)) throw new Problem(400, "Choose a supported activity for each rig.");
        const ids = blueprintIds(rule.blueprintTypeIds, true);
        const securityMultiplier = rule.securityMultiplier ?? "1";
        const multiplier = decimal(securityMultiplier, "rig security multiplier", 10n * SCALE);
        const baseMaterial = reduction(rule.materialReduction);
        const baseTime = reduction(rule.timeReduction);
        if ([baseMaterial, baseTime].some(value => percent(value) * multiplier >= 100n * SCALE * SCALE)) {
            throw new Problem(400, "An effective rig reduction must be less than 100%.");
        }
        for (const id of ids) {
            const key = `${rule.activity}/${id}`;
            if (scoped.has(key)) throw new Problem(400, "Use one combined rig rule per activity and blueprint.");
            scoped.add(key);
        }
        return { name: label(rule.name, "a rig name"), activity: rule.activity, blueprintTypeIds: ids,
            materialReduction: baseMaterial, timeReduction: baseTime, securityMultiplier };
    });
    return { name: label(input.name, "a facility name"), structureType,
        systemId: whole(input.systemId, 1, 2147483647, "solar system ID"), security, operational: input.operational,
        capital, supercapital, activities: supported, rigs };
}

function decode(row) {
    const { profile, ...fields } = row;
    return { ...JSON.parse(profile), ...fields, source: "manual" };
}

export async function facilities(db, corporation) {
    const { results } = await db.prepare(`SELECT id,profile,updated_at AS updatedAt,revision FROM production_facilities
        WHERE corporation=? ORDER BY json_extract(profile,'$.name') COLLATE NOCASE,id LIMIT 101`).bind(corporation).all();
    if (results.length > 100) throw new Problem(422, "The corporation has more than 100 facility profiles.");
    return results.map(decode);
}

export async function saveFacility(db, member, input, id) {
    if (!member.manager) throw new Problem(403, "A workspace manager is required.");
    if (id && !facilityIdPattern.test(id)) throw new Problem(404, "Facility profile not found.");
    const profile = JSON.stringify(normalized(input));
    const now = new Date().toISOString();
    const columns = "id,profile,updated_at AS updatedAt,revision";
    if (!id) {
        const row = await db.prepare(`INSERT INTO production_facilities (corporation,id,profile,updated_at) SELECT ?,?,?,?
            WHERE (SELECT count(*) FROM production_facilities WHERE corporation=?) < 100 RETURNING ${columns}`)
            .bind(member.corporation, crypto.randomUUID(), profile, now, member.corporation).first();
        if (!row) throw new Problem(409, "The corporation has reached the facility profile limit.");
        return decode(row);
    }
    const revision = whole(input.revision, 1, Number.MAX_SAFE_INTEGER, "facility revision");
    const row = await db.prepare(`UPDATE production_facilities SET profile=?,updated_at=?,revision=revision+1
        WHERE corporation=? AND id=? AND revision=? RETURNING ${columns}`).bind(profile, now, member.corporation, id, revision).first();
    if (row) return decode(row);
    if (!await db.prepare("SELECT 1 FROM production_facilities WHERE corporation=? AND id=?").bind(member.corporation, id).first()) {
        throw new Problem(404, "Facility profile not found.");
    }
    throw new Problem(409, "Facility changed. Refresh and try again.");
}
