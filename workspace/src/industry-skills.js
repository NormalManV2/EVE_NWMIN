import { Problem } from "./http.js";

const groups = [268, 270, 1218]; // Production, Science, Resource Processing
export const skillScope = "esi-skills.read_skills.v1";

async function esi(path, options = {}) {
    const response = await fetch("https://esi.evetech.net" + path, { ...options,
        headers: { "X-Compatibility-Date": "2025-12-16", "User-Agent": "EVENWMIN/2.0", ...options.headers } });
    if (!response.ok) throw new Problem(503, "EVE skill data is unavailable. Your profile was kept. Try importing again.");
    return response.json();
}

export async function industrySkills(pilot, token, poolSkills = []) {
    const [character, ...catalog] = await Promise.all([
        esi("/characters/" + pilot + "/skills", { headers: { Authorization: "Bearer " + token } }),
        ...groups.map(group => esi("/universe/groups/" + group))
    ]);
    const relevant = new Set(catalog.flatMap(group => {
        if (!Array.isArray(group.types)) throw new Problem(503, "Incomplete skill catalog.");
        return group.types;
    }));
    // Resolve only the additional names requested by this corporation's pools.
    for (let i=0;i<poolSkills.length;i+=500) {
        const ids=await esi("/universe/ids", {method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify(poolSkills.slice(i,i+500))});
        for (const type of ids.inventory_types ?? []) relevant.add(type.id);
    }
    const active = character.skills.filter(skill => relevant.has(skill.skill_id) && skill.active_skill_level > 0);
    if (!active.length) return {};
    const names = await esi("/universe/names", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(active.map(skill => skill.skill_id)) });
    const byId = new Map(names.map(type => [type.id, type.name]));
    return Object.fromEntries(active.map(skill => {
        const name = byId.get(skill.skill_id);
        if (!name) throw new Problem(503, "Incomplete skill names. Try importing again.");
        return [name, skill.active_skill_level];
    }));
}
