import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { accountUsage, checkCapacity, localDatabase, runImport } from "../scripts/sde-deploy.js";
import { batchRows, insertBatch, loadPlan, planImport } from "../scripts/sde-plan.js";

const target = { environment: "local", database: "test.sqlite" };
const current = "20261216T110706Z";
const previous = "20261110T120000Z";
const rows = [1, 2, 3, 4].map(id => JSON.stringify({
    typeID: id, name: { en: id === 1 ? "Ship's Metal" : `Item ${id}` }, groupID: 1, published: true
}));
const blueprint = (material = 1) => JSON.stringify({
    blueprintTypeID: 4, maxProductionLimit: 10, activities: {
        manufacturing: { time: 12, materials: [{ typeID: material, quantity: 1 }], products: [{ typeID: 2, quantity: 1 }] },
        invention: { time: 5, products: [{ typeID: 3, quantity: 1, probability: 0.375 }] },
        research_time: { time: 1 }
    }
});

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "wintercore-sde-"));
    const typeFile = join(directory, "types.jsonl");
    const blueprintFile = join(directory, "blueprints.jsonl");
    const database = join(directory, target.database);
    await writeFile(typeFile, rows.join("\n"));
    await writeFile(blueprintFile, blueprint());
    const connection = new DatabaseSync(database);
    for (const file of ["0005_sde_catalog.sql", "0006_blueprint_registry.sql"]) {
        connection.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
    }
    connection.close();
    const db = await localDatabase(database);
    t.after(async () => {
        db.close();
        await rm(directory, { recursive: true, force: true });
    });
    const plan = async (release = current, label = release, build = 1) => {
        const planDir = join(directory, label);
        const summary = await planImport({ directory: planDir, target, release, build, typeFile, blueprintFile, batchRows: 2 });
        return {
            planDir, summary,
            run: (operation, overrides = {}) => runImport({ operation, directory: planDir, target, db, ...overrides })
        };
    };
    return { db, plan, blueprintFile, database };
}

async function finish(run) {
    for (let batch = 0; batch < 20; batch++) {
        if ((await run("run")).status === "ready-to-verify") return;
    }
    assert.fail("Import did not finish.");
}

test("SDE planning is deterministic and rejects invalid recipe references", async t => {
    const f = await fixture(t);
    const a = await f.plan(current, "one");
    const b = await f.plan(current, "two");
    assert.deepEqual(a.summary, b.summary);
    assert.deepEqual(a.summary.counts, {
        sde_types: 4, sde_blueprints: 1, sde_blueprint_activities: 3, sde_blueprint_entries: 3
    });
    await assert.rejects(f.plan("20261215T110706Z", "wrong-pinned", 3844434), /pinned SDE release/);
    await writeFile(f.blueprintFile, blueprint(900));
    await assert.rejects(f.plan(current, "invalid"), /missing type 900/);
});

test("SDE resume reconciles a partial batch and fully committed writes after a lost response", async t => {
    const { db, plan } = await fixture(t);
    const { run, planDir } = await plan();
    const { manifest } = await loadPlan(planDir);
    const first = manifest.batches[0];
    const expected = await batchRows(planDir, first);
    await db.write(insertBatch(manifest, first.table, expected.slice(0, 1)));
    const uncertain = {
        ...db, write: async statement => {
            await db.write(statement);
            throw new Error("Lost response after commit.");
        }
    };
    await assert.rejects(run("run", { db: uncertain }), /Lost response/);
    const checkpoint = JSON.parse(await readFile(join(planDir, "checkpoint.json"), "utf8"));
    assert.equal(checkpoint.state.batches[1].verifiedRows, 1);
    assert.equal(checkpoint.state.batches[1].status, "attempted");
    const writes = [];
    const audited = { ...db, write: async statement => { writes.push(statement); await db.write(statement); } };
    assert.equal((await run("run", { db: audited })).batch, 2);
    assert.equal(writes.length, 1);
    assert.doesNotMatch(writes[0], /Ship''s Metal/);
    await rm(join(planDir, "checkpoint.json"));
    assert.equal((await run("run", { db: audited })).batch, 3);
    assert.equal(writes.length, 2);
    assert.match(writes[1], /^INSERT INTO sde_blueprints /);
    await finish(run);
    assert.equal((await run("run", { db: audited })).status, "ready-to-verify");
    assert.equal(writes.length, 2);
    assert.equal((await run("verify")).status, "verified");
});

test("SDE recovery archives a corrupt checkpoint and rejects a different target or altered batch", async t => {
    const { plan } = await fixture(t);
    const first = await plan(current, "one");
    const second = await plan(previous, "two");
    await first.run("run");
    const existing = await readFile(join(first.planDir, "checkpoint.json"));
    await writeFile(join(second.planDir, "checkpoint.json"), existing);
    await assert.rejects(second.run("run"), /corrupt or belongs/);
    await assert.rejects(first.run("run", { target: { ...target, database: "wrong.sqlite" } }), /differs/);
    await assert.rejects(first.run("run", { target: {
        environment: "staging", database: "01234567-0123-0123-0123-0123456789ab", account: "1".repeat(32)
    } }), /differs/);
    await writeFile(join(first.planDir, "checkpoint.json"), "{invalid");
    await assert.rejects(first.run("run"), /corrupt/);
    assert.equal((await first.run("recover")).batch, 2);
    await writeFile(join(first.planDir, "batch-2.json"), "[]");
    await assert.rejects(first.run("run"), /checksum mismatch/);
});

