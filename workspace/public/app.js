import { describeJob, prepareEditor, readPlan, setupAccounting } from "./order-planning.js";
import { showReceipts } from "./order-receipts.js";
import { synchronizeOrders } from "./board-sync.js";
const byId = id => document.getElementById(id);
const login = byId("login");
const editor = byId("editor");
const detail = byId("detail");
const form = byId("orderForm");
const workspaceQuery = new URLSearchParams(location.search);
const showBoard = ["orders", "stock"].includes(workspaceQuery.get("view")) || workspaceQuery.has("order");
let initialBoardView = true;
let closeCommandCenter = () => {};
const labels = {
    REQUESTED: "Requested", APPROVED: "Approved", PRODUCTION: "In production",
    READY: "Ready for pickup", TRANSIT: "In transit", DELIVERED: "Delivered",
    COMPLETE: "Delivery closed", CANCELLED: "Cancelled", BATCHES: "Split production"
};
const active = order => !["CANCELLED", "COMPLETE"].includes(order.status);
const overdue = order => active(order) && Date.parse(order.due) < Date.now();
const filters = {
    "Active orders": active,
    "My work": order => active(order) && ([order.assignee, order.requester].includes(data.member.pilot) ||
        order.batches?.some(b=>b.pilot===data.member.pilot && !b.done)),
    "PI collections": order=>active(order) && order.plan?.kind==="PI",
    "Available": order => ["APPROVED", "READY"].includes(order.status),
    "Overdue": overdue,
    "History": order => !active(order)
};
let data;
let filter = "Active orders";
let sequence = 0;
let requestId;
let selected;
let selection = 0;
let detailVersion;
let historyPages = [null];
let historyData;
let searchTimer;
let pollDelay = 30000;
let activeLimit = 40;
let nextDeadline = Infinity;
const accountingActions=setupAccounting(api,refresh,()=>data.member);

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
}

function timestamp(iso) {
    return iso.slice(0, 16).replace("T", " ") + " UTC";
}

function notice(message) {
    byId("notice").textContent = message;
    byId("notice").hidden = !message;
}

function signedOut() {
    sequence++;
    selection++;
    closeCommandCenter();
    data = null;
    historyData = null;
    historyPages = [null];
    byId("summary").replaceChildren();
    byId("actions").replaceChildren();
    for (const modal of document.querySelectorAll("dialog[open]")) modal.close();
    form.reset();
    byId("search").value = "";
    byId("board").hidden = byId("account").hidden = true;
    byId("commandCenter").hidden = byId("workspaceNavigation").hidden = true;
    login.hidden = false;
    byId("orders").replaceChildren();
}

async function api(path, payload) {
    const options = payload === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
    };
    if (path.startsWith("board/v2")) options.signal = AbortSignal.timeout(15000);
    const response = await fetch("/api/" + path, options);
    if (response.status === 401 || (path.startsWith("board") && response.status === 403)) signedOut();
    if (!response.ok) {
        const error = new Error((await response.json()).error);
        error.status = response.status;
        throw error;
    }
    return response.json();
}

const orderItem = form.elements.namedItem("item");
const orderItemSuggestions = byId("orderItemSuggestions");
let itemTimer;
let itemSearch = 0;
orderItem.addEventListener("input", () => {
    clearTimeout(itemTimer);
    const search = ++itemSearch;
    orderItemSuggestions.replaceChildren();
    const query = orderItem.value.trim();
    if (query.length < 2) return;
    itemTimer = setTimeout(async () => {
        try {
            const { items } = await api("items?q=" + encodeURIComponent(query));
            if (search !== itemSearch || !editor.open || orderItem.value.trim() !== query) return;
            const names = new Set(items.map(item => item.name).filter(name => name.length <= orderItem.maxLength));
            orderItemSuggestions.replaceChildren(...[...names].map(name => new Option(name, name)));
        } catch {
            // The order field also accepts free text when catalog lookup is unavailable.
        }
    }, 250);
});
editor.addEventListener("close", () => {
    clearTimeout(itemTimer);
    itemSearch++;
    orderItemSuggestions.replaceChildren();
});

