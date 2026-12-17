export async function synchronizeOrders(api, prior, current) {
    let cursor = prior?.cursor;
    let orders = new Map((prior?.orders ?? []).map(order => [order.id, order]));
    let member = prior?.member;
    for (let recovery = 0; recovery < 2; recovery++) {
        let reset = false;
        if (!cursor) {
            let next = null;
            do {
                const page = await api("board/v2" + (next ? "?cursor=" + encodeURIComponent(next) : ""));
                if (!current()) return null;
                if (page.reset) { reset = true; break; }
                cursor = page.cursor;
                member = page.member;
                for (const order of page.orders) orders.set(order.id, order);
                next = page.next;
            } while (next);
        }
        let more = !reset;
        while (more) {
            const delta = await api("board/v2?mode=delta&cursor=" + encodeURIComponent(cursor));
            if (!current()) return null;
            if (delta.reset) { reset = true; break; }
            for (const change of delta.changes) {
                if (change.order) orders.set(change.id, change.order);
                else orders.delete(change.id);
            }
            member = delta.member;
            cursor = delta.cursor;
            more = delta.more;
        }
        if (!reset) {
            if (prior?.cursor === cursor && JSON.stringify(prior.member) === JSON.stringify(member)) return prior;
            return { cursor, member, orders: [...orders.values()].sort((a,b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id)) };
        }
        cursor = null;
        orders = new Map();
    }
    throw new Error("The board changed during synchronization. Retrying from a fresh snapshot.");
}
