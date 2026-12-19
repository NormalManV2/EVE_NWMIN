import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { board } from "../src/orders.js";
import { synchronizedBoard } from "../src/board-sync.js";
import { synchronizeOrders } from "../public/board-sync.js";

const member = { corporation: 1, pilot: 20, manager: false, name: "Benchmark member" };
const migrations = new URL("../migrations/", import.meta.url);

function fixture(active, historical) {
    const sqlite = new DatabaseSync(":memory:");
    for (const file of readdirSync(migrations).sort()) {
        sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
    }
    const work = Array.from({ length: 80 }, (_, index) => ({
        at: "2026-12-17T06:00:00.000Z", name: "Producer", label: "Recorded progress batch " + index
    }));
    const history = JSON.stringify(work);
    const insert = sqlite.prepare(`INSERT INTO orders
        (corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history)
        VALUES (1,?,'Rifter',10,'Assembly','HQ','2027-01-01T00:00:00.000Z','Benchmark',20,'Benchmark member',?,?)`);
    sqlite.exec("BEGIN");
    for (let i = 0; i < active + historical; i++) {
        insert.run("00000000-0000-4000-8000-" + String(i).padStart(12, "0"), i < active ? "REQUESTED" : "COMPLETE", history);
    }
    sqlite.exec("COMMIT");
    return sqlite;
}

function instrument(sqlite) {
    let statements = 0;
    let returned = 0;
    const read = query => ({
        bind: (...values) => ({
            first() {
                statements++;
                const value = sqlite.prepare(query).get(...values);
                if (value) returned++;
                return value;
            },
            all() {
                statements++;
                const results = sqlite.prepare(query).all(...values);
                returned += results.length;
                return { results };
            }
        })
    });
    return { db: { prepare: read }, metrics: () => ({ statements, returned }) };
}

async function sample(sqlite, known) {
    const { db, metrics } = instrument(sqlite);
    const start = performance.now();
    const result = await board(db, member, known);
    const serializedAt = performance.now();
    const payload = JSON.stringify(result);
    return { version: result.version, orders: result.orders?.length ?? 0, bytes: Buffer.byteLength(payload),
        queryAndProjectionMs: +(serializedAt - start).toFixed(2),
        serializationMs: +(performance.now() - serializedAt).toFixed(2), ...metrics() };
}

async function syncSample(sqlite, known, history = false) {
    const { db, metrics } = instrument(sqlite);
    let bytes = 0;
    let responses = 0;
    let serializationMs = 0;
    const started = performance.now();
    const api = async path => {
        const params = new URL(path, "http://localhost").searchParams;
        const body = await synchronizedBoard(db, member, params);
        const serializedAt = performance.now();
        bytes += Buffer.byteLength(JSON.stringify(body));
        serializationMs += performance.now() - serializedAt;
        responses++;
        return body;
    };
    const result = history ? await api("board/v2?mode=history") : await synchronizeOrders(api, known, () => true);
    return { result, stats: { bytes, responses, milliseconds: +(performance.now()-started).toFixed(2),
        serializationMs: +serializationMs.toFixed(2), ...metrics() } };
}

for (const [active, historical] of [[100, 1000], [500, 5000]]) {
    const sqlite = fixture(active, historical);
    try {
        const initial = await sample(sqlite);
        const unchanged = await sample(sqlite, initial.version);
        const bounded = await syncSample(sqlite);
        const boundedUnchanged = await syncSample(sqlite, bounded.result);
        const historyPage = await syncSample(sqlite, null, true);
        assert.equal(bounded.result.orders.length, active);
        assert.equal(initial.orders, active + historical);
        assert.equal(unchanged.orders, 0);

        const rounds = [];
        let known = initial.version;
        let boundedKnown = bounded.result;
        const change = sqlite.prepare("UPDATE orders SET revision=revision+1 WHERE corporation=1 AND id=?");
        for (let i = 0; i < 3; i++) {
            const writeCount = () => sqlite.prepare("SELECT total_changes() AS count").get().count;
            const before = writeCount();
            change.run("00000000-0000-4000-8000-" + String(i).padStart(12, "0"));
            const writes = writeCount()-before;
            const start = performance.now();
            const polling = await Promise.all(Array.from({ length: 4 }, () => sample(sqlite, known)));
            assert.ok(polling.every(row => row.orders === active + historical && row.version === polling[0].version));
            const elapsedMs = +(performance.now() - start).toFixed(2);
            const boundedStart = performance.now();
            const boundedPolls = await Promise.all(Array.from({length:4}, () => syncSample(sqlite,boundedKnown)));
            assert.ok(boundedPolls.every(result => result.result.orders.length === active));
            rounds.push({ elapsedMs, example: polling[0], writes,
                boundedElapsedMs: +(performance.now()-boundedStart).toFixed(2), bounded: boundedPolls[0].stats });
            known = polling[0].version;
            boundedKnown = boundedPolls[0].result;
        }
        console.log(JSON.stringify({ active, historical, eventsPerOrder: 80, initial, unchanged, bounded: bounded.stats,
            boundedUnchanged: boundedUnchanged.stats, historyPage: historyPage.stats, concurrentClients: 4, rounds }));
    } finally {
        sqlite.close();
    }
}
