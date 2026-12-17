export async function showReceipts(panel, order, member, api, refresh, element) {
    const path = "orders/" + order.id + "/receipts";
    const report = await api(path);
    if (!panel.isConnected) return;
    panel.append(element("p", [
        (report.kind === "Refining" ? "Order quantity " : "Required ") + report.quantity,
        report.produced === null ? null : "Confirmed production " + report.produced,
        report.assigned ? "Assigned work " + report.assigned : null,
        "Awaiting pickup " + report.awaitingPickup,
        "In transit " + report.inTransit,
        "Delivered " + report.delivered,
        "Physically received " + report.received,
        "Accepted into stock " + report.accepted,
        report.kind === "Refining" ? "Output scope requires reconciliation" : "Outstanding " + report.outstanding,
        ...Object.entries(report.discrepancies).map(([kind, quantity]) => "Unresolved " + kind + " " + quantity)
    ].filter(Boolean).join(" · ")));
    if (!report.tracked) panel.append(element("p", "Historical order. Link a verified prior adjustment to document custody."));
    if (report.custodyConfirmed) panel.append(element("p", "Required output custody confirmed."));
    if (report.kind === "Refining") panel.append(element("p", "Refining requires evidence of actual output. Use an existing adjustment for the output material and record its provenance."));
    if (report.kind === "Hauling") panel.append(element("p", "Hauling receipts confirm custody at the destination."));
    for (const output of report.outputs) {
        panel.append(element("p", output.item + " (" + output.typeId + ") · Expected " + output.expected
            + " · Received " + output.received + " · Accepted " + output.accepted + " · Outstanding " + output.outstanding));
    }
    const history = element("ol", "");
    const appendHistory = receipts => {
        for (const receipt of receipts) history.append(element("li", [
            receipt.classification, receipt.discrepancy, receipt.item,
            receipt.classification === "dispute" ? "disputed quantity " + receipt.received : "received " + receipt.received,
            "accepted " + receipt.accepted,
            receipt.actorName, receipt.at, receipt.location, receipt.reason, "Receipt " + receipt.id,
            receipt.adjustmentSequence === null ? null : "Stock adjustment #" + receipt.adjustmentSequence,
            receipt.corrects ? "Corrects " + receipt.corrects : null
        ].filter(Boolean).join(" · ")));
    };
    appendHistory(report.receipts);
    panel.append(history);
    const feedback = element("p", "");
    feedback.setAttribute("role", "status");
    panel.append(feedback);
    if (report.status === "TRANSIT" && report.inTransit > 1 && (member.manager || member.pilot === order.assignee)) {
        const delivery = element("form", "");
        const label = element("label", "Partial delivery quantity");
        const units = element("input", "");
        units.type = "number";
        units.min = "1";
        units.max = String(report.inTransit - 1);
        units.required = true;
        label.append(units);
        const send = element("button", "Report partial delivery");
        delivery.append(label, send);
        let request;
        delivery.onsubmit = async event => {
            event.preventDefault();
            const quantity = Number(units.value);
            if (request?.quantity !== quantity) request = { requestId: crypto.randomUUID(), quantity };
            send.disabled = true;
            try {
                await api("orders/" + order.id, { revision: report.revision, operation: "partial_delivery", ...request });
            } catch (error) {
                feedback.textContent = error.message;
                send.disabled = false;
                return;
            }
            await refresh();
        };
        panel.append(delivery);
    }
    if (report.nextBefore !== null) {
        let before = report.nextBefore;
        const more = element("button", "Load older receipts");
        more.type = "button";
        more.onclick = async () => {
            more.disabled = true;
            try {
                const page = await api(path + "?before=" + before);
                appendHistory(page.receipts);
                before = page.nextBefore;
                more.hidden = before === null;
            } catch (error) {
                feedback.textContent = error.message;
            } finally {
                more.disabled = false;
            }
        };
        panel.append(more);
    }
    if (!report.canReceive || !["BATCHES", "READY", "TRANSIT", "DELIVERED", "COMPLETE"].includes(report.stage)) return;
    const form = element("form", "");
    const control = (title, input) => {
        const label = element("label", title);
        label.append(input);
        form.append(label);
        return label;
    };
    const operation = element("select", "");
    const options = [["dispute", "Record quantity discrepancy"]];
    if (report.disputed > 0) options.push(["resolution", "Resolve recorded discrepancy"]);
    if (report.kind === "Hauling") {
        if (report.delivered > 0) options.unshift(["custody", "Confirm hauled cargo in custody"]);
    } else {
        options.unshift(["reconcile", "Associate a prior stock adjustment"]);
        if (report.tracked && report.kind !== "Refining" && report.outputs.some(output => output.identified)) {
            options.unshift(["credit", "Confirm output and credit stock"]);
        }
        if (report.tracked && report.kind !== "Refining") options.push(["correction", "Reverse accepted quantity"]);
    }
    for (const [value, title] of options) operation.add(new Option(title, value));
    control("Operation", operation);
    const discrepancy = element("select", "");
    for (const [value, title] of [["excess", "Excess output"], ["missing", "Missing output"], ["rejected", "Rejected output"], ["other", "Other dispute"]]) {
        discrepancy.add(new Option(title, value));
    }
    const discrepancyLabel = control("Discrepancy type", discrepancy);
    const input = (type, value = "") => {
        const field = element("input", "");
        field.type = type;
        field.value = value;
        field.required = true;
        if (type === "number") field.min = "1";
        return field;
    };
    const item = input("number", report.outputs.find(output => output.item === order.item)?.typeId ?? report.outputs[0]?.typeId ?? "");
    control("Catalog type ID", item);
    const quantity = input("number");
    const quantityLabel = control("Quantity physically received", quantity);
    const accepted = input("number");
    const acceptedLabel = control("Quantity accepted into stock", accepted);
    const adjustmentSequence = input("number");
    const adjustmentLabel = control("Prior Stock adjustment ID", adjustmentSequence);
    const corrects = input("text");
    const correctsLabel = control("Original receipt ID", corrects);
    const location = input("text", report.destination);
    location.maxLength = 100;
    control("Custody location", location);
    const reason = input("text");
    reason.maxLength = 1000;
    control("Evidence or correction reason", reason);
    const submit = element("button", "Record receipt");
    form.append(submit);
    operation.onchange = () => {
        const kind = operation.value;
        for (const [label, field, visible] of [
            [acceptedLabel, accepted, kind === "credit"], [adjustmentLabel, adjustmentSequence, kind === "reconcile"],
            [correctsLabel, corrects, ["correction", "resolution"].includes(kind)],
            [discrepancyLabel, discrepancy, kind === "dispute"],
            [quantityLabel, quantity, kind !== "resolution"]
        ]) {
            label.hidden = !visible;
            field.disabled = !visible;
        }
        quantityLabel.firstChild.textContent = kind === "correction" ? "Accepted quantity to reverse" :
            kind === "dispute" ? "Disputed quantity" : "Quantity physically received";
    };
    operation.onchange();
    let pending = null;
    form.onsubmit = async event => {
        event.preventDefault();
        const payload = { revision: report.revision, classification: operation.value, typeId: Number(item.value),
            received: Number(quantity.value), accepted: Number(accepted.value), location: location.value, reason: reason.value,
            adjustmentSequence: Number(adjustmentSequence.value), corrects: corrects.value, discrepancy: discrepancy.value };
        const key = JSON.stringify(payload);
        if (pending?.key !== key) pending = { key, id: crypto.randomUUID() };
        submit.disabled = true;
        panel.dataset.receiptPending = "true";
        try {
            await api(path, { ...payload, requestId: pending.id });
        } catch (error) {
            if (error.status >= 400 && error.status < 500) delete panel.dataset.receiptPending;
            feedback.textContent = panel.dataset.receiptPending
                ? "Receipt response unavailable. Submit the same quantities and evidence to retry safely."
                : error.message;
            submit.disabled = false;
            return;
        }
        delete panel.dataset.receiptPending;
        feedback.textContent = "Receipt recorded.";
        await refresh();
    };
    panel.append(form);
}