test("SDE activation validates completeness, exact data and foreign keys and keeps the previous release", async t => {
    const { db, plan, database } = await fixture(t);
    const old = await plan(previous);
    await finish(old.run);
    await old.run("activate", { authorization: "activate", expectedActive: "none" });
    const next = await plan(current, current, 2);
    const options = { authorization: "activate", expectedActive: old.summary.snapshot };
    await assert.rejects(next.run("activate"), /explicit authorization/);
    await assert.rejects(next.run("activate", options), /Incorrect row count/);
    await finish(next.run);
    const correct = await db.query("SELECT snapshot FROM sde_catalog");
    assert.equal(correct[0].snapshot, old.summary.snapshot);
    await assert.rejects(next.run("activate", { ...options, expectedActive: "none" }), /active snapshot changed/i);
    const oldRow = await db.query("SELECT type_id, name FROM sde_types WHERE build=2 AND type_id=2");
    await db.write("UPDATE sde_types SET name='Wrong' WHERE build=2 AND type_id=2;");
    await assert.rejects(next.run("activate", options), /different values/);
    assert.equal((await db.query("SELECT snapshot FROM sde_catalog"))[0].snapshot, old.summary.snapshot);
    await db.write(`UPDATE sde_types SET name='${oldRow[0].name}' WHERE build=2 AND type_id=2;`);
    const unrestricted = new DatabaseSync(database, { enableForeignKeyConstraints: false });
    try {
        unrestricted.exec("INSERT INTO sde_blueprint_activities VALUES ('orphaned-snapshot', 404, 'copying', 1)");
        await assert.rejects(next.run("activate", options), /Foreign key check failed/);
        unrestricted.exec("DELETE FROM sde_blueprint_activities WHERE snapshot='orphaned-snapshot'");
    } finally {
        unrestricted.close();
    }
    assert.equal((await next.run("activate", options)).status, "active");
    assert.equal((await db.query("SELECT snapshot FROM sde_catalog"))[0].snapshot, next.summary.snapshot);
    await old.run("rollback", { authorization: "rollback", expectedActive: next.summary.snapshot });
    assert.equal((await db.query("SELECT snapshot FROM sde_catalog"))[0].snapshot, old.summary.snapshot);
    assert.equal((await db.query("SELECT count(*) AS n FROM sde_types"))[0].n, 8);
});

test("SDE quota gates require a fresh complete account view and stop before writes", async t => {
    const now = new Date();
    const usage = { observedAt: now.toISOString(), reads: 200, writes: 50, bytes: 500, databaseBytes: 400 };
    const estimate = { reads: 500, writes: 100, bytes: 500 };
    assert.ok(checkCapacity(usage, estimate, now));
    for (const invalid of [undefined, { ...usage, bytes: 200 }, { ...usage, reads: null },
        { ...usage, observedAt: new Date(now - 180_000).toISOString() }]) {
        assert.throws(() => checkCapacity(invalid, estimate, now), /missing, stale, or contradictory/);
    }
    assert.throws(() => checkCapacity({ ...usage, writes: 85000 }, estimate, now), /Insufficient/);
    const { db, plan } = await fixture(t);
    const { run } = await plan();
    const denied = { ...db, usage: async () => ({ ...usage, writes: 85000 }), write: () => assert.fail("Unexpected write") };
    await assert.rejects(run("run", { db: denied }), /Insufficient/);
    assert.equal((await db.query("SELECT count(*) AS n FROM sde_types"))[0].n, 0);
});

test("SDE metering counts other D1 applications and rejects incomplete or contradictory observations", async () => {
    const database = { uuid: "staging-uuid", name: "staging" };
    const other = { uuid: "other-uuid", name: "other-app" };
    const results = {
        staging: [{ ...database, rows_read_24h: 500, rows_written_24h: 100, database_size: 9000 }],
        "other-app": { ...other, rows_read_24h: 400, rows_written_24h: 82000, database_size: 8000 }
    };
    const target = { database: database.uuid };
    const mock = async ([operation, name]) => operation === "list" ? [database, other] : results[name];
    const usage = await accountUsage(target, database.name, mock);
    assert.equal(usage.reads, 900);
    assert.equal(usage.writes, 82100);
    assert.equal(usage.bytes, 17000);
    assert.equal(usage.databaseBytes, 9000);
    assert.throws(() => checkCapacity(usage, { writes: 3000, reads: 0, bytes: 0 }), /Insufficient/);
    await assert.rejects(accountUsage(target, other.name, mock), /identity mismatch/);
    results["other-app"].uuid = database.uuid;
    await assert.rejects(accountUsage(target, database.name, mock), /usage is unavailable/);
    await assert.rejects(accountUsage(target, database.name, async () => [other]), /inventory is incomplete/);
});