async function refresh() {
    const version = ++sequence;
    try {
        const current = () => version === sequence;
        const board = await synchronizeOrders(api, data, current);
        if (!board || !current()) return;
        const changed = !data || data.cursor !== board.cursor || JSON.stringify(data.member) !== JSON.stringify(board.member);
        data = board;
        if (filter === "History") {
            const params = new URLSearchParams({ mode: "history", q: byId("search").value.trim() });
            if (historyPages.at(-1)) params.set("cursor", historyPages.at(-1));
            const page = await api("board/v2?" + params);
            if (!current()) return;
            if (page.reset) {
                historyPages = [null];
                historyData = null;
                return refresh();
            }
            historyData = page;
        }
        login.hidden = true;
        byId("board").hidden = byId("account").hidden = byId("workspaceNavigation").hidden = false;
        byId("pilot").textContent = data.member.name + (data.member.manager ? " · Manager" : " · Member");
        byId("sync").textContent = "Synced " + new Date().toISOString().slice(11, 19) + " UTC";
        notice("");
        if (changed || filter === "History" || Date.now() >= nextDeadline) render();
        if (detail.open) {
            await openOrder(selected, false);
        }
        if (initialBoardView) {
            initialBoardView = false;
            if (workspaceQuery.get("view") === "stock") byId("inventory").click();
            const id = workspaceQuery.get("order");
            if (id) await openOrder(id);
        }
        pollDelay = 30000;
    } catch (error) {
        if (version !== sequence || error.status === 401) return;
        pollDelay = Math.min(120000, pollDelay * 2);
        byId("sync").textContent = "Offline · Showing last sync";
        notice(error.message + " Retrying automatically.");
    }
}

function cell(title, sub, style) {
    const node = element("span", title, style);
    node.append(element("small", sub));
    return node;
}

function render() {
    if (!data) return;
    const now = Date.now();
    nextDeadline = data.orders.reduce((soonest, order) => {
        const due = Date.parse(order.due);
        return due > now ? Math.min(soonest,due) : soonest;
    },Infinity);
    const tabs = byId("filters");
    tabs.replaceChildren();
    for (const [title, matches] of Object.entries(filters)) {
        const button = element("button", title);
        if (title !== "History") button.append(element("strong", data.orders.filter(matches).length));
        button.setAttribute("aria-pressed", String(title === filter));
        button.onclick = () => {
            filter = title;
            activeLimit = 40;
            historyPages = [null];
            historyData = null;
            render();
            if (title === "History") void refresh();
            tabs.querySelector('[aria-pressed="true"]').focus();
        };
        tabs.append(button);
    }
    byId("listTitle").textContent = filter;
    const list = byId("orders");
    list.replaceChildren();
    const search = byId("search").value.trim().toLowerCase();
    const visible = filter === "History" ? historyData?.orders ?? [] : data.orders.filter(filters[filter]);
    const collectionKey=o=>(o.plan?.fields?.System ?? "")+" · "+o.due.slice(0,10);
    if(filter==="PI collections") visible.sort((a,b)=>collectionKey(a).localeCompare(collectionKey(b)) || a.due.localeCompare(b.due));
    let group;
    let rendered = 0;
    for (const order of visible) {
        const fields = [order.item, order.pickup, order.destination, order.assignedTo, order.requestedBy,
            order.id, labels[order.status],order.plan?.kind,...Object.values(order.plan?.fields??{})];
        if (filter !== "History" && !fields.join(" ").toLowerCase().includes(search)) continue;
        if (++rendered > activeLimit && filter !== "History") {
            const more = element("button", "Show more active orders");
            more.onclick = () => { activeLimit += 40; render(); };
            list.append(more);
            break;
        }
        if(filter==="PI collections" && collectionKey(order)!==group){
            group=collectionKey(order);
            list.append(element("h3",group));
        }
        const row = element("button", "", "order");
        row.append(cell(order.quantity.toLocaleString() + " × " + order.item, "By " + order.requestedBy),
            cell(order.destination, "From " + order.pickup),
            cell(labels[order.status], order.assignedTo ?? "View order", "tag"),
            cell(timestamp(order.due).slice(0, 10), (overdue(order) ? "Overdue · " : "") +
                timestamp(order.due).slice(11), overdue(order) ? "late" : ""),
            element("span", "›"));
        row.onclick = () => openOrder(order.id);
        list.append(row);
    }
    if (!list.children.length) list.append(element("p",
        search ? "No matching orders." : filter === "Active orders" ?
            "No active orders. Create a new order to request a build and delivery." : "No orders in this view.", "empty"));
    historyNavigation(list);
}

