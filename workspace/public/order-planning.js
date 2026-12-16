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

function describeCosts(parent, estimate, actual) {
    const cents = value => Math.round(Number(value ?? 0) * 100);
    const isk = value => (value / 100).toLocaleString(undefined, {minimumFractionDigits: 2, maximumFractionDigits: 2}) + " ISK";
    const compare = (title, planned, recorded) => {
        const pieces = [title];
        if (estimate) pieces.push("estimated " + isk(planned));
        if (actual) pieces.push("actual " + isk(recorded));
        if (estimate && actual) pieces.push("difference " + isk(recorded - planned));
        line(parent, pieces.join(" · "));
    };
    if (!estimate) line(parent, "No original estimate recorded.");
    let plannedProfit = 0;
    let actualProfit = 0;
    for (const key of costFields) {
        const planned = cents(estimate?.[key]);
        const recorded = cents(actual?.[key]);
        const sign = key === "Sale proceeds" ? 1 : -1;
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
    let counts=[],current;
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
            for(const entry of entries)line(list,`${entry.item} · ${entry.previous} → ${entry.quantity} · ${entry.actor} · ${entry.reason} · ${entry.at}`);
            if(!entries.length)line(list,"No adjustments recorded.");
        }catch(error){line(list,error.message);}
    };
    el("actualForm").onsubmit=async e=>{
        e.preventDefault();
        try{
            await api("orders/"+current.id,{revision:current.revision,operation:"actual",costs:readCosts(e.currentTarget)});
            el("ledger").close();
            await refresh();
        }catch(error){el("actualForm").querySelector("[role=alert]").textContent=error.message;}
    };
    return (order,actions)=>{
        if(!getMember().manager && getMember().pilot!==order.requester)return;
        const reserve=["REQUESTED","APPROVED","PRODUCTION","BATCHES"].includes(order.status) && Object.keys(order.plan?.materials??{}).length;
        if(!reserve && order.status!=="COMPLETE")return;
        const button=document.createElement("button");
        button.textContent=reserve?"Reserve available stock":"Record actual costs";
        actions.append(button);
        button.onclick=async()=>{
            if(!reserve){
                current=order;
                for(const key of costFields) el("actualForm").elements[key].value=order.actual?.[key]??"";
                el("actualForm").querySelector("[role=alert]").textContent="";
                el("ledger").showModal();
                return;
            }
            try{await api("orders/"+order.id,{revision:order.revision,operation:"reserve"});await refresh();}
            catch(error){el("detail").querySelector("[role=alert]").textContent=error.message;}
        };
    };
}

