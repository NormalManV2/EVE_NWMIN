const integer = (value, min = 0, max = 2147483647) => Number.isInteger(value) && value >= min && value <= max;
const activitiesWithProducts = new Set(["manufacturing", "reaction", "invention"]);
const activities = new Set([...activitiesWithProducts, "copying", "research_material", "research_time"]);
const entries = ["materials", "products", "skills"];

export async function readBlueprints(lines) {
    const blueprints = new Map();
    let lineNumber = 0;
    for await (const line of lines) {
        lineNumber++;
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line);
            const id = row.blueprintTypeID;
            const limit = row.maxProductionLimit ?? null;
            if (!integer(id, 1) || (limit !== null && !integer(limit)) || blueprints.has(id) ||
                !row.activities || typeof row.activities !== "object" || Array.isArray(row.activities)) throw new Error();
            const definitions = Object.entries(row.activities).sort(([a], [b]) => a.localeCompare(b)).map(([kind, activity]) => {
                if (!activities.has(kind) || !integer(activity?.time) ||
                    (activity.products !== undefined && !activitiesWithProducts.has(kind))) throw new Error();
                const requirements = entries.flatMap(entryKind => {
                    const values = activity[entryKind] ?? [];
                    return values.map((entry, position) => {
                        const amount = entryKind === "skills" ? entry.level : entry.quantity;
                        const validAmount = entryKind === "skills" ? integer(amount, 0, 5) : integer(amount, 1);
                        const probability = entry.probability ?? null;
                        if (!integer(entry.typeID) || !validAmount || (probability !== null &&
                            (kind !== "invention" || entryKind !== "products" || !Number.isFinite(probability) ||
                            probability < 0 || probability > 1))) throw new Error();
                        return [entryKind, position, entry.typeID, amount, probability];
                    });
                });
                return [kind, activity.time, requirements];
            });
            blueprints.set(id, [id, limit, definitions]);
        } catch {
            throw new Error(`Invalid or duplicate SDE blueprint on line ${lineNumber}.`);
        }
    }
    if (!blueprints.size) throw new Error("The SDE blueprint catalog is empty.");
    return [...blueprints.values()].sort(([a], [b]) => a - b);
}

export function blueprintTables(blueprints) {
    return [
        ["sde_blueprints", "type_id", blueprints.map(([id, limit]) => [id, limit])],
        ["sde_blueprint_activities", "blueprint_type_id, activity", blueprints.flatMap(([id, , activities]) =>
            activities.map(([kind, duration]) => [id, kind, duration]))],
        ["sde_blueprint_entries", "blueprint_type_id, activity, kind, position", blueprints.flatMap(([id, , activities]) =>
            activities.flatMap(([kind, , entries]) => entries.map(entry => [id, kind, ...entry])))]
    ];
}