function historyNavigation(list) {
    if (filter !== "History") return;
    for (const [label, enabled, navigate] of [
        ["Previous history page", historyPages.length > 1, () => historyPages.pop()],
        ["Next history page", historyData?.next, () => historyPages.push(historyData.next)]
    ]) {
        if (!enabled) continue;
        const button = element("button", label);
        button.onclick = () => { navigate(); void refresh(); };
        list.append(button);
    }
}

async function reconcileCancellation(order) {
    if (!data.member.manager) return {};
    const review = await api("orders/" + order.id);
    if (review.revision !== order.revision) throw new Error("The order changed. Review the latest status.");
    if (!review.lines.length) return {};
    const reason = prompt("Why is this order being cancelled? Identify the records used to confirm consumption and recovery.");
    if (!reason?.trim()) return null;
    const custody = prompt("Record any finished output, its physical custody or shipment status, and any outstanding discrepancy.");
    if (!custody?.trim()) return null;
    const lines = [];
    for (const { kind, id, item, quantity } of review.lines) {
        const count = kind === "original" ? "0" : prompt(`${item}: confirm the consumed quantity out of ${quantity} committed.`);
        if (count === null) return null;
        if (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)) || Number(count) > quantity) {
            throw new Error("Enter a confirmed whole quantity within the commitment.");
        }
        lines.push({ kind, id, consumed: Number(count) });
    }
    if (!confirm("Confirm all remaining stock and copy runs are unused or recovered, and any blueprint original has been returned.")) return null;
    return { reconciliation: { reason, custody, lines } };
}

async function openOrder(id, manual = true) {
    if (manual) selected = id;
    const token = ++selection;
    try {
        const response = await api("board/v2/orders/" + id);
        if (token !== selection || (!manual && !detail.open)) return;
        const version = JSON.stringify(response.order);
        const pending = detail.querySelector("[data-receipt-pending]");
        if (manual || (version !== detailVersion && (!pending || !response.order.canViewFinances))) {
            showDetail(response.order, response.before);
            detailVersion = version;
        }
    } catch (error) {
        if (token !== selection) return;
        if (detail.open) detail.close();
        notice(error.message);
    }
}

function showDetail(order, before) {
    if (!order) return detail.close();
    selected = order.id;
    detail.dataset.revision = String(order.revision);
    byId("detailTitle").textContent = order.quantity.toLocaleString() + " × " + order.item;
    const info = element("dl", "");
    const fields = { Status: labels[order.status], "Assigned to": order.assignedTo ?? "—",
        Pickup: order.pickup, Destination: order.destination, Deadline: timestamp(order.due),
        "Local time": new Date(order.due).toLocaleString() };
    for (const [key, value] of Object.entries(fields)) info.append(element("dt", key), element("dd", value));
    const log = element("ol", "");
    const itemFor = event => {
        const item = element("li", event.label + " · " + event.name);
        item.append(element("time", timestamp(event.at)));
        return item;
    };
    log.append(...order.history.map(itemFor));
    byId("summary").replaceChildren(info, element("p", order.notes));
    describeJob(byId("summary"),order);
    const custody = element("section", "");
    custody.append(element("h3", "Output custody"));
    byId("summary").append(custody);
    showReceipts(custody, order, data.member, api, refresh, element).catch(error => custody.append(element("p", error.message)));
    byId("summary").append(element("h3","Activity"),log);
    if (before !== null) {
        const older = element("button", "Earlier activity");
        older.onclick = async () => {
            older.disabled = true;
            try {
                const page = await api("board/v2/orders/" + order.id + "?before=" + before);
                log.prepend(...page.order.history.map(itemFor));
                before = page.before;
                if (before === null) older.remove();
            } catch (error) {
                detail.querySelector("[role=alert]").textContent = error.message;
            } finally { older.disabled = false; }
        };
        byId("summary").append(older);
    }
    const actions = byId("actions");
    actions.replaceChildren();
    for (const action of order.actions) {
        const button = element("button", action.label, action.next === "CANCELLED" ? "cancel" :
            actions.children.length ? "" : "primary");
        button.onclick = async () => {
            if (action.next === "CANCELLED" && !confirm("Cancel this order for everyone?")) return;
            let outcome="";
            if ((order.plan?.kind==="Refining" && order.status==="PRODUCTION" && action.next==="READY") || (order.plan?.kind==="PI" && action.next==="COMPLETE")){
                outcome=prompt("Record the materials and quantities actually received:");
                if(!outcome?.trim()) return;
            }
            for (const control of actions.children) control.disabled = true;
            try {
                const cancellation = action.next === "CANCELLED" ? await reconcileCancellation(order) : {};
                if (!cancellation) return;
                await api("orders/" + order.id, { revision: order.revision, next: action.next, outcome, ...cancellation });
                detail.close();
                await refresh();
            } catch (error) {
                await refresh();
                detail.querySelector("[role=alert]").textContent = error.message;
            } finally {
                for (const control of actions.children) control.disabled = false;
            }
        };
        actions.append(button);
    }
    accountingActions(order,actions);
    if (!detail.open) {
        detail.querySelector("[role=alert]").textContent = "";
        detail.showModal();
    }
}

