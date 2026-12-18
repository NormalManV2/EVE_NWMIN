import { Problem } from "./http.js";
import { awaitingPrerequisiteCustody, industrialOrderEligibility, industrialReady, isIndustrial, requireIndustrialEligibility } from "./industrial-eligibility.js";

function levels(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Problem(400, "Enter skill levels.");
    const entries = Object.entries(input);
    const names = new Set();
    for (const [name, level] of entries) {
        if (!/^[A-Za-z][A-Za-z0-9 '-]{0,79}$/.test(name) || name.trim() !== name ||
            names.has(name.toLowerCase()) || !Number.isInteger(level) || level < 1 || level > 5) {
            throw new Problem(400, "Use a unique skill name and a level from 1 to 5 on each line.");
        }
        names.add(name.toLowerCase());
    }
    return JSON.stringify(input);
}

function managerOnly(member) {
    if (!member.manager) throw new Problem(403, "A workspace manager is required.");
}

export async function saveProfile(db, member, input, source = "Manual") {
    const args = [member.name, levels(input.skills), source, new Date().toISOString(),
        crypto.randomUUID(), member.corporation, member.pilot];
    let saved;
    if (input.revision === null && source === "Manual") {
        saved = await db.prepare(`INSERT INTO producers(name,skills,source,updated,revision,corporation,pilot)
            VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING pilot`).bind(...args).first();
    } else if (typeof input.revision === "string") {
        saved = await db.prepare(`UPDATE producers SET name=?,skills=?,source=?,updated=?,revision=?
            WHERE corporation=? AND pilot=? AND revision=? RETURNING pilot`).bind(...args, input.revision).first();
    }
    if (!saved) throw new Problem(409, "Participation changed. Refresh before saving.");
    return {};
}

export async function leaveProgram(db, member) {
    await db.prepare("DELETE FROM producers WHERE corporation=? AND pilot=?").bind(member.corporation, member.pilot).run();
    return {};
}

export async function availability(db, member, input) {
    const {base,slots,untilUtc,revision} = input;
    if (typeof base !== "string" || !base.trim() || base.length>100 || !Number.isInteger(slots) || slots<0 || slots>100 ||
        !Number.isFinite(Date.parse(untilUtc)) || new Date(untilUtc).toISOString()!==untilUtc || Date.parse(untilUtc)<=Date.now()) {
        throw new Problem(400,"Enter a base, a capacity from 0 to 100 and a future UTC expiry.");
    }
    const row=await db.prepare("UPDATE producers SET base=?,slots=?,untilUtc=?,revision=? WHERE corporation=? AND pilot=? AND revision=? RETURNING pilot")
        .bind(base.trim(),slots,untilUtc,crypto.randomUUID(),member.corporation,member.pilot,revision).first();
    if (!row) throw new Problem(409,"Refresh your producer profile before updating availability.");
    return {};
}

export async function createPool(db, member, input) {
    managerOnly(member);
    const requirements = levels(input.requirements);
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80 || requirements === "{}") throw new Problem(400, "Enter a pool name and at least one skill.");
    const row = await db.prepare(`INSERT INTO production_pools VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING name`)
        .bind(member.corporation, name, requirements).first();
    if (!row) throw new Problem(409, "This pool name is already in use.");
    return {};
}

export async function program(db, member) {
    const corp = member.corporation;
    const ownOnly = member.manager ? "" : " AND p.pilot=?";
    const visible = member.manager ? [corp] : [corp, member.pilot];
    const [profiles, pools, matches, orders] = await Promise.all([
        db.prepare(`SELECT p.pilot,p.name,p.skills,p.revision,p.updated,p.source,p.jobs,p.base,p.slots,p.untilUtc
            FROM producer_load p WHERE p.corporation=?` + ownOnly + " ORDER BY jobs,p.name").bind(...visible).all(),
        db.prepare("SELECT name,requirements FROM production_pools WHERE corporation=? ORDER BY name").bind(corp).all(),
        db.prepare("SELECT pilot,pool FROM eligible_producers p WHERE corporation=?" + ownOnly).bind(...visible).all(),
        member.manager ? db.prepare(`SELECT id,item,quantity,revision,due,status,plan,batches,${isIndustrial("orders")} AS industrial
            FROM orders WHERE corporation=? AND
            ((coalesce(plan->>'kind','Manufacturing') NOT IN ('PI','Hauling') AND status IN ('APPROVED','BATCHES')) OR
            (plan->>'kind' IN ('PI','Hauling') AND status='READY')) ORDER BY due,id`)
            .bind(corp).all() : { results: [] }
    ]);
    return { member, profiles: profiles.results.map(p => ({ ...p, skills: JSON.parse(p.skills) })),
        pools: pools.results.map(p => ({ ...p, requirements: JSON.parse(p.requirements) })), matches: matches.results,
        orders: orders.results.map(o=>({...o,plan:JSON.parse(o.plan),batches:JSON.parse(o.batches)})) };
}

