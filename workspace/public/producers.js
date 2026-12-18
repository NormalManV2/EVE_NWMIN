const el = id => document.getElementById(id);
let data;
let busy = false;
let dispatch;
let dispatchRequest = 0;

function skillText(skills, separator = "\n") {
    return Object.entries(skills).sort(([a], [b]) => a.localeCompare(b)).map(([name, level]) => name + " " + level).join(separator);
}

function readSkills(id) {
    const result = new Map();
    for (const line of el(id).value.split("\n").filter(line => line.trim())) {
        const match = /^(.+?)\s+([1-5])$/.exec(line.trim());
        if (!match || result.has(match[1])) throw new Error("Check skill line: " + line);
        result.set(match[1], Number(match[2]));
    }
    return Object.fromEntries(result);
}

async function api(action = "", input) {
    const response = await fetch("/api/producers" + action, input === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input)
    });
    if (response.status === 401 || (response.status === 403 && !action)) {
        data = null;
        el("content").hidden = true;
        el("skills").value = el("identity").textContent = el("roster").textContent = "";
        throw new Error("Open the order board and sign in with your corporation character.");
    }
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
}

function ownProfile() {
    return data.profiles.find(profile => profile.pilot === data.member.pilot);
}

function options(id, choices, empty) {
    const select = el(id);
    const previous = select.value;
    select.replaceChildren(...choices.map(([label, value]) => new Option(label, value)));
    if (!choices.length) select.add(new Option(empty, ""));
    if (choices.some(([,value]) => String(value) === previous)) select.value = previous;
}

function candidates(pool) {
    const pilots = new Set(data.matches.filter(match => match.pool === pool).map(match => match.pilot));
    return data.profiles.filter(profile => pilots.has(profile.pilot));
}

function selectedOrder() { return data.orders.find(o => o.id===el("order").value); }

function skillComparison(profile, pool) {
    const levels = new Map(Object.entries(profile.skills).map(([name, level]) => [name.toLowerCase(), level]));
    return Object.entries(pool.requirements).map(([name, required]) => {
        const level = levels.get(name.toLowerCase());
        if (level === undefined) return name + " · missing data (requires " + required + ")";
        return name + " " + level + "/" + required + (level < required ? " · below minimum" : "");
    }).join(", ");
}

async function selectOrder() {
    const order=selectedOrder();
    const request = ++dispatchRequest;
    dispatch = null;
    if (order?.plan.pool) el("pool").value=order.plan.pool;
    el("pool").disabled=Boolean(order?.plan.pool);
    const remaining=order ? order.quantity-order.batches.reduce((n,b)=>n+b.quantity,0) : 0;
    el("batchQuantity").value=el("batchQuantity").max=remaining;
    el("batchQuantity").readOnly=Boolean(order?.plan.kind && order.plan.kind!=="Manufacturing");
    selectProducer();
    if (order?.industrial) {
        try {
            const result = await api("/eligibility/" + order.id);
            if (request !== dispatchRequest) return;
            dispatch = result;
            selectProducer();
        } catch (error) {
            if (request === dispatchRequest) el("readiness").replaceChildren(paragraph(error.message));
        }
    }
}

function selectProducer() {
    const pool=data.pools.find(p=>p.name===el("pool").value);
    const order=selectedOrder();
    const now=new Date().toISOString();
    const base=el("filterBase").value.trim().toLowerCase();
    const minimum=Number(el("freeSlots").value);
    const decisions = new Map((dispatch?.producers ?? []).map(result => [result.pilot, result]));
    const available = p => (!base || p.base.toLowerCase().includes(base)) &&
        (p.slots===null || (p.slots>p.jobs && p.untilUtc>now)) &&
        (!minimum || (p.slots!==null && p.slots-p.jobs>=minimum)) &&
        (!el("throughDue").checked || (order && p.untilUtc>=order.due));
    el("readiness").replaceChildren(...(order?.industrial && !dispatch ? [paragraph("Checking industrial eligibility…")] :
        dispatch?.blockers?.length ? dispatch.blockers.map(blocker => paragraph(blocker.message)) : pool ? data.profiles.map(p=>{
        const qualified = data.matches.some(match => match.pilot === p.pilot && match.pool === pool.name);
        const decision = decisions.get(p.pilot);
        const capacity=p.slots===null ? "Availability unspecified" : p.untilUtc<=now ? "Availability expired" :
            Math.max(0,p.slots-p.jobs)+" free slots · "+p.base+" through "+p.untilUtc.slice(0,16)+" UTC";
        return paragraph([p.name, decision?.blockers[0]?.message ?? (qualified ? "Qualified" : "Requirements outstanding"), capacity, skillComparison(p, pool)].join(" · "));
    }) : []));
    options("producer", candidates(el("pool").value).filter(p => available(p) && (!order?.industrial || decisions.get(p.pilot)?.eligible))
        .map(p => [p.name + " · active jobs: " + p.jobs, p.pilot]),
        "No eligible producers");
    el("assign").disabled = !order || !el("producer").value || Number(el("batchQuantity").max)<1;
}