byId("create").onclick = async () => {
    form.reset();
    try {prepareEditor((await api("producers")).pools);}catch(error){notice(error.message);return;}
    form.querySelector("[role=alert]").textContent = "";
    form.elements.due.value = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
    requestId = crypto.randomUUID();
    editor.showModal();
};
form.onsubmit = async event => {
    event.preventDefault();
    const fields = form.elements;
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    try {
        await api("orders", {
            id: requestId, item: fields.namedItem("item").value, quantity: Number(fields.quantity.value),
            pickup: fields.pickup.value, destination: fields.destination.value, notes: fields.notes.value,
            due: new Date(fields.due.value + "Z").toISOString(), plan: readPlan()
        });
        editor.close();
        filter = "Active orders";
        byId("search").value = "";
        await refresh();
    } catch (error) {
        form.querySelector("[role=alert]").textContent = error.message;
    } finally {
        submit.disabled = false;
    }
};

byId("search").oninput = () => {
    if (filter !== "History") { render(); return; }
    clearTimeout(searchTimer);
    sequence++;
    historyPages = [null];
    searchTimer = setTimeout(refresh, 250);
};
byId("refresh").onclick = refresh;
byId("logout").onclick = async () => {
    try {
        await api("logout", {});
        ++sequence;
        signedOut();
    } catch (error) { notice(error.message); }
};
byId("pair").onclick = async () => {
    try {
        byId("url").value = location.origin;
        byId("code").value = (await api("pair", {})).code;
        byId("copy").textContent = "Copy code";
        byId("pairing").showModal();
    } catch (error) { notice(error.message); }
};
byId("copy").onclick = async () => {
    byId("code").select();
    try {
        await navigator.clipboard.writeText(byId("code").value);
        byId("copy").textContent = "Copied";
    } catch { byId("copy").textContent = "Select and copy manually"; }
};
byId("pairing").onclose = () => { byId("code").value = ""; };
for (const button of document.querySelectorAll(".close")) button.onclick = () => button.closest("dialog").close();

if (["localhost", "127.0.0.1"].includes(location.hostname) && (await fetch("/api/preview")).ok) {
    byId("preview").hidden = byId("memberLogin").hidden = false;
    byId("signin").textContent = "Preview as manager";
}
if (showBoard) {
    document.title = "Operations · NWMIN";
    refresh();
    async function poll() {
        if (!document.hidden && login.hidden) await refresh();
        setTimeout(poll, pollDelay);
    }
    setTimeout(poll, pollDelay);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
} else {
    const { openCommandCenter } = await import("./command-center.js");
    closeCommandCenter = openCommandCenter(api, member => {
        login.hidden = true;
        byId("commandCenter").hidden = byId("workspaceNavigation").hidden = byId("account").hidden = false;
        byId("pilot").textContent = member.name + (member.manager ? " · Manager" : " · Member");
    }, notice);
}
