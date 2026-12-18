const outcomes = {
    insufficient_commitments: "Reserve the remaining compatible committed quantity. Check physical stock separately.",
    no_exact_combination: "Compatible commitments cover the quantity, but no whole-line combination fits. Resize the reservations or select suitable lines.",
    search_limit: "Exact selection reached its search limit. Select whole reservations explicitly or resize them.",
    invalid_selection: "Choose distinct, compatible reserved lines that exactly cover every required material."
};

const maxStates = 4096;
const maxSteps = 16384;
// Match the order material key using the same ASCII case fold as SQLite COLLATE NOCASE.
const orderKey = name => name?.replace(/[A-Z]/g, char => char.toLowerCase());

function exactLines(lines, target, budget) {
    const single = lines.find(line => line.amount === target);
    if (single) return { lines: [single.id] };
    let remaining = target;
    const greedy = [];
    for (const line of lines) {
        if (line.amount > remaining) continue;
        greedy.push(line.id);
        remaining -= line.amount;
        if (!remaining) return { lines: greedy };
    }

    const states = new Map([[0n, null]]);
    for (const line of lines) {
        const previous = [...states];
        for (const [sum, path] of previous) {
            if (--budget.steps < 0) return { code: "search_limit" };
            const next = sum + line.amount;
            if (next > target || states.has(next)) continue;
            if (next === target) {
                const ids = [line.id];
                for (let node = path; node; node = node.previous) ids.push(node.id);
                return { lines: ids.reverse() };
            }
            if (states.size >= maxStates) return { code: "search_limit" };
            states.set(next, { id: line.id, previous: path });
        }
    }
    return { code: "no_exact_combination" };
}

export function transferSelection(materials, allocations, taskId, explicit, planRevision, truncated = false) {
    const required = new Map(materials.map(material => [material.typeId, orderKey(material.name)]));
    const selected = explicit === undefined ? null : new Set(explicit);
    const groups = new Map();
    let matched = 0;
    for (const row of allocations) {
        if (row.kind !== "stock" || row.status !== "reserved" || row.orderId !== null || row.planRevision !== planRevision ||
            (row.taskId !== null && row.taskId !== taskId) || !required.has(row.typeId) || (selected && !selected.has(row.id))) continue;
        if (required.get(row.typeId) !== undefined && orderKey(row.stockName) !== required.get(row.typeId)) continue;
        if (!groups.has(row.typeId)) groups.set(row.typeId, []);
        groups.get(row.typeId).push({ ...row, amount: BigInt(row.quantity) });
        matched++;
    }
    const picked = [];
    const issues = [];
    const budget = { steps: maxSteps };
    const issue = (code, typeId = null, quantity = null) => ({ code, typeId, quantity, message: outcomes[code] });
    if (selected && (selected.size !== explicit.length || selected.size !== matched)) {
        return { outcome: "invalid_selection", picked: [], issues: [issue("invalid_selection")] };
    }
    for (const material of materials) {
        const target = BigInt(material.quantity);
        const lines = (groups.get(material.typeId) ?? []).sort((a, b) =>
            Number(b.taskId !== null) - Number(a.taskId !== null) || a.id.localeCompare(b.id));
        const total = lines.reduce((sum, row) => sum + row.amount, 0n);
        let result;
        if (selected) result = total === target ? { lines: lines.map(row => row.id) } : { code: "invalid_selection" };
        else if (total < target) result = { code: truncated ? "search_limit" : "insufficient_commitments" };
        else {
            result = exactLines(lines.filter(row => row.amount <= target), target, budget);
            if (truncated && result.code === "no_exact_combination") result.code = "search_limit";
        }
        if (result.lines) picked.push(...result.lines);
        else issues.push(issue(result.code, material.typeId,
            result.code === "insufficient_commitments" ? Number(target - total) : null));
    }
    return { outcome: issues[0]?.code ?? "exact", picked: issues.length ? [] : picked, issues };
}