function paragraph(text) {
    const p = document.createElement("p");
    p.textContent = text;
    return p;
}

function render() {
    const own = ownProfile();
    const manager = data.member.manager;
    el("content").hidden = false;
    el("identity").textContent = data.member.name;
    el("skills").value = skillText(own?.skills ?? {});
    el("profileStatus").textContent = own ? "Participating · " + own.source + " · " + own.updated.slice(0, 10) : "Not enrolled";
    el("saveProfile").textContent = own ? "Save manual levels" : "Join program";
    el("leave").hidden = !own;
    el("import").hidden = el("importNote").hidden = !own || !data.importEnabled;
    el("management").hidden = !manager;
    el("availability").hidden=!own;
    el("base").value=own?.base??"";
    el("slots").value=own?.slots??"";
    el("until").value=own?.untilUtc?.slice(0,16)??"";
    el("pools").replaceChildren(...data.pools.map(pool => {
        const row = document.createElement("article");
        const title = document.createElement("h3");
        title.textContent = pool.name;
        const eligible = candidates(pool.name);
        row.append(title, paragraph(skillText(pool.requirements, " · ")), paragraph(manager ?
            eligible.map(p => p.name).join(", ") || "No eligible producers" : eligible.length ? "Eligible" : "Not eligible"));
        if (!manager && own) row.append(paragraph(skillComparison(own, pool)));
        return row;
    }));
    if (!data.pools.length) el("pools").append(paragraph("No manufacturing pools have been created."));
    if (!manager) return;
    el("roster").replaceChildren(...data.profiles.map(p => {
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = p.name + " · " + p.source + " · active builds: " + p.jobs;
        details.append(summary, paragraph(skillText(p.skills, " · ") || "No skills entered."));
        return details;
    }));
    if (!data.profiles.length) el("roster").append(paragraph("No pilots have opted in."));
    const dispatchable = data.orders.filter(o => o.batches.reduce((sum, b) => sum + b.quantity, 0) < o.quantity);
    options("order", dispatchable.map(o => [o.quantity + " × " + o.item + " · " + o.due.slice(0, 16) + " UTC · " + o.id.slice(0, 8), o.id]), "No orders awaiting assignment");
    options("pool", data.pools.map(p => [p.name, p.name]), "No pools");
    selectOrder();
}

async function refresh() {
    data = await api();
    render();
}

async function run(operation) {
    if (busy) return;
    busy = true;
    el("content").inert = true;
    try {
        const message = await operation();
        await refresh();
        el("feedback").textContent = message ?? "";
    } catch (error) {
        el("feedback").textContent = error.message;
    } finally {
        el("content").inert = busy = false;
    }
}

el("profileForm").onsubmit = event => {
    event.preventDefault();
    run(async () => {
        await api("/profile", { skills: readSkills("skills"), revision: ownProfile()?.revision ?? null });
        return "Participation saved.";
    });
};
el("leave").onclick = () => run(async () => {
    await api("/leave", {});
    return "You left the program. Your skill profile was removed.";
});
el("poolForm").onsubmit = event => {
    event.preventDefault();
    run(async () => {
        await api("/pools", { name: el("poolName").value, requirements: readSkills("requirements") });
        el("poolForm").reset();
        return "Pool created.";
    });
};
el("pool").onchange = selectProducer;
el("order").onchange = selectOrder;
el("filterBase").oninput = selectProducer;
el("freeSlots").oninput = selectProducer;
el("throughDue").onchange = selectProducer;
el("availability").onsubmit=event=>{
    event.preventDefault();
    run(async()=>{
        await api("/availability",{base:el("base").value,slots:Number(el("slots").value),
            untilUtc:new Date(el("until").value+"Z").toISOString(),revision:ownProfile().revision});
        return "Availability updated.";
    });
};
el("assignment").onsubmit = event => {
    event.preventDefault();
    run(async () => {
        const order = data.orders.find(o => o.id === el("order").value);
        await api("/assign", { order: order.id, revision: order.revision, pool: el("pool").value, pilot: Number(el("producer").value),
            quantity:Number(el("batchQuantity").value) });
        return "Work assigned.";
    });
};
el("reload").onclick = () => run(() => {});
run(() => {});
