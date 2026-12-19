import { jobTypes, costFields } from "./job-types.js";
const el=id=>document.getElementById(id);
const form=el("orderForm");

function field(container,title,name,type="text",required=true) {
    const label=document.createElement("label");
    label.textContent=title;
    const input=document.createElement("input");
    input.name=name;
    input.type=type;
    input.required=required;
    if(type==="number") input.min="0";
    else input.maxLength=100;
    label.append(input);
    container.append(label);
    return input;
}
function costInputs(container) {
    for(const key of costFields) {
        const input=field(container,key+" (ISK)",key,"number",false);
        input.step="0.01";
        input.max="999999999999.99";
    }
}
function readCosts(parent) {
    return Object.fromEntries(costFields.map(key=>[key,parent.elements[key].value||"0"]));
}
function typeFields() {
    const kind=form.elements.kind.value;
    const holder=el("jobFields");
    holder.replaceChildren();
    for(const key of jobTypes[kind].fields) field(holder,key,key);
    if(kind==="PI"){
        const days=field(holder,"Repeat after receipt (days, 0 for once)","intervalDays","number");
        days.max="365";
        days.value="0";
    }
}
export function prepareEditor(pools) {
    form.elements.pool.replaceChildren(new Option("Open assignment",""),...pools.map(p=>new Option(p.name,p.name)));
    typeFields();
}
export function readPlan(){
    const kind=form.elements.kind.value;
    const materials=Object.create(null);
    for(const line of form.elements.materials.value.split("\n").filter(s=>s.trim())){
        const match=/^(.+?)\s+(\d+)$/.exec(line.trim());
        if(!match || Object.hasOwn(materials,match[1])) throw new Error("Check material line: "+line);
        materials[match[1]]=Number(match[2]);
    }
    return {kind,pool:form.elements.pool.value,fields:Object.fromEntries(jobTypes[kind].fields.map(k=>[k,form.elements[k].value])),
        intervalDays:Number(form.elements.intervalDays?.value||0),materials,
        estimate:costFields.some(key => form.elements[key].value !== "") ? readCosts(form) : null};
}
function line(parent,text){
    const p=document.createElement("p");
    p.textContent=text;
    parent.append(p);
}
export function describeJob(parent,o) {
    const plan=o.plan??{};
    line(parent,(plan.kind??"Manufacturing")+(plan.pool?" · "+plan.pool:""));
    for(const [key,value] of Object.entries(plan.fields??{})) line(parent,key+" · "+value);
    if(plan.intervalDays) line(parent,"Repeats every "+plan.intervalDays+" days after receipt.");
    if(o.outcome) line(parent,"Recorded output / receipt · "+o.outcome);
    if(o.batches?.length){
        const assigned=o.batches.reduce((n,b)=>n+b.quantity,0);
        const finished=o.batches.reduce((n,b)=>n+(b.done?b.quantity:0),0);
        line(parent,"Unassigned "+(o.quantity-assigned)+" · In progress "+(assigned-finished)+" · Finished "+finished);
        for(const b of o.batches) line(parent,b.name+" · "+b.quantity+" · "+(b.done?"Finished":"Assigned"));
    }
    for(const [item,needed] of Object.entries(plan.materials??{})){
        const reserved=o.reserved[item]??0;
        line(parent,item+" · required "+needed+" · allocated "+reserved+" · shortfall "+(needed-reserved));
    }
    if (plan.estimate || o.actual) describeCosts(parent, plan.estimate, o.actual);
}

function cents(value) {
    const [units, fraction = ""] = (value ?? "0").split(".");
    return BigInt(units) * 100n + BigInt(fraction.padEnd(2, "0"));
}

const separator = new Intl.NumberFormat().formatToParts(1.1).find(part => part.type === "decimal").value;
function isk(value) {
    const magnitude = value < 0n ? -value : value;
    return `${value < 0n ? "−" : ""}${(magnitude / 100n).toLocaleString()}${separator}${String(magnitude % 100n).padStart(2, "0")} ISK`;
}

function describeCosts(parent, estimate, actual) {
    const compare = (title, planned, recorded) => {
        const pieces = [title];
        if (estimate) pieces.push("estimated " + isk(planned));
        if (actual) pieces.push("recorded " + isk(recorded));
        if (estimate && actual) pieces.push("difference " + isk(recorded - planned));
        line(parent, pieces.join(" · "));
    };
    if (!estimate) line(parent, "No original estimate recorded.");
    let plannedProfit = 0n;
    let actualProfit = 0n;
    for (const key of costFields) {
        const planned = cents(estimate?.[key]);
        const recorded = cents(actual?.[key]);
        const sign = key === "Sale proceeds" ? 1n : -1n;
        plannedProfit += sign * planned;
        actualProfit += sign * recorded;
        compare(key, planned, recorded);
    }
    compare("Profit", plannedProfit, actualProfit);
}