export async function assignProducer(db, manager, input, checkMembership) {
    managerOnly(manager);
    if (!Number.isSafeInteger(input.pilot) || typeof input.pool !== "string" || typeof input.order !== "string" ||
        !Number.isSafeInteger(input.revision)) throw new Problem(400, "Choose a pool, producer and approved order.");
    const key = [manager.corporation, input.pool, input.pilot];
    const order = await db.prepare("SELECT * FROM orders WHERE corporation=? AND id=? AND revision=?")
        .bind(manager.corporation, input.order, input.revision).first();
    if (!order) throw new Problem(409, "Refresh the order before assigning work.");
    if (checkMembership && await checkMembership(input.pilot) !== manager.corporation) {
        throw new Problem(409, "This producer is no longer in the corporation.");
    }
    const decision = await industrialOrderEligibility(db, manager.corporation, order.id, input.pilot);
    requireIndustrialEligibility(decision);
    const eligible = await db.prepare("SELECT name FROM eligible_producers WHERE corporation=? AND pool=? AND pilot=?")
        .bind(...key).first();
    if (!eligible) throw new Problem(409, "This pilot is no longer eligible for that pool.");
    const activity = { pilot: manager.pilot, name: manager.name, at: new Date().toISOString(),
        label: "Assigned production to " + eligible.name + " (" + input.pool + ")" };
    const plan=JSON.parse(order.plan);
    const shipping=["PI","Hauling"].includes(plan.kind);
    const batches=JSON.parse(order.batches);
    const remaining=order.quantity-batches.reduce((sum,b)=>sum+b.quantity,0);
    const quantity=input.quantity ?? remaining;
    if (!Number.isInteger(quantity) || quantity<1 || quantity>remaining ||
        ((shipping || (plan.kind && plan.kind!=="Manufacturing")) && quantity!==remaining) ||
        (plan.pool && plan.pool!==input.pool) || !(shipping ? order.status==="READY" : ["APPROVED","BATCHES"].includes(order.status))) {
        throw new Problem(409,"Check job pool, order status and remaining batch quantity.");
    }
    const split=quantity!==order.quantity || batches.length>0;
    if (split) batches.push({pilot:input.pilot,name:eligible.name,quantity,done:false});
    activity.label=(shipping?"Assigned haul":split?"Assigned batch of "+quantity:"Assigned production")+" to "+eligible.name+" ("+input.pool+")";
    const row = await db.prepare(`UPDATE orders SET assignee=?,assignedTo=?,status=?,batches=?,revision=revision+1,
        history=json_insert(history,'$[#]',json(?)) WHERE corporation=? AND id=? AND revision=?
        AND (? OR NOT ${awaitingPrerequisiteCustody("orders")})
        AND (NOT ${isIndustrial("orders")} OR ${industrialReady("orders", "?")})
        AND EXISTS(SELECT 1 FROM eligible_producers e JOIN producer_load p USING(corporation,pilot)
            WHERE e.corporation=? AND e.pool=? AND e.pilot=? AND (p.slots IS NULL OR (p.untilUtc>? AND p.jobs<p.slots))) RETURNING id`)
        .bind(split?null:input.pilot,split?null:eligible.name,shipping?"TRANSIT":split?"BATCHES":"PRODUCTION",JSON.stringify(batches),
            JSON.stringify(activity), manager.corporation, input.order, input.revision, Number(shipping), input.pilot, ...key,new Date().toISOString()).first();
    if (!row && decision.strict) requireIndustrialEligibility(await industrialOrderEligibility(db, manager.corporation, order.id, input.pilot));
    if (!row) throw new Problem(409, "The order or pool changed. Refresh and select again.");
    return row;
}