export function setupAccounting(api,refresh,getMember){
    form.elements.kind.replaceChildren(...Object.keys(jobTypes).map(k=>new Option(k,k)));
    form.elements.kind.onchange=typeFields;
    costInputs(el("estimate"));
    costInputs(el("actualFields"));
    let counts=[],current, pendingRequest;
    async function loadStock(){
        counts=await api("stock");
        el("balances").replaceChildren();
        for(const s of counts) line(el("balances"),s.item+" · on hand "+s.quantity+" · free "+s.available+
            " · project holds "+s.projectReserved+" · work order holds "+s.orderReserved);
        if(!counts.length) line(el("balances"),"No stock recorded.");
        el("stockForm").hidden=!getMember().manager;
    }
    el("inventory").onclick=async()=>{
        el("warehouse").showModal();
        const message=el("warehouse").querySelector("[role=alert]");
        message.textContent="";
        try{await loadStock();}catch(error){message.textContent=error.message;}
    };
    el("stockForm").onsubmit=async e=>{
        e.preventDefault();
        const f=e.currentTarget.elements,item=f.namedItem("item").value.trim();
        try{
            await api("stock",{item,quantity:Number(f.quantity.value),reason:f.reason.value,
                previous:counts.find(s=>s.item.toLowerCase()===item.toLowerCase())?.quantity??0});
            await loadStock();
            el("stockForm").reset();
            el("warehouse").querySelector("[role=alert]").textContent="";
        }catch(error){el("warehouse").querySelector("[role=alert]").textContent=error.message;await loadStock();}
    };
    el("stockHistory").ontoggle=async()=>{
        if(!el("stockHistory").open)return;
        const list=el("stockHistory").querySelector("div");
        list.replaceChildren();
        try{
            const entries=await api("stock/history");
            for(const entry of entries)line(list,`#${entry.sequence} · ${entry.item} · ${entry.previous} → ${entry.quantity} · ${entry.actor} · ${entry.reason} · ${entry.at}`);
            if(!entries.length)line(list,"No adjustments recorded.");
        }catch(error){line(list,error.message);}
    };
    el("actualForm").onsubmit=async e=>{
        e.preventDefault();
        try{
            if (!costFields.some(field => e.currentTarget.elements[field].value !== "")) {
                throw new Error("Enter an expenditure amount or an explicit zero.");
            }
            const payload = { revision: current.revision, operation: "actual", costs: readCosts(e.currentTarget),
                reason: e.currentTarget.elements.reason.value.trim() };
            const key = JSON.stringify(payload);
            if (pendingRequest?.key !== key) pendingRequest = { key, id: crypto.randomUUID() };
            await api("orders/"+current.id,{...payload, requestId: pendingRequest.id});
            el("ledger").close();
            await refresh();
        }catch(error){el("actualForm").querySelector("[role=alert]").textContent=error.message;}
    };
    async function showHistory(before) {
        const list = el("expenditureHistory").querySelector("div");
        const order = current;
        try {
            const page = await api(`orders/${order.id}/expenditure${before ? `?before=${before}` : ""}`);
            if (order !== current) return;
            if (!before) list.replaceChildren();
            if (!page.items.length) line(list, "No audited expenditure events are recorded for this order.");
            for (const record of page.items) {
                line(list, `${record.classification === "corrected" ? "Corrected" : "Recorded"} by ${record.name} · ${record.at}`);
                if (record.reason) line(list, record.reason);
                for (const field of costFields) {
                    const previous = record.previous?.[field];
                    const resulting = record.resulting[field];
                    if (previous !== undefined && cents(previous) === cents(resulting)) continue;
                    line(list, `${field} · ${previous === undefined ? "" : `${isk(cents(previous))} → `}${isk(cents(resulting))}`);
                }
            }
            if (page.nextBefore) {
                const more = document.createElement("button");
                more.textContent = "Older changes";
                more.onclick = () => { more.remove(); return showHistory(page.nextBefore); };
                list.append(more);
            }
        } catch (error) {
            if (order === current) line(list, error.message);
        }
    }
    el("expenditureHistory").ontoggle = () => {
        if (el("expenditureHistory").open) void showHistory();
    };
    return (order,actions)=>{
        const member = getMember();
        const reserve = (member.manager || member.pilot === order.requester) &&
            ["REQUESTED","APPROVED","PRODUCTION","BATCHES"].includes(order.status) && Object.keys(order.plan?.materials??{}).length;
        if (order.canViewFinances) {
            const accounting = document.createElement("button");
            accounting.textContent = order.canRecordExpenditure ? order.actual ? "Correct expenditure" : "Record expenditure" : "Expenditure history";
            actions.append(accounting);
            accounting.onclick = () => {
                current=order;
                pendingRequest = null;
                const form = el("actualForm");
                form.reset();
                form.hidden = !order.canRecordExpenditure;
                form.elements.reason.required = Boolean(order.actual) || order.status !== "COMPLETE";
                for (const key of costFields) form.elements[key].value = order.actual?.[key] ?? "";
                form.querySelector("[role=alert]").textContent = "";
                const history = el("expenditureHistory");
                history.querySelector("div").replaceChildren();
                if (history.open && !order.canRecordExpenditure) void showHistory();
                history.open = !order.canRecordExpenditure;
                el("ledger").showModal();
            };
        }
        if (reserve) {
            const button = document.createElement("button");
            button.textContent = "Reserve available stock";
            actions.append(button);
            button.onclick = async () => {
                try { await api("orders/"+order.id,{revision:order.revision,operation:"reserve"}); await refresh(); }
                catch (error) { el("detail").querySelector("[role=alert]").textContent=error.message; }
            };
        }
    };
}

