import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { board, cancellationDetails, createOrder, changeOrder, expenditureHistory, reportPartialDelivery } from "../src/orders.js";
import { authenticate, beginLogin, browserLogin, workspaceMember } from "../src/auth.js";
import { body as readBody } from "../src/http.js";
import worker, { handle } from "../src/worker.js";
import { assignProducer, availability, createPool, leaveProgram, program, saveProfile } from "../src/producers.js";
import { accountOrder, stockLevel } from "../src/job-planning.js";
import { catalogSql } from "../scripts/import-sde.js";
import { blueprintDetails, blueprintsForProduct } from "../src/blueprints.js";
import { compareBlueprintRuns, listBlueprintInventory, saveBlueprint } from "../src/blueprint-inventory.js";
import { calculateProduction } from "../src/production-planner.js";
import { productionData } from "../src/production-data.js";
import { advancedProduction } from "../src/advanced-production.js";
import { facilities, saveFacility } from "../src/production-facilities.js";
import { industryReference, refreshReference } from "../src/industry-cache.js";
import { refreshMarketQuote } from "../src/industry-market.js";
import { createProject, readPlan, transitionProject } from "../src/projects.js";
import { findProject } from "../src/project-store.js";
import { orderKinds } from "../public/job-types.js";
import { dispatchEligibility, industrialOrderEligibility } from "../src/industrial-eligibility.js";
import { workload } from "../src/coordination-departments.js";
import { transferSelection } from "../src/material-transfers.js";
import { receiptDetails, recordReceipt } from "../src/order-receipts.js";

const origin = "https://workspace.example";
const manager = { pilot: 1, corporation: 98791779, name: "Manager", manager: true };
const member = { pilot: 2, corporation: 98791779, name: "Member", manager: false };
const builder = { ...member, pilot: 3, name: "Builder" };
const request = { id: crypto.randomUUID(), item: "Retriever", quantity: 20, pickup: "Jita",
    destination: "HQ", notes: "", due: "2027-01-01T12:30:00.000Z" };

test("EVE sign-in requests no scope until a member explicitly imports their skills", () => {
    const env = { PUBLIC_ORIGIN: origin, EVE_CLIENT_ID: "fixture-client", EVE_CLIENT_SECRET: "fixture-secret",
        WORKSPACE_ENV: "staging" };
    for (const [revision, scope] of [[undefined, ""], [7, "esi-skills.read_skills.v1"]]) {
        const login = beginLogin(env, revision);
        assert.equal(login.status, 303);
        const location = new URL(login.headers.get("Location"));
        assert.equal(location.origin + location.pathname, "https://login.eveonline.com/v2/oauth/authorize");
        assert.equal(location.searchParams.get("redirect_uri"), origin + "/auth/callback");
        assert.deepEqual(location.searchParams.getAll("scope"), [scope]);
        assert.equal(location.searchParams.get("state").startsWith("skills.7."), revision === 7);
        assert.ok(!location.href.includes(env.EVE_CLIENT_SECRET));
    }
});

function database(t, initialVersion = Infinity) {
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    const migrations = new URL("../migrations/", import.meta.url);
    const files = readdirSync(migrations).sort();
    let applied = 0;
    function migrate(version = Infinity) {
        while (applied < files.length && Number(files[applied].slice(0, 4)) <= version) {
            if (files[applied].startsWith("0018")) sql.exec("DROP VIEW IF EXISTS temp.order_fulfillment");
            sql.exec(readFileSync(new URL(files[applied], migrations), "utf8"));
            applied++;
        }
    }
    migrate(initialVersion);
    if (initialVersion < 18) {
        // Older fixture setup uses current APIs against the pre-custody schema.
        sql.exec(`CREATE TEMP VIEW order_fulfillment AS SELECT corporation,id,status,0 AS produced,0 AS assigned,
            0 AS awaiting_pickup,0 AS in_transit,0 AS delivered,0 AS received,0 AS accepted,0 AS disputed,
            CASE WHEN status='COMPLETE' THEN quantity ELSE 0 END AS fulfilled,status='COMPLETE' AS fulfilled_order FROM orders`);
    }
    return {
        migrate,
        exec: script => sql.exec(script),
        batch(statements) {
            sql.exec("BEGIN");
            try {
                const results = statements.map(statement => statement.all());
                sql.exec("COMMIT");
                return results;
            } catch (error) {
                sql.exec("ROLLBACK");
                throw error;
            }
        },
        prepare(query) {
            const statement = sql.prepare(query);
            return { bind: (...args) => ({
                first: () => statement.get(...args),
                run: () => statement.run(...args),
                all: () => ({ results: statement.all(...args) })
            }) };
        }
    };
}

test("authenticated item lookup follows complete SDE snapshots and keeps duplicate names", async t => {
    const db = database(t);
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const login = await browserLogin(env, member, false);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const get = (query, headers = { cookie }) => worker.fetch(new Request(origin + "/api/items?" + query, { headers }), env);
    const type = fields => JSON.stringify({ groupID: 25, published: true, ...fields });
    const rifter = type({ typeID: 587, name: { en: "Rifter" }, marketGroupID: 64 });
    const duplicate = type({ _key: 588, name: { en: "Rifter" }, published: false });
    const named = type({ typeID: 589, name: { en: "100% Miner's Ship" } });
    const system = type({ typeID: 0, groupID: 0, name: { en: "#System" }, published: false });
    const older = await catalogSql([rifter, duplicate, named, system], 100);
    const newer = await catalogSql([type({ typeID: 587, name: { en: "Renamed Rifter" } })], 101);
    const items = async query => (await (await get(query)).json()).items;

    assert.equal((await get("id=587", {})).status, 401);
    assert.deepEqual(await (await get("id=587")).json(), { build: null, items: [] });
    assert.equal((await get("id=1e3")).status, 400);
    assert.equal((await get("id=587&name=Rifter")).status, 400);
    db.exec(older.sql);
    db.exec(older.sql);
    assert.deepEqual(await (await get("id=587")).json(), { build: 100, items: [
        { typeId: 587, name: "Rifter", groupId: 25, marketGroupId: 64, published: true }
    ] });
    assert.deepEqual((await items("name=%20rIFTER%20")).map(item => item.typeId), [587, 588]);
    assert.deepEqual((await items("q=ri")).map(item => item.typeId), [587]);
    assert.equal((await items("id=0"))[0].groupId, 0);
    assert.deepEqual((await items("q=10%25")).map(item => item.typeId), []);
    assert.equal((await items("q=100%25"))[0].name, "100% Miner's Ship");

    // Simulate running activation before the new rows arrive.
    db.exec(newer.sql.slice(newer.sql.indexOf("INSERT INTO sde_catalog")));
    assert.equal((await (await get("id=587")).json()).build, 100);
    db.exec(newer.sql);
    db.exec(older.sql);
    assert.deepEqual(await (await get("name=Rifter")).json(), { build: 101, items: [] });
    assert.equal((await items("id=587"))[0].name, "Renamed Rifter");
    assert.equal(db.prepare("SELECT count(*) AS total FROM sde_types").bind().first().total, 1);

    await assert.rejects(catalogSql([rifter, rifter], 102), /Duplicate SDE type ID/);
    await assert.rejects(catalogSql(["{"], 102), /Invalid JSON/);
    await assert.rejects(catalogSql([], 102), /empty/);
});

const blueprintTypes = [[1001, "Survey Blueprint"], [1002, "Fuel Formula"], [1003, "Relic Blueprint"],
    [2001, "Survey Scanner"], [2002, "Fuel"], [3001, "Tritanium"], [4001, "Industry"]]
    .map(([typeID, en]) => JSON.stringify({ typeID, name: { en }, groupID: 25, published: true }));
const blueprintRows = [
    { blueprintTypeID: 1001, maxProductionLimit: 10, activities: {
        copying: { time: 5 }, research_material: { time: 6 }, research_time: { time: 7 },
        manufacturing: { time: 45, materials: [{ typeID: 3001, quantity: 12 }], products: [{ typeID: 2001, quantity: 4 }],
            skills: [{ typeID: 4001, level: 3 }, { typeID: 4001, level: 0 }] },
        invention: { time: 100, products: [{ typeID: 1003, quantity: 10, probability: 0.34 }, { typeID: 9000, quantity: 1 }] }
    } },
    { blueprintTypeID: 1002, maxProductionLimit: 100, activities: {
        reaction: { time: 0, products: [{ typeID: 2002, quantity: 30 }] }
    } },
    { blueprintTypeID: 1003, activities: {} }
];
const blueprintImport = (release, rows = blueprintRows) => catalogSql(blueprintTypes, 102, {
    release, lines: rows.map(row => JSON.stringify(row))
});
const blueprintRecord = { typeId: 1001, kind: "copy", remainingRuns: 14, quantity: 1, me: 2, te: 4,
    location: "Station Vault", status: "available", notes: "Science program" };

test("joint SDE release imports are repeatable, complete and ordered independently of build", async t => {
    const db = database(t);
    const old = await blueprintImport("20261212T010000Z");
    const revised = { ...blueprintRows[0], maxProductionLimit: 20 };
    const next = await blueprintImport("20261213T010000Z", [revised, ...blueprintRows.slice(1)]);
    db.exec(old.sql);
    db.exec(old.sql);
    const first = await blueprintDetails(db, 1001);
    assert.equal(first.release, "20261212T010000Z");
    assert.deepEqual(Object.keys(first.activities), ["copying", "invention", "manufacturing", "research_material", "research_time"]);
    assert.deepEqual(first.activities.manufacturing, { durationSeconds: 45,
        materials: [{ typeId: 3001, name: "Tritanium", quantity: 12 }], products: [{ typeId: 2001, name: "Survey Scanner", quantity: 4 }],
        skills: [{ typeId: 4001, name: "Industry", level: 3 }, { typeId: 4001, name: "Industry", level: 0 }] });
    assert.deepEqual(first.activities.invention.products, [
        { typeId: 1003, name: "Relic Blueprint", quantity: 10, probability: 0.34 }, { typeId: 9000, name: null, quantity: 1 }
    ]);
    assert.equal((await blueprintDetails(db, 1002)).activities.reaction.durationSeconds, 0);
    assert.equal((await blueprintDetails(db, 1003)).maxProductionLimit, null);
    assert.deepEqual((await blueprintsForProduct(db, 2001)).items.map(item => item.typeId), [1001]);
    assert.deepEqual((await blueprintsForProduct(db, 2002, "reaction")).items.map(item => item.typeId), [1002]);
    assert.deepEqual((await blueprintsForProduct(db, 1003, "invention")).items.map(item => item.typeId), [1001]);
    assert.deepEqual((await blueprintsForProduct(db, 2002)).items, []);
    db.exec(next.sql.slice(next.sql.indexOf("INSERT INTO sde_catalog")));
    assert.equal((await blueprintDetails(db, 1001)).maxProductionLimit, 10);
    db.exec(next.sql);
    db.exec(old.sql);
    db.exec((await catalogSql(blueprintTypes, 103)).sql);
    assert.equal((await blueprintDetails(db, 1001)).maxProductionLimit, 20);
    assert.equal(db.prepare("SELECT count(*) AS count FROM sde_blueprints").bind().first().count, 3);
    await assert.rejects(blueprintImport("20261213T010000Z", [blueprintRows[0], blueprintRows[0]]), /duplicate/);
});

test("corporation blueprint writes validate records, use revisions and compare only available runs", async t => {
    const db = database(t);
    db.exec((await blueprintImport("20261212T010000Z")).sql);
    const other = { ...manager, corporation: 999 };
    await assert.rejects(saveBlueprint(db, member, blueprintRecord), { status: 403 });
    for (const invalid of [{ typeId: 2001 }, { kind: "original" }, { remainingRuns: 0 }, { remainingRuns: null },
        { remainingRuns: 1.5 }, { quantity: 2 }, { me: 11 }, { te: 21 }, { status: "unknown" }, { typeId: 1002 }]) {
        await assert.rejects(saveBlueprint(db, manager, { ...blueprintRecord, ...invalid }), { status: 400 });
    }
    await assert.rejects(saveBlueprint(db, manager, { ...blueprintRecord, custodian: 77 }, undefined, async () => 999), { status: 400 });
    const copy = await saveBlueprint(db, manager, { ...blueprintRecord, custodian: 77 }, undefined, async () => manager.corporation);
    await saveBlueprint(db, manager, { ...blueprintRecord, remainingRuns: 5 });
    const original = await saveBlueprint(db, manager, { ...blueprintRecord, kind: "original", quantity: 3, remainingRuns: null, status: "reserved" });
    await saveBlueprint(db, other, { ...blueprintRecord, id: copy.id, remainingRuns: 99 });
    assert.equal((await listBlueprintInventory(db, member, { query: "vault", kind: "copy" })).items.length, 2);
    assert.equal((await listBlueprintInventory(db, other)).items[0].remainingRuns, 99);
    assert.equal((await compareBlueprintRuns(db, member, 1001, 19)).enough, true);
    const shortfall = await compareBlueprintRuns(db, member, 1001, 20);
    assert.equal(shortfall.enough, false);
    assert.equal(shortfall.missingRuns, 1);
    assert.equal(shortfall.copyRuns, 19);
    await assert.rejects(saveBlueprint(db, other, { operation: "archive", revision: original.revision }, original.id), { status: 404 });
    const updated = await saveBlueprint(db, manager, { ...original, status: "available" }, original.id);
    assert.equal(updated.revision, 2);
    assert.equal(updated.createdAt, original.createdAt);
    assert.equal((await compareBlueprintRuns(db, member, 1001, 30)).unlimited, true);
    assert.equal((await compareBlueprintRuns(db, member, 1001, 30, "invention")).unlimited, false);
    await assert.rejects(saveBlueprint(db, manager, { ...original, status: "in_use" }, original.id), { status: 409 });
    const archived = await saveBlueprint(db, manager, { operation: "archive", revision: copy.revision }, copy.id);
    assert.ok(archived.archivedAt);
    assert.equal((await compareBlueprintRuns(db, member, 1001, 6, "invention")).enough, false);
    assert.equal((await listBlueprintInventory(db, other)).items.length, 1);
});

test("Worker blueprint routes require sign-in and restrict modifications to managers", async t => {
    const db = database(t);
    db.exec((await blueprintImport("20261212T010000Z")).sql);
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const login = async identity => (await browserLogin(env, identity, false)).headers.getSetCookie()
        .find(value => value.startsWith("session=")).split(";")[0];
    const managerCookie = await login(manager);
    const memberCookie = await login(member);
    const api = (path, cookie, input) => worker.fetch(new Request(`${origin}/api/${path}`, {
        method: input ? "POST" : "GET", headers: { ...(cookie ? { cookie } : {}), "Content-Type": "application/json" },
        body: input && JSON.stringify(input)
    }), env);
    assert.equal((await api("blueprints/1001")).status, 401);
    assert.equal((await api("blueprint-inventory", memberCookie, blueprintRecord)).status, 403);
    const created = await api("blueprint-inventory", managerCookie, { ...blueprintRecord, corporation: 999 });
    assert.equal(created.status, 201);
    const entry = await created.json();
    assert.equal((await (await api("blueprints?productId=2001", memberCookie)).json()).items[0].typeId, 1001);
    assert.equal((await (await api("blueprints?q=survey", memberCookie)).json()).items[0].name, "Survey Blueprint");
    assert.equal((await (await api("blueprints/1001", memberCookie)).json()).activities.copying.durationSeconds, 5);
    assert.equal((await (await api("blueprint-inventory?kind=copy", memberCookie)).json()).items[0].id, entry.id);
    assert.equal((await (await api("blueprints/1001/availability?runs=14", memberCookie)).json()).enough, true);
    const update = await api(`blueprint-inventory/${entry.id}`, managerCookie, { ...entry, status: "in_use" });
    assert.equal(update.status, 200);
    assert.equal((await (await api("blueprints/1001/availability?runs=1", memberCookie)).json()).enough, false);
    assert.equal((await api(`blueprint-inventory/${entry.id}`, managerCookie, { operation: "archive", revision: 2 })).status, 200);
    assert.deepEqual((await (await api("blueprint-inventory", memberCookie)).json()).items, []);
});

const planTypes = [[101, "Assembly"], [102, "Subassembly"], [103, "Housing"], [104, "Compound"], [105, "Planet Product", 1042],
    [106, "Mineral", 18], [107, "Industry"], [108, "Compound Byproduct"], [109, "Invented Print"],
    [110, "Duplicate"], [111, "Duplicate"], [200, "Test Blueprint"], [201, "Assembly Blueprint"], [202, "Subassembly Blueprint"],
    [203, "Housing Blueprint"], [204, "Compound Formula"], [205, "Alternate Blueprint"], [206, "Circular Blueprint"]]
    .map(([typeID, en, groupID = 25]) => JSON.stringify({ typeID, name: { en }, groupID, published: typeID !== 200 }));
const recipeAmounts = entries => entries.map(([typeID, quantity]) => ({ typeID, quantity }));
function planRecipe(blueprintTypeID, activity, outputs, inputs, time = 10) {
    return { blueprintTypeID, maxProductionLimit: 1, activities: { [activity]: { time,
        materials: recipeAmounts(inputs), products: recipeAmounts(outputs), skills: [{ typeID: 107, level: 3 }] } } };
}
const planRecipes = [
    planRecipe(200, "manufacturing", [[101, 1]], [[106, 1000]]),
    { blueprintTypeID: 201, maxProductionLimit: 1, activities: {
        ...planRecipe(201, "manufacturing", [[101, 10]], [[102, 3], [103, 1], [104, 1], [108, 2]]).activities,
        ...planRecipe(201, "invention", [[109, 1]], [[106, 1]]).activities
    } },
    planRecipe(202, "manufacturing", [[102, 3]], [[104, 1], [106, 11]]),
    planRecipe(203, "manufacturing", [[103, 1]], [[104, 2]]),
    planRecipe(204, "reaction", [[104, 5], [108, 3]], [[105, 7]], 20),
    planRecipe(205, "manufacturing", [[101, 4]], [[106, 2]]),
    planRecipe(206, "manufacturing", [[101, 1]], [[101, 1]])
];

async function productionFixture(t, version) {
    const db = database(t, version);
    db.exec((await catalogSql(planTypes, 103, { release: "20261214T010000Z", lines: planRecipes.map(row => JSON.stringify(row)) })).sql);
    return db;
}

async function rifterFixture(t, includeWolf = false, importedSnapshotPath) {
    const db = database(t);
    if (importedSnapshotPath) {
        const source = pathToFileURL(importedSnapshotPath);
        source.searchParams.set("mode", "ro");
        db.prepare("ATTACH DATABASE ? AS pinned").bind(source.href).run();
        try {
            const active = db.prepare("SELECT build, release, snapshot FROM pinned.sde_catalog WHERE id = 1").bind().first();
            assert.deepEqual({ ...active }, {
                build: 3844434,
                release: "20261215T110706Z",
                snapshot: "20261215T110706Z:3844434-14c7a188a54b2dda5c044dea46debf7b58f9440991755cc17efd086ec33e58be"
            });
            db.exec("INSERT INTO sde_catalog SELECT * FROM pinned.sde_catalog");
            for (const table of ["sde_types", "sde_blueprints", "sde_blueprint_activities", "sde_blueprint_entries"]) {
                db.prepare(`INSERT INTO ${table} SELECT * FROM pinned.${table} WHERE snapshot = ?`).bind(active.snapshot).run();
            }
        } finally {
            db.exec("DETACH DATABASE pinned");
        }
        return db;
    }
    // Manufacturing rows from CCP SDE 20261215T110706Z, build 3844434. Only the used activity is loaded.
    const types = [[34, "Tritanium", 18], [35, "Pyerite", 18], [36, "Mexallon", 18], [37, "Isogen", 18],
        [587, "Rifter", 25], [691, "Rifter Blueprint", 105], [3380, "Industry", 268]];
    const blueprint = { blueprintTypeID: 691, maxProductionLimit: 30, activities: { manufacturing: {
        time: 6000, materials: recipeAmounts([[34, 32000], [35, 6000], [36, 2500], [37, 500]]),
        products: recipeAmounts([[587, 1]]), skills: [{ typeID: 3380, level: 1 }]
    } } };
    const blueprints = [blueprint];
    if (includeWolf) {
        types.push([11371, "Wolf", 324], [11372, "Wolf Blueprint", 105], [11548, "Nuclear Reactor Unit", 334],
            [11530, "Plasma Thruster", 334], [11542, "Fernite Carbide Composite Armor Plate", 334],
            [11536, "Ladar Sensor Cluster", 334], [11538, "Nanomechanical Microprocessor", 334],
            [11555, "Deflection Shield Emitter", 334], [3828, "Construction Blocks", 1034],
            [11478, "R.A.M.- Starship Tech", 332], [11399, "Morphite", 18], [11551, "Electrolytic Capacitor Unit", 334],
            [3395, "Advanced Small Ship Construction", 268], [11445, "Minmatar Starship Engineering", 270],
            [11452, "Mechanical Engineering", 270]);
        blueprints.push({ blueprintTypeID: 11372, maxProductionLimit: 1, activities: { manufacturing: {
            time: 120000,
            materials: recipeAmounts([[11548, 8], [11530, 23], [587, 1], [11542, 900], [11536, 30], [11538, 135],
                [11555, 30], [3828, 38], [11478, 6], [11399, 45], [11551, 90]]),
            products: recipeAmounts([[11371, 1]]),
            skills: [[3380, 5], [3395, 1], [11445, 1], [11452, 1]].map(([typeID, level]) => ({ typeID, level }))
        } } });
    }
    const typesJson = types.map(([typeID, en, groupID]) => JSON.stringify({ typeID, name: { en }, groupID, published: true }));
    db.exec((await catalogSql(typesJson, 3844434, { release: "20261215T110706Z", lines: blueprints.map(row => JSON.stringify(row)) })).sql);
    return db;
}

test("official Rifter task scope survives administrative edits and legacy scope drift blocks production proposals", async t => {
    const db = await rifterFixture(t);
    const admin = await projectApi(db, manager, true);
    const context = await approvedAllocProject(admin, { name: "Rifter scope", plan: { typeId: 587, quantity: 2, advanced: {} } },
        async post => {
            await post("/tasks/import", {});
            const { results: [row] } = db.prepare("SELECT id,details FROM project_tasks").bind().all();
            const original = JSON.parse(row.details);
            for (const change of [{ quantity: 3 }, { typeId: 34 }, { category: "mining" }, { dependencies: [] },
                { sourceJob: null }, { planRevision: 2 }, { outputs: [] }, { runs: 1 }, { blueprintTypeId: 1 },
                { materials: [] }, { durationSeconds: 1 }, { facilityId: null }, { modifiers: {} }]) {
                await post(`/tasks/${row.id}`, change, 409);
            }
            await post(`/tasks/${row.id}`, { title: "Stage Rifter build", department: "Assembly", priority: "high" });
            const edited = JSON.parse(db.prepare("SELECT details FROM project_tasks WHERE id=?").bind(row.id).first().details);
            assert.deepEqual(edited, { ...original, title: "Stage Rifter build", department: "Assembly", priority: "high" });
            db.prepare("UPDATE project_tasks SET details=json_set(details,'$.quantity',3) WHERE id=?").bind(row.id).run();
        });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    const proposal = (await responseJson(admin(context.path + "/proposals"))).items.find(row => row.facts.jobId);
    assert.equal(proposal.readiness, "blocked");
    assert.ok(proposal.blockers.some(row => row.code === "imported_scope"));
    await context.post(`/proposals/${proposal.id}`, { operation: "approve", proposalRevision: proposal.revision }, 409);
});

test("planner aggregates shared demand, co-products, stock, whole runs, ME batches and reaction requirements", async t => {
    const db = await productionFixture(t);
    await stockLevel(db, manager, { item: "Compound", previous: 0, quantity: 5 });
    await stockLevel(db, manager, { item: "Duplicate", previous: 0, quantity: 20 });
    await stockLevel(db, manager, { item: "Unknown Cargo", previous: 0, quantity: 40 });
    const order = { ...request, id: crypto.randomUUID(), plan: { kind: "Manufacturing", materials: { Compound: 3 } } };
    await createOrder(db, member, order);
    await accountOrder(db, member, order.id, { revision: 1, operation: "reserve" });
    await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 202, remainingRuns: 1, me: 10 });
    await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 204, kind: "original", remainingRuns: null, me: 10 });
    const other = { ...manager, corporation: 999 };
    await stockLevel(db, other, { item: "Compound", previous: 0, quantity: 99 });
    await saveBlueprint(db, other, { ...blueprintRecord, typeId: 202, kind: "original", remainingRuns: null, me: 10 });
    const stockBefore = db.prepare("SELECT * FROM stock_balance ORDER BY corporation,item").bind().all();
    const ordersBefore = db.prepare("SELECT * FROM orders").bind().all();
    const copiesBefore = db.prepare("SELECT * FROM corporate_blueprints ORDER BY corporation,id").bind().all();

    const plan = await calculateProduction(productionData(db, member.corporation), { typeId: 101, quantity: 11 });
    assert.equal(plan.complete, true);
    assert.equal(plan.blueprintsReady, false);
    const requirement = id => plan.requirements.find(item => item.typeId === id);
    const production = id => plan.production.find(recipe => recipe.blueprintTypeId === id);
    assert.equal(production(201).runs, 2);
    assert.deepEqual(requirement(101).excludedBlueprints.map(recipe => recipe.blueprintTypeId), [200]);
    assert.equal(production(201).products[0].surplus, 9);
    assert.equal(production(201).maxProductionLimit, 1);
    assert.equal(production(202).runs, 2);
    assert.deepEqual(production(202).blueprint.batches.map(batch => [batch.kind, batch.runs, batch.me]), [["copy", 1, 10], ["assumed", 1, 0]]);
    assert.deepEqual(production(202).materials.map(row => [row.typeId, row.baseQuantity, row.adjustedQuantity]), [[104, 2, 2], [106, 22, 21]]);
    assert.deepEqual([requirement(104).grossRequired, requirement(104).stockTotal, requirement(104).stockReserved,
        requirement(104).stockAvailable, requirement(104).stockAllocated, requirement(104).shortage, requirement(104).proposedProduction],
    [8, 5, 3, 2, 2, 6, 10]);
    assert.equal(production(204).runs, 2);
    assert.equal(production(204).activity, "reaction");
    assert.equal(production(204).materials[0].adjustedQuantity, 14);
    assert.equal(production(204).blueprint.batches[0].me, null);
    assert.equal(requirement(105).planetary, true);
    assert.equal(requirement(105).proposedProcurement, 14);
    assert.equal(requirement(108).proposedProduction, 6);
    assert.deepEqual(plan.consolidated.intermediateTypeIds, [102, 103, 104, 108]);
    assert.deepEqual(plan.consolidated.terminalTypeIds, [105, 106]);
    assert.deepEqual(plan.consolidated.stockAllocationTypeIds, [104]);
    assert.equal(plan.surplus.find(item => item.typeId === 108).quantity, 2);
    assert.equal(plan.totalBaseDurationSeconds, 100);
    assert.deepEqual(plan.requiredSkills.map(skill => [skill.typeId, skill.level]), [[107, 3]]);
    assert.ok(plan.warnings.some(issue => issue.code === "AMBIGUOUS_STOCK_NAME"));
    assert.ok(plan.warnings.some(issue => issue.code === "UNRESOLVED_STOCK_NAME"));
    assert.ok(plan.warnings.some(issue => issue.code === "PLANETARY_NOT_MODELED"));
    assert.ok(plan.warnings.some(issue => issue.code === "REPROCESSING_NOT_MODELED"));
    assert.deepEqual(await calculateProduction(productionData(db, member.corporation), { typeId: 101, quantity: 11 }), plan);
    assert.deepEqual(db.prepare("SELECT * FROM stock_balance ORDER BY corporation,item").bind().all(), stockBefore);
    assert.deepEqual(db.prepare("SELECT * FROM orders").bind().all(), ordersBefore);
    assert.deepEqual(db.prepare("SELECT * FROM corporate_blueprints ORDER BY corporation,id").bind().all(), copiesBefore);
});

test("planner supports explicit recipes and sourcing, warns about unsupported mechanisms and rejects unsafe graphs", async t => {
    const db = await productionFixture(t);
    const data = productionData(db, member.corporation);
    const alternate = { typeId: 101, blueprintTypeId: 205, activity: "manufacturing" };
    const plan = await calculateProduction(data, { typeId: 101, quantity: 5, assumedME: 10, overrides: [alternate,
        { typeId: 106, strategy: "inventory" }] });
    assert.equal(plan.production[0].runs, 2);
    assert.equal(plan.production[0].materials[0].adjustedQuantity, 4);
    assert.equal(plan.production[0].blueprint.batches[0].me, 10);
    assert.equal(plan.requirements.find(item => item.typeId === 106).unresolvedQuantity, 4);
    assert.equal(plan.supplyComplete, false);
    for (const strategy of ["purchase", "terminal"]) {
        const result = await calculateProduction(data, { typeId: 101, quantity: 1, defaultStrategy: strategy });
        assert.equal(result.production.length, 0);
        assert.equal(result.requirements[0].proposedProcurement, 1);
    }
    const unsupported = await calculateProduction(data, { typeId: 109, quantity: 1 });
    assert.deepEqual(unsupported.requirements[0].unsupportedActivities, ["invention"]);
    assert.equal(unsupported.warnings[0].code, "UNSUPPORTED_ACTIVITY");
    assert.equal((await calculateProduction(data, { typeId: 106, quantity: Number.MAX_SAFE_INTEGER })).requirements[0].shortage, Number.MAX_SAFE_INTEGER);
    for (const [changes, code] of [
        [{ overrides: [{ ...alternate, blueprintTypeId: 206 }] }, "CYCLE"], [{ maxDepth: 1 }, "DEPTH_LIMIT"],
        [{ maxNodes: 2 }, "NODE_LIMIT"], [{ quantity: Number.MAX_SAFE_INTEGER, overrides: [alternate] }, "QUANTITY_OVERFLOW"],
        [{ overrides: [{ ...alternate, blueprintTypeId: 202 }] }, "INVALID_RECIPE"],
        [{ overrides: [{ ...alternate, blueprintTypeId: 200 }] }, "INVALID_RECIPE"], [{ quantity: 1.5 }, "INVALID_INPUT"]
    ]) {
        await assert.rejects(calculateProduction(data, { typeId: 101, quantity: 1, ...changes }), error => error.issue?.code === code);
    }
});

test("authenticated members can calculate read-only plans and receive structured graph errors", async t => {
    const db = await productionFixture(t);
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const login = await browserLogin(env, member, false);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const api = (input, headers = {}) => worker.fetch(new Request(`${origin}/api/production-plan`, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(input)
    }), env);
    assert.equal((await api({ typeId: 101, quantity: 5 })).status, 401);
    assert.equal((await api({ typeId: 101, quantity: 5 }, { cookie, origin: "https://other.example" })).status, 403);
    const result = await api({ typeId: 101, quantity: 5 }, { cookie });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).target.typeId, 101);
    const limited = await api({ typeId: 101, quantity: 5, maxNodes: 1 }, { cookie });
    assert.equal(limited.status, 422);
    const error = await limited.json();
    assert.equal(error.complete, false);
    assert.equal(error.issues[0].code, "NODE_LIMIT");
});

const facilityInput = { name: "Industry Yard", structureType: "Manual Upwell profile", systemId: 30000142, security: "low",
    operational: true, activities: { manufacturing: { slots: 4 }, reaction: { slots: 4 } } };

async function availableProducer(db, identity, skills, slots = 4) {
    await saveProfile(db, identity, { skills, revision: null });
    const { profiles } = await program(db, identity);
    await availability(db, identity, { base: "Test system", slots, untilUtc: new Date(Date.now() + 86400000).toISOString(),
        revision: profiles.find(profile => profile.pilot === identity.pilot).revision });
}

test("advanced manufacturing rounds each split job and estimates installation, inventory, profit and make-or-buy exactly", async t => {
    const db = await productionFixture(t);
    const facility = await saveFacility(db, manager, { ...facilityInput, activities: { manufacturing: { slots: 2,
        materialReduction: "20", timeReduction: "10", indexReduction: "20", tax: "1" } }, rigs: [{ name: "Explicit test rig",
        activity: "manufacturing", blueprintTypeIds: [205], materialReduction: "10", timeReduction: "10", securityMultiplier: "2" }] });
    await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 205, remainingRuns: 3, me: 10, te: 20 });
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 1 });
    await availableProducer(db, member, { Industry: 3, "Advanced Industry": 1 }, 2);
    await availableProducer(db, builder, { Industry: 1 }, 2);
    const before = db.prepare("SELECT * FROM corporate_blueprints").bind().all();
    const stockBefore = db.prepare("SELECT * FROM stock").bind().all();
    const plan = await advancedProduction(db, manager, { typeId: 101, quantity: 9, overrides: [
        { typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }
    ], advanced: { facilityIds: { manufacturing: facility.id }, maxRunsPerJob: 2, skills: { industry: 1, advancedIndustry: 1 },
        costs: { inventoryBasis: "acquisition", prices: [{ typeId: 106, manual: "10.01", acquisition: "4", adjusted: "100" },
            { typeId: 101, manual: "26" }], salePrice: "20", salesTax: "7.5", alpha: true, extraExpenses: "2", systemIndices: { manufacturing: "0.05" } } } });
    assert.deepEqual(plan.jobs.map(job => [job.runs, job.materials[0].quantity, job.durationSeconds, job.installationCost]),
        [[2, 3, 11, "37.00"], [1, 2, 6, "18.50"]]);
    assert.equal(plan.requirements.find(row => row.typeId === 106).grossRequired, 5);
    assert.equal(plan.jobs[0].producers.insufficientSkills, 1);
    assert.deepEqual(plan.jobs.map(job => [job.proposed.startSeconds, job.proposed.endSeconds]), [[0, 11], [11, 17]]);
    assert.equal(plan.schedule.criticalPathSeconds, 11);
    assert.equal(plan.schedule.projectedDurationSeconds, 17);
    assert.equal(plan.costs.procurement, "40.04");
    assert.equal(plan.costs.inventoryAcquisition, "4.00");
    assert.equal(plan.costs.inventoryReplacement, "10.01");
    assert.equal(plan.costs.total, "101.54");
    assert.equal(plan.costs.projectedCash, "97.54");
    assert.equal(plan.costs.profit, "64.96");
    assert.equal(plan.costs.breakEvenUnitPrice, "12.20");
    assert.equal(plan.costs.comparisons[0].estimatedBuildCost, "99.54");
    assert.equal(plan.costs.comparisons[0].estimatedBuyCost, "234.00");
    assert.equal(plan.costs.comparisons[0].lowerQuotedCost, "produce");
    assert.deepEqual(db.prepare("SELECT * FROM corporate_blueprints").bind().all(), before);
    assert.deepEqual(db.prepare("SELECT * FROM stock").bind().all(), stockBefore);
    const exhausted = await advancedProduction(db, member, { typeId: 101, quantity: 13, overrides: [
        { typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }
    ], advanced: { facilityIds: { manufacturing: facility.id } } });
    assert.equal(exhausted.production[0].blueprint.uncoveredRuns, 1);
    assert.equal(exhausted.schedule.projectedDurationSeconds, null);
    assert.equal(exhausted.costs.profit, null);
});

test("schedule respects reaction rules, prerequisites and parallel producer capacity", async t => {
    const db = await productionFixture(t);
    const yard = await saveFacility(db, manager, { ...facilityInput, activities: { manufacturing: { slots: 4 }, reaction: { slots: 2,
        materialReduction: "20", timeReduction: "25" } } });
    await availableProducer(db, member, { Industry: 3, Reactions: 2 });
    await availableProducer(db, builder, { Industry: 3 });
    await createPool(db, manager, { name: "Science", requirements: { Industry: 3, Reactions: 2 } });
    for (const typeId of [201, 202, 203, 204]) await saveBlueprint(db, manager, { ...blueprintRecord, typeId, kind: "original", remainingRuns: null,
        me: typeId === 204 ? 10 : 0, te: typeId === 204 ? 20 : 0 });
    const plan = await advancedProduction(db, manager, { typeId: 101, quantity: 1, advanced: {
        facilityIds: { manufacturing: yard.id, reaction: yard.id }, skills: { reactions: 2 }, pools: { reaction: "Science" },
        costs: { prices: [{ typeId: 105, manual: "1", adjusted: "10" }, { typeId: 106, manual: "1", adjusted: "10" },
            ...[102, 103, 104, 108].map(typeId => ({ typeId, adjusted: "10" }))], systemIndices: { reaction: "0.10", manufacturing: "0.05" } } } });
    const job = id => plan.jobs.find(row => row.blueprintTypeId === id);
    assert.equal(job(204).durationSeconds, 14);
    assert.equal(job(204).blueprint.me, null);
    assert.equal(job(204).blueprint.te, null);
    assert.equal(job(204).materials[0].quantity, 6);
    assert.equal(job(204).installationCost, "9.80");
    assert.equal(job(204).producers.unknownSkills, 1);
    assert.deepEqual([job(202).proposed.startSeconds, job(203).proposed.startSeconds], [14, 14]);
    assert.equal(job(201).proposed.startSeconds, 24);
    assert.equal(plan.schedule.criticalPathSeconds, 34);
    assert.equal(plan.schedule.projectedDurationSeconds, 34);
    assert.equal(plan.costs.procurement, "17.00");
    // 17 ISK for materials, plus installation charges of 6.30, 10.80, 1.80 and 9.80.
    assert.equal(plan.costs.total, "45.70");
    assert.equal(plan.costs.profitComplete, false);
    assert.ok(plan.costs.comparisons.filter(row => [104, 108].includes(row.typeId)).every(row => row.estimatedBuildCost === null));
});

test("public industry reference refresh honors expiry, ETags, stale policy and exact prices", async t => {
    const db = await productionFixture(t);
    const now = Date.parse("2026-12-16T00:00:00Z");
    let requests = 0;
    let expired = false;
    const fetcher = async (url, { headers }) => {
        requests++;
        const payload = url.includes("/markets/") ? '[{"type_id":101,"average_price":9007199254740993.12,"adjusted_price":2.125}]' :
            '[{"solar_system_id":30000142,"cost_indices":[{"activity":"manufacturing","cost_index":0.0123456}]}]';
        if (expired) {
            assert.equal(headers["If-None-Match"], '"test"');
            return new Response(null, { status: 304, headers: { Expires: "Wed, 16 Dec 2026 03:00:00 GMT" } });
        }
        return new Response(payload, { headers: { ETag: '"test"', Expires: "Wed, 16 Dec 2026 01:00:00 GMT",
            "Last-Modified": "Wed, 16 Dec 2026 00:00:00 GMT" } });
    };
    await refreshReference(db, fetcher, now);
    await refreshReference(db, fetcher, now + 1000);
    assert.equal(requests, 2);
    const snapshot = await industryReference(db, [101], [30000142], new Date(now).toISOString());
    assert.deepEqual(snapshot.prices.get(101).values, ["2.125", "9007199254740993.12"]);
    assert.equal(snapshot.systems.get(30000142).values[0], "0.0123456");
    const input = { typeId: 101, quantity: 2, defaultStrategy: "purchase", advanced: { costs: { marketMethod: "esiAverage" } } };
    assert.equal((await advancedProduction(db, member, input, now)).costs.total, "18014398509481986.24");
    const stale = await advancedProduction(db, member, input, now + 7200000);
    assert.equal(stale.costs.total, null);
    assert.equal(stale.costs.issues[0].code, "PROCUREMENT_PRICE_MISSING");
    input.advanced.costs.allowStale = true;
    const accepted = await advancedProduction(db, member, input, now + 7200000);
    assert.equal(accepted.costs.total, "18014398509481986.24");
    assert.equal(accepted.costs.usesStalePrices, true);
    expired = true;
    await refreshReference(db, fetcher, now + 7200000);
    assert.equal(requests, 4);
    assert.equal((await industryReference(db, [101], [], new Date(now + 7200000).toISOString())).metadata.prices.stale, false);
    const afterExpiry = now + 14400000;
    const malformed = await refreshReference(db, async url => url.includes("/markets/")
        ? Response.json([{ type_id: 101, average_price: "incomplete" }])
        : new Response("[]", { headers: { "Content-Length": "9000000" } }), afterExpiry);
    assert.equal(malformed.outcomes.prices, "unavailable");
    assert.equal(malformed.outcomes.systems, "unavailable");
    const preserved = await industryReference(db, [101], [30000142], new Date(afterExpiry).toISOString());
    assert.deepEqual(preserved.prices.get(101).values, ["2.125", "9007199254740993.12"]);
    assert.equal(preserved.systems.get(30000142).values[0], "0.0123456");
});

test("facility writes require an authorized manager and profiles cannot cross corporations", async t => {
    const db = await productionFixture(t);
    const other = { ...manager, corporation: 999 };
    await assert.rejects(saveFacility(db, member, facilityInput), { status: 403 });
    await assert.rejects(saveFacility(db, manager, { ...facilityInput, security: "high" }), { status: 400 });
    const profile = await saveFacility(db, manager, facilityInput);
    const edited = await saveFacility(db, manager, { ...facilityInput, name: "Updated Yard", revision: profile.revision }, profile.id);
    assert.equal(edited.revision, 2);
    await assert.rejects(saveFacility(db, manager, { ...facilityInput, revision: 1 }, profile.id), { status: 409 });
    assert.deepEqual(await facilities(db, other.corporation), []);
    await assert.rejects(saveFacility(db, other, { ...facilityInput, revision: profile.revision }, profile.id), { status: 404 });
    await assert.rejects(advancedProduction(db, other, { typeId: 101, quantity: 1, advanced: { facilityIds: { manufacturing: profile.id } } }), { status: 400 });
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const session = await browserLogin(env, member, false);
    const cookie = session.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const call = (path, data) => worker.fetch(new Request(origin + path, { method: "POST",
        headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify(data) }), env);
    assert.equal((await call("/api/production-facilities", facilityInput)).status, 403);
    const response = await call("/api/production-plan", { typeId: 101, quantity: 1, advanced: { facilityIds: { manufacturing: profile.id } } });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).jobs.length);
});

test("regional top of book uses every page, rejects incomplete snapshots and supports bid and ask valuation", async t => {
    const db = await productionFixture(t);
    const now = Date.parse("2026-12-16T00:00:00Z");
    let count = 0;
    const pages = [[{ is_buy_order: true, price: 8.5 }, { is_buy_order: false, price: 13.25 }],
        [{ is_buy_order: true, price: 9.25 }, { is_buy_order: false, price: 12.75 }]];
    const fetcher = async (url, { headers }) => {
        count++;
        assert.equal(headers["If-None-Match"], undefined);
        const page = Number(new URL(url).searchParams.get("page"));
        return Response.json(pages[page - 1].map(row => ({ ...row, type_id: 101, volume_remain: 1 })),
            { headers: { "X-Pages": "2", Expires: "Wed, 16 Dec 2026 01:00:00 GMT" } });
    };
    const result = await refreshMarketQuote(db, 10000002, 101, fetcher, now);
    assert.equal(result.quote.bid, "9.25");
    assert.equal(result.quote.ask, "12.75");
    await refreshMarketQuote(db, 10000002, 101, fetcher, now + 20000);
    assert.equal(count, 2);
    for (const [marketMethod, total] of [["marketBuy", "18.50"], ["marketSell", "25.50"]]) {
        const plan = await advancedProduction(db, member, { typeId: 101, quantity: 2, defaultStrategy: "purchase",
            advanced: { costs: { marketMethod, marketRegionId: 10000002, salePrice: "20" } } }, now);
        assert.equal(plan.costs.total, total);
        assert.equal(plan.costs.profit, null);
        assert.deepEqual(plan.costs.profitIssues, ["SALES_TAX_ASSUMPTION_MISSING"]);
    }
    const incomplete = await refreshMarketQuote(db, 10000002, 101, async () => Response.json([], { headers: { "X-Pages": "13" } }), now + 7200000);
    assert.equal(incomplete.outcome, "book-incomplete");
    assert.equal(incomplete.quote.stale, true);
    assert.equal(incomplete.quote.ask, "12.75");
});

test("duration limits split jobs and capital construction requires a manually confirmed capable facility", async t => {
    const db = database(t);
    const capitalTypes = planTypes.map(line => {
        const type = JSON.parse(line);
        return type.typeID === 101 ? JSON.stringify({ ...type, groupID: 485 }) : line;
    });
    const long = planRecipe(201, "manufacturing", [[101, 1]], [[106, 2]], 1500000);
    db.exec((await catalogSql(capitalTypes, 103, { release: "20261214T010000Z", lines: [JSON.stringify(long)] })).sql);
    const high = await saveFacility(db, manager, { ...facilityInput, security: "high", activities: { manufacturing: { slots: 1 } } });
    const low = await saveFacility(db, manager, { ...facilityInput, capital: true });
    await availableProducer(db, manager, { Industry: 3 }, 2);
    await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 201, kind: "original", remainingRuns: null, me: 0, te: 0 });
    const input = { typeId: 101, quantity: 3, advanced: { facilityIds: { manufacturing: high.id } } };
    const plan = await advancedProduction(db, manager, input);
    assert.deepEqual(plan.jobs.map(job => job.runs), [1, 1, 1]);
    assert.ok(plan.jobs.every(job => job.facilityId === null && job.eligibleFacilityIds.includes(low.id)));
    assert.equal(plan.schedule.projectedDurationSeconds, null);
    input.advanced.facilityIds.manufacturing = low.id;
    input.advanced.assumedTE = 20;
    const compatible = await advancedProduction(db, manager, input);
    assert.ok(compatible.jobs.every(job => job.facilityId === low.id && job.blueprint.te === 0));
});

async function projectApi(db, identity, preview = false) {
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const session = await browserLogin(env, identity, false);
    const cookie = session.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    return (path = "", input) => handle(new Request(`${origin}/api/projects${path}`, {
        method: input ? "POST" : "GET", headers: { cookie, "Content-Type": "application/json" }, body: input && JSON.stringify(input)
    }), env, preview);
}

async function responseJson(request, status = 200) {
    const response = await request;
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
}

async function commandApi(db, identity) {
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const session = identity ? await browserLogin(env, identity, true) : null;
    const cookie = session?.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    return (suffix = "") => handle(new Request(origin + "/api/command-center" + suffix, { headers: cookie ? { cookie } : {} }), env, true);
}

test("project snapshots preserve prior approved requirements and expose recalculation changes", async t => {
    const db = await productionFixture(t);
    const author = await projectApi(db, member), admin = await projectApi(db, manager);
    let project = await responseJson(author("", { name: "Assembly campaign", plan: { typeId: 101, quantity: 11, advanced: {} } }), 201);
    const path = `/${project.id}`;
    const original = await responseJson(author(path + "/plans/1"));
    assert.equal(original.snapshot.target.quantity, 11);
    assert.ok(original.snapshot.jobs.length > 1);
    assert.equal(original.release, "20261214T010000Z");
    const imported = await responseJson(author(path + "/tasks/import", { revision: project.revision }));
    assert.equal(imported.imported, original.snapshot.jobs.length);
    assert.equal((await responseJson(author(path + "/tasks/import", { revision: imported.revision }))).imported, 0);
    project = await responseJson(author(path + "/status", { revision: imported.revision, status: "planning" }));
    project = await responseJson(author(path + "/status", { revision: project.revision, status: "pending_approval" }));
    await responseJson(author(path + "/status", { revision: project.revision, status: "approved", planRevision: 1, approvedBudget: "100.00" }), 403);
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "approved", planRevision: 1, approvedBudget: "100.00" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "active" }));
    project = await responseJson(author(path + "/plans/recalculate", { revision: project.revision, quantity: 21 }), 201);
    const active = await responseJson(author(path));
    assert.equal(active.planRevision, 1);
    assert.equal(active.approval.budget, "100.00");
    assert.equal(active.candidate.version, 2);
    assert.ok(active.candidate.comparison.resources.some(row => row.after.required > row.before.required));
    assert.ok(active.candidate.comparison.jobs.length);
    await responseJson(admin(path + "/plans/apply", { revision: project.revision, planRevision: 2 }), 409);
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "on_hold" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "planning" }));
    project = await responseJson(author(path + "/plans/apply", { revision: project.revision, planRevision: 2 }));
    const revised = await responseJson(author(path));
    assert.equal(revised.approval, null);
    assert.equal(revised.targets[0].quantity, 21);
    assert.deepEqual(revised.tasks.map(task => task.id), active.tasks.map(task => task.id));
    assert.equal((await responseJson(author(path + "/plans/1"))).snapshot.target.quantity, 11);
    assert.ok(revised.activity.items.some(row => row.kind === "status_changed" && row.data.approval?.planRevision === 1));
    await responseJson(author(path + "/status", { revision: project.revision, status: "pending_approval" }), 409);
    const carried = await responseJson(author(`${path}/tasks/${revised.tasks[0].id}`, { revision: project.revision, operation: "carry_forward", reason: "Still required" }));
    assert.equal((await responseJson(author(path))).tasks.find(task => task.id === revised.tasks[0].id).reviewedPlanRevision, 2);
    assert.equal(carried.revision, project.revision + 1);
    const foreign = { ...manager, corporation: 999 };
    await assert.rejects(findProject(db, foreign, project.id), { status: 404 });
    const persisted = await findProject(db, member, project.id);
    assert.equal((await readPlan(db, persisted, 2)).snapshot.target.quantity, 21);
});

test("project tasks honor dependencies and attribute linked orders and reservations exactly once", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true), regular = await projectApi(db, member, true);
    let project = await responseJson(admin("", { name: "Manual industrial project", estimatedBudget: "200.00", participants: [member.pilot],
        resources: [{ typeId: 106, quantity: 10 }] }), 201);
    const path = `/${project.id}`;
    const first = await responseJson(admin(path + "/tasks", { revision: project.revision, title: "Prepare site", quantity: 1, estimate: "20.00",
        category: "administrative", assignee: member.pilot }), 201);
    const second = await responseJson(admin(path + "/tasks", { revision: first.revision, title: "Build assembly", quantity: 4, typeId: 101,
        estimate: "80.00", category: "manufacturing", dependencies: [first.taskId] }), 201);
    const spare = await responseJson(admin(path + "/tasks", { revision: second.revision, title: "Build a separate batch", quantity: 4,
        typeId: 101, category: "manufacturing" }), 201);
    const firstPath = `${path}/tasks/${first.taskId}`, secondPath = `${path}/tasks/${second.taskId}`;
    await responseJson(admin(firstPath, { revision: spare.revision, dependencies: [second.taskId] }), 409);
    await responseJson(admin(secondPath, { revision: spare.revision, parentId: second.taskId }), 409);
    project = await responseJson(admin(path + "/status", { revision: spare.revision, status: "planning" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "pending_approval" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "approved", planRevision: null, approvedBudget: "125.00" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "active" }));
    await responseJson(admin(secondPath, { revision: project.revision, operation: "progress", status: "ready" }), 409);
    project = await responseJson(regular(firstPath, { revision: project.revision, operation: "progress", status: "ready" }));
    project = await responseJson(regular(firstPath, { revision: project.revision, operation: "progress", status: "completed", completedQuantity: 1 }));
    project = await responseJson(admin(firstPath, { revision: project.revision, operation: "cost", actualCost: "20.12" }));
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 7 });
    const order = { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4, plan: { kind: "Manufacturing", materials: { Mineral: 6 } } };
    await createOrder(db, member, order);
    await accountOrder(db, manager, order.id, { revision: 1, operation: "reserve" });
    await responseJson(regular(secondPath, { revision: project.revision, operation: "link_order", orderId: order.id }), 403);
    project = await responseJson(admin(secondPath, { revision: project.revision, operation: "link_order", orderId: order.id }));
    await responseJson(admin(`${path}/tasks/${spare.taskId}`, { revision: project.revision, operation: "link_order", orderId: order.id }), 409);
    project = await responseJson(admin(`${path}/tasks/${spare.taskId}`, { revision: project.revision, operation: "progress", status: "cancelled" }));
    const linked = await responseJson(regular(path));
    assert.deepEqual(linked.resources.items.map(row => [row.required, row.stock, row.reserved, row.confirmed, row.proposed, row.shortage]), [[10, 7, 6, 6, 1, 3]]);
    assert.equal(linked.progress.overall.percent, 50);
    assert.equal(linked.tasks.find(task => task.id === second.taskId).order.status, "REQUESTED");
    await responseJson(admin(secondPath, { revision: project.revision, operation: "cost", actualCost: "280" }), 409);
    await responseJson(admin(path + "/status", { revision: project.revision, status: "completed" }), 409);
    let revision = 2;
    for (const next of ["APPROVED", "PRODUCTION", "READY", "TRANSIT", "DELIVERED", "COMPLETE"]) await changeOrder(db, manager, order.id, { next, revision: revision++ });
    await responseJson(admin(path + "/status", { revision: project.revision, status: "completed" }), 409);
    await recordReceipt(db, manager, order.id, receiptInput(revision++, 101, 4));
    await accountOrder(db, manager, order.id, { revision, operation: "actual", costs: { Materials: "30.33", Installation: "10.00", "Sale proceeds": "500.00" } });
    project = await responseJson(admin(path + "/expenses", { revision: project.revision, category: "administrative", description: "Documentation", amount: "1.55" }));
    const fulfilled = await responseJson(admin(path));
    assert.equal(fulfilled.progress.overall.percent, 100);
    assert.equal(fulfilled.resources.items[0].confirmed, 0);
    assert.equal(fulfilled.financial.actualRecorded, "62.00");
    assert.equal(fulfilled.financial.workOrderRecorded, "40.33");
    assert.equal(fulfilled.financial.remainingBudget, "63.00");
    assert.equal(fulfilled.financial.verifiedWallet, null);
    const requesterView = await responseJson(regular(path));
    assert.equal(requesterView.financial, null);
    assert.equal(requesterView.tasks.find(task => task.id === second.taskId).actualCost, "40.33");
    assert.equal((await responseJson(regular(""))).items.find(row => row.id === project.id).progress.overall.percent, 100);
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "completed" }));
    project = await responseJson(admin(path + "/status", { revision: project.revision, status: "archived" }));
    assert.equal((await responseJson(regular(path))).status, "archived");
    assert.equal((await responseJson(regular(""))).items.some(row => row.id === project.id), false);
    const other = await createProject(db, manager, { name: "Zero task project" });
    const [winner, loser] = await Promise.allSettled([transitionProject(db, await findProject(db, manager, other.id), manager,
        { revision: 1, status: "planning" }), transitionProject(db, await findProject(db, manager, other.id), manager,
        { revision: 1, status: "cancelled" })]);
    assert.deepEqual([winner, loser].map(result => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((await responseJson(regular(`/${other.id}`))).progress.overall.percent, null);
});

async function approvedAllocProject(api, input, setup, activate = true, approvedBudget = "0") {
    const created = await responseJson(api("", input), 201);
    const path = `/${created.id}`;
    let revision = created.revision;
    const post = async (suffix, input, expected = 200) => {
        const result = await responseJson(api(path + suffix, { ...input, revision }), expected);
        if (expected < 400 && result.revision !== undefined) revision = result.revision;
        return result;
    };
    if (setup) await setup(post);
    await post("/status", { status: "planning" });
    await post("/status", { status: "pending_approval" });
    await post("/status", { status: "approved", planRevision: created.planRevision, approvedBudget });
    if (activate) await post("/status", { status: "active" });
    const payload = (operation, input = {}, requestId = crypto.randomUUID()) => ({ operation, reason: "Allocation test",
        planRevision: created.planRevision, requestId, ...input });
    return { path, post, payload, version: () => revision, allocation: (operation, supply, status) => post("/allocations", payload(operation, supply), status) };
}

const inventoryLine = (typeId, quantity) => ({ kind: "stock", typeId, quantity, purpose: "Approved materials" });

function historicalStock(db, projectId, typeId, name) {
    db.prepare(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<2005)
        INSERT INTO resource_allocations (corporation,id,project_id,kind,type_id,stock_name,quantity,approved_limit,status,
            purpose,created_by,actor,actor_name,action,reason,created_at,updated_at)
        SELECT ?,printf('history-%s-%05d',?,n),?,'stock',?,?,1,1,'consumed','Earlier input',?,?,'Manager','consume','',
            '2026-12-01','2026-12-01' FROM sequence`)
        .bind(manager.corporation, projectId, projectId, typeId, name, manager.pilot, manager.pilot).all();
}

function unrelatedBlueprints(db) {
    db.prepare(`WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<2005)
        INSERT INTO corporate_blueprints (corporation,id,blueprint_type_id,kind,me,te,quantity,location,status,notes,created_at,updated_at)
        SELECT ?,printf('unrelated-%05d',n),9999,'original',0,0,1,'Other hub','available','','2026-12-01','2026-12-01' FROM sequence`)
        .bind(manager.corporation).all();
}

test("whole-line selection finds exact subsets with deterministic priorities and distinguishes failure outcomes", t => {
    const line = (id, quantity, extras = {}) => ({ id, quantity, kind: "stock", typeId: 1, taskId: null, orderId: null,
        planRevision: 3, status: "reserved", ...extras });
    const select = (quantity, lines, explicit) => transferSelection([{ typeId: 1, quantity }], lines, "task", explicit, 3);
    const lines = [line("a", 6), line("b", 5, { taskId: "task" }), line("c", 5), line("d", 5)];
    assert.deepEqual(select(10, [line("a", 6), line("b", 5), line("c", 5)]).picked, ["b", "c"]);
    assert.deepEqual(select(10, lines.reverse()).picked, ["b", "c"]);
    assert.deepEqual(select(10, [...lines, line("single", 10)]).picked, ["single"]);
    assert.deepEqual(select(10, lines, ["b", "d"]).picked, ["b", "d"]);
    for (const ids of [["a", "b"], ["b"], ["b", "b"], ["b", "missing"]]) {
        assert.equal(select(10, lines, ids).issues[0].code, "invalid_selection");
    }
    assert.deepEqual(select(10, [line("a", 6), line("b", 5, { planRevision: 2 }), line("c", 5, { orderId: "other" }),
        line("d", 5, { taskId: "other" })]).issues.map(({ code, quantity }) => [code, quantity]), [["insufficient_commitments", 4]]);
    assert.equal(select(10, [line("a", 6), line("b", 5)]).issues[0].code, "no_exact_combination");
    const target = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(select(target, [line("a", target - 4), line("b", 5), line("c", target - 5)]).picked, ["b", "c"]);
    const now = performance.now();
    assert.equal(select(59999, Array.from({ length: 2000 }, (_, i) =>
        line(String(i).padStart(4, "0"), i < 15 ? 2 ** (i + 1) : 2))).issues[0].code, "search_limit");
    t.diagnostic(`Bounded exact selection with 2,000 lines took ${(performance.now() - now).toFixed(2)} ms locally`);
});

test("allocation pages and recovery remain available after an upgrade with thousands of historic rows and unrelated blueprints", async t => {
    const db = await productionFixture(t, 16);
    const admin = await projectApi(db, manager, true);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 30 });
    await stockLevel(db, manager, { item: "Planet Product", previous: 0, quantity: 1 });
    const context = await approvedAllocProject(admin, { name: "Allocation recovery", resources: [
        { typeId: 106, quantity: 3000 }, { typeId: 105, quantity: 5 }
    ] });
    const projectId = context.path.split("/").at(-1);
    historicalStock(db, projectId, 106, "Mineral");
    unrelatedBlueprints(db);
    const held = await context.allocation("reserve", { items: [inventoryLine(106, 6)] });
    db.migrate();
    const start = performance.now();
    const report = await responseJson(admin(context.path + "/allocations"));
    const previewMs = performance.now() - start;
    assert.equal(report.stock.find(row => row.typeId === 106).consumed, 2005);
    assert.equal(report.allocations.length, 1);
    assert.equal(report.allocations[0].id, held.allocations[0].id);
    const history = await responseJson(admin(context.path + "/allocations/history"));
    const earlier = await responseJson(admin(context.path + "/allocations/history?before=" + history.nextBefore));
    assert.equal(history.items.length, 50);
    assert.equal(earlier.items.length, 50);
    assert.ok(earlier.items[0].sequence < history.items.at(-1).sequence);
    db.prepare(`WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<105)
        INSERT INTO project_tasks (corporation,project_id,id,details,status,updated_at)
        SELECT ?,?,printf('10000000-0000-4000-8000-%012d',n),'{"title":"Scheduled handling"}','draft','2026-12-01' FROM series`)
        .bind(manager.corporation, projectId).all();
    db.prepare(`INSERT INTO resource_allocations (corporation,id,project_id,task_id,kind,type_id,stock_name,quantity,approved_limit,status,
            purpose,created_by,actor,actor_name,action,reason,created_at,updated_at)
        SELECT corporation,replace(id,'10000000','20000000'),project_id,id,'stock',106,'Mineral',1,3000,'proposed',
            'Future materials',?,?,'Manager','proposed','','2026-12-01','2026-12-01' FROM project_tasks WHERE corporation=? AND project_id=?`)
        .bind(manager.pilot, manager.pilot, manager.corporation, projectId).all();
    const firstActive = await responseJson(admin(context.path + "/allocations"));
    const nextActive = await responseJson(admin(context.path + "/allocations?after=" + firstActive.nextAllocation));
    assert.equal(firstActive.allocations.length, 100);
    assert.equal(nextActive.allocations.length, 6);
    assert.equal(new Set([...firstActive.allocations, ...nextActive.allocations].map(row => row.id)).size, 106);
    const releaseAt = performance.now();
    await context.allocation("release", { allocationId: held.allocations[0].id });
    const releaseMs = performance.now() - releaseAt;
    await context.allocation("reserve", { items: [inventoryLine(106, 5), inventoryLine(105, 2)] }, 409);
    assert.equal(db.prepare("SELECT available FROM stock_balance WHERE corporation=? AND item='Mineral'")
        .bind(manager.corporation).first().available, 30);
    const bulk = await context.allocation("reserve", { items: [inventoryLine(106, 5), inventoryLine(105, 1)] });
    assert.equal(bulk.allocations.length, 2);
    await assert.rejects(findProject(db, { ...manager, corporation: 999 }, projectId), { status: 404 });
    t.diagnostic(`Preview ${previewMs.toFixed(2)} ms, ${Buffer.byteLength(JSON.stringify(report))} bytes, release ${releaseMs.toFixed(2)} ms locally`);
});

async function exactConversionFixture(db, actor = manager) {
    const admin = await projectApi(db, actor, true);
    const yard = await saveFacility(db, actor, facilityInput);
    const pool = "Exact assembly pool";
    await createPool(db, actor, { name: pool, requirements: { Industry: 3 } });
    await availableProducer(db, builder, { Industry: 3 });
    const copy = await saveBlueprint(db, actor, { ...blueprintRecord, typeId: 205, remainingRuns: 5, me: 0, te: 0 });
    for (const name of ["Mineral", " Mineral"]) {
        db.prepare("INSERT INTO stock (corporation,item,quantity) VALUES(?,?,20)").bind(actor.corporation, name).all();
    }
    const context = await approvedAllocProject(admin, { name: "Exact whole lines", due: request.due, plan: { typeId: 101, quantity: 40,
        overrides: [{ typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }],
        advanced: { facilityIds: { manufacturing: yard.id }, pools: { manufacturing: pool }, maxRunsPerJob: 5 } } },
    post => post("/tasks/import", {}));
    const { tasks, plan } = await responseJson(admin(context.path));
    const job = plan.snapshot.jobs[0];
    const task = tasks.find(row => row.sourceJob === job.id);
    assert.equal(job.materials[0].quantity, 10);
    const reserved = [];
    for (const [stockName, quantity, taskId] of [[" Mineral", 6, null], ["Mineral", 5, null], ["Mineral", 5, task.id]]) {
        const result = await context.allocation("reserve", { items: [{ ...inventoryLine(106, quantity), stockName, taskId },
            ...(taskId ? [{ kind: "copy", blueprintId: copy.id, quantity: 5, taskId, purpose: "First assembly job" }] : [])] });
        reserved.push(result.allocations.find(row => row.kind === "stock").id);
    }
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    const read = async () => (await responseJson(admin(context.path + "/proposals"))).items.find(row => row.task_id === task.id);
    return { admin, context, reserved, read };
}

test("proposal conversion revalidates explicit whole lines and transfers the exact automatic combination once", async t => {
    const db = await productionFixture(t);
    const { admin, context, reserved, read } = await exactConversionFixture(db);
    let proposal = await read();
    assert.deepEqual(proposal.materials.picked, [reserved[2], reserved[1]]);
    const suffix = `/proposals/${proposal.id}`;
    await context.post(suffix, { operation: "approve", proposalRevision: proposal.revision, budgetReason: "Reviewed" });
    proposal = await read();
    const convert = { operation: "convert", proposalRevision: proposal.revision, budgetReason: "Reviewed" };
    const invalid = await context.post(suffix, { ...convert, transferIds: [reserved[0], reserved[1]] }, 409);
    assert.match(invalid.error, /exactly cover/);
    assert.equal(invalid.allocation.code, "invalid_selection");
    const resize = { ...context.payload("resize", { allocationId: reserved[1], quantity: 9 }), revision: context.version() };
    const conversion = { ...convert, revision: context.version() };
    const race = await Promise.all([admin(context.path + suffix, conversion), admin(context.path + "/allocations", resize)]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    if (race[0].status === 409) {
        proposal = await read();
        assert.equal(proposal.materials.issues[0].code, "no_exact_combination");
        const detail = await responseJson(admin(context.path));
        const corrected = await responseJson(admin(context.path + "/allocations", { ...resize, quantity: 5,
            requestId: crypto.randomUUID(), revision: detail.revision }));
        conversion.revision = corrected.revision;
    }
    const converted = await responseJson(admin(context.path + suffix, conversion));
    assert.deepEqual(await responseJson(admin(context.path + suffix, conversion)), converted);
    const allocations = db.prepare("SELECT id FROM resource_allocations WHERE order_id=? ORDER BY id").bind(converted.orderId).all().results;
    assert.deepEqual(allocations.map(row => row.id), reserved.slice(1).sort());
    const current = async () => (await board(db, manager)).orders.find(order => order.id === converted.orderId);
    assert.deepEqual((await current()).reserved, { Mineral: 10 });
    await changeOrder(db, manager, converted.orderId, { next: "APPROVED", revision: (await current()).revision });
    await assignProducer(db, manager, { pool: "Exact assembly pool", order: converted.orderId, pilot: builder.pilot, revision: (await current()).revision });
    for (const next of ["READY", "TRANSIT", "DELIVERED", "COMPLETE"]) {
        await changeOrder(db, manager, converted.orderId, { next, revision: (await current()).revision });
    }
    assert.equal(db.prepare("SELECT quantity FROM stock WHERE corporation=? AND item='Mineral'").bind(manager.corporation).first().quantity, 10);
    assert.equal(db.prepare("SELECT sum(quantity) AS total FROM resource_allocations WHERE order_id=? AND status='consumed'")
        .bind(converted.orderId).first().total, 10);
});

test("project stock allocations share legacy availability and bulk reservations roll back or explicitly grant partial quantities", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true), regular = await projectApi(db, member, true);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 10 });
    await stockLevel(db, manager, { item: "Planet Product", previous: 0, quantity: 2 });
    const order = { ...request, id: crypto.randomUUID(), plan: { kind: "Manufacturing", materials: { Mineral: 3 } } };
    await createOrder(db, member, order);
    await accountOrder(db, manager, order.id, { operation: "reserve", revision: 1 });
    const profile = { name: "Materials test", resources: [{ typeId: 106, quantity: 8 }, { typeId: 105, quantity: 5 }] };
    const a = await approvedAllocProject(admin, profile, null, false);
    const b = await approvedAllocProject(admin, profile);
    const available = () => db.prepare("SELECT available FROM stock_balance WHERE corporation=? AND item='Mineral'").bind(manager.corporation).first().available;
    assert.equal(available(), 7);
    await responseJson(regular(a.path + "/allocations", { ...a.payload("reserve", { items: [inventoryLine(106, 5)] }), revision: a.version() }), 403);
    const proposal = await a.allocation("propose", { items: [inventoryLine(106, 5)] });
    assert.equal(proposal.allocations[0].status, "proposed");
    assert.equal(available(), 7);
    await a.allocation("release", { allocationId: proposal.allocations[0].id });
    await a.allocation("reserve", { items: [inventoryLine(106, 5), inventoryLine(105, 3)] }, 409);
    assert.equal(available(), 7);
    const payload = { ...a.payload("reserve", { items: [inventoryLine(106, 5), inventoryLine(105, 3)], partial: true }), revision: a.version() };
    const [created, replay] = await Promise.all([responseJson(admin(a.path + "/allocations", payload)), responseJson(admin(a.path + "/allocations", payload))]);
    assert.deepEqual(replay, created);
    assert.deepEqual(created.allocations.map(row => row.quantity).sort(), [2, 5]);
    await responseJson(admin(a.path + "/allocations", { ...payload, reason: "Different request" }), 409);
    assert.equal(available(), 2);
    const ran = await Promise.all([admin(b.path + "/allocations", { ...b.payload("reserve", { items: [inventoryLine(106, 2)] }), revision: b.version() }),
        admin(a.path + "/allocations", { ...a.payload("resize", { allocationId: created.allocations.find(row => row.typeId === 106).id, quantity: 7 }), revision: created.revision })]);
    assert.deepEqual(ran.map(result => result.status).sort(), [200, 409]);
    assert.equal(available(), 0);
    await assert.rejects(stockLevel(db, manager, { item: "Mineral", previous: 10, quantity: 9 }), { status: 409 });
    const report = await responseJson(admin(a.path + "/allocations"));
    const line = report.allocations.find(row => row.kind === "stock" && row.typeId === 106 && row.status === "reserved");
    await responseJson(admin(a.path + "/allocations", { ...a.payload("resize", { allocationId: line.id, quantity: 4 }),
        revision: (await responseJson(admin(a.path))).revision }));
    assert.ok(available() > 0);
    const other = { ...manager, corporation: 999 };
    await assert.rejects(findProject(db, other, created.id), { status: 404 });
    assert.ok((await responseJson(admin(a.path + "/allocations/history"))).items.some(event => event.action === "resize" && event.previous.quantity > event.resulting.quantity));
});

test("stock transfer preserves one commitment and terminal work orders settle it exactly once", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 10 });
    for (const ending of ["COMPLETE", "CANCELLED"]) {
        let task;
        const context = await approvedAllocProject(admin, { name: "Assembly transfer", resources: [{ typeId: 106, quantity: 6 }] }, async post => {
            task = await post("/tasks", { title: "Assembly", typeId: 101, quantity: 4, category: "manufacturing" }, 201);
        });
        const held = await context.allocation("reserve", { items: [inventoryLine(106, 4)] });
        const order = { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4, plan: { kind: "Manufacturing", materials: { Mineral: 6 } } };
        await createOrder(db, member, order);
        await context.post(`/tasks/${task.taskId}`, { operation: "link_order", orderId: order.id });
        await accountOrder(db, manager, order.id, { operation: "reserve", revision: 1 });
        const before = () => db.prepare("SELECT quantity,available FROM stock_balance WHERE item='Mineral'").bind().first();
        const balance = before();
        await context.allocation("transfer", { allocationId: held.allocations[0].id, orderId: order.id });
        assert.deepEqual(before(), balance);
        const current = (await board(db, manager)).orders.find(row => row.id === order.id);
        assert.equal(current.reserved.Mineral, ending === "COMPLETE" ? 6 : 4);
        await accountOrder(db, manager, order.id, { operation: "reserve", revision: current.revision });
        historicalStock(db, context.path.split("/").at(-1), 106, "Mineral");
        let revision = current.revision + 1;
        const steps = ending === "COMPLETE" ? ["APPROVED", "PRODUCTION", "READY", "TRANSIT", "DELIVERED", ending] : [ending];
        for (const next of steps) await changeOrder(db, manager, order.id, { next, revision: revision++ });
        const expected = balance.quantity - (ending === "COMPLETE" ? 6 : 0);
        assert.equal(before().quantity, expected);
        assert.equal(before().available, expected);
        await assert.rejects(changeOrder(db, manager, order.id, { next: ending, revision: revision - 1 }), { status: 409 });
        const history = await responseJson(admin(context.path + "/allocations/history"));
        assert.equal(history.items.filter(event => event.action === (ending === "COMPLETE" ? "order_consumed" : "order_released")).length, 1);
    }
});

test("physical originals and copies enforce exclusive capacity and settle runs without making a copy reusable twice", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const original = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 205, kind: "original", remainingRuns: null });
    const copy = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 205, remainingRuns: 2 });
    const project = { name: "Blueprint utilization", plan: { typeId: 101, quantity: 5,
        overrides: [{ typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }], advanced: {} } };
    const a = await approvedAllocProject(admin, project, post => post("/tasks/import", {}));
    const b = await approvedAllocProject(admin, project);
    const { tasks: [task] } = await responseJson(admin(a.path));
    const blueprint = (record, quantity, taskId) => ({ kind: record.kind, blueprintId: record.id, quantity, taskId, purpose: "Build assembly" });
    const orig = await a.allocation("reserve", { items: [blueprint(original, 1)] });
    await b.allocation("reserve", { items: [blueprint(original, 1)] }, 409);
    await assert.rejects(saveBlueprint(db, manager, { revision: original.revision, operation: "archive" }, original.id), /blueprint has committed capacity/);
    await a.allocation("release", { allocationId: orig.allocations[0].id });
    await b.allocation("reserve", { items: [blueprint(original, 1)] });
    await b.post("/status", { status: "cancelled" });
    assert.equal((await responseJson(admin(b.path + "/allocations/history"))).items[0].resulting.status, "released");
    const reserved = await a.allocation("reserve", { items: [blueprint(copy, 2, task.id)] });
    assert.equal(db.prepare("SELECT consumed_runs AS runs FROM corporate_blueprints WHERE id=?").bind(copy.id).first().runs, 0);
    await a.allocation("consume", { allocationId: reserved.allocations[0].id }, 409);
    await a.post(`/tasks/${task.id}`, { operation: "progress", status: "ready" });
    await a.post(`/tasks/${task.id}`, { operation: "progress", status: "completed", completedQuantity: task.quantity });
    const consumed = await a.allocation("consume", { allocationId: reserved.allocations[0].id });
    assert.equal(consumed.allocations[0].status, "consumed");
    await a.allocation("consume", { allocationId: reserved.allocations[0].id }, 409);
    const capacity = db.prepare("SELECT available_capacity AS available,consumed_runs AS consumed FROM blueprint_capacity WHERE id=?").bind(copy.id).first();
    assert.deepEqual({ ...capacity }, { available: 0, consumed: 2 });
    assert.equal((await compareBlueprintRuns(db, member, 205, 3)).copyRuns, 0);
});

test("candidate approval preserves fitting holds, blocks undersized scope and audits manual reconciliation", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 10 });
    const source = { typeId: 101, quantity: 5, overrides: [{ typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }] };
    const context = await approvedAllocProject(admin, { name: "Reconciliation", plan: source });
    const held = await context.allocation("reserve", { items: [inventoryLine(106, 3)] });
    await context.post("/plans/recalculate", { quantity: 1 }, 201);
    await context.post("/status", { status: "on_hold" });
    await context.post("/status", { status: "planning" });
    await context.post("/plans/apply", { planRevision: 2 }, 409);
    await context.post("/plans/recalculate", { quantity: 9 }, 201);
    await context.post("/plans/apply", { planRevision: 3 });
    const result = await responseJson(admin(context.path + "/allocations"));
    assert.equal(result.planRevision, 3);
    assert.equal(result.stock.find(row => row.typeId === 106).projectReserved, 3);
    assert.equal(result.allocations[0].planRevision, 1);
    await context.post("/allocations", { ...context.payload("release", { allocationId: held.allocations[0].id }), planRevision: 3 });
    await stockLevel(db, manager, { item: "Mineral", previous: 10, quantity: 2, reason: "Count after reviewed release" });
    const row = db.prepare("SELECT previous,quantity,reason FROM stock_adjustment_history ORDER BY sequence DESC LIMIT 1").bind().first();
    assert.deepEqual({ ...row }, { previous: 10, quantity: 2, reason: "Count after reviewed release" });
});

test("approved production proposals generate and convert once and settle transferred stock and blueprint runs at receipt", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const regular = await projectApi(db, member, true);
    const yard = await saveFacility(db, manager, facilityInput);
    await createPool(db, manager, { name: "Assembly pool", requirements: { Industry: 3 } });
    await availableProducer(db, builder, { Industry: 3 });
    await availableProducer(db, member, { Industry: 2 });
    const copy = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 205, remainingRuns: 3, me: 0, te: 0 });
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 6 });
    const context = await approvedAllocProject(admin, { name: "Coordinated assembly", due: request.due, plan: { typeId: 101, quantity: 4,
        overrides: [{ typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }], advanced: { facilityIds: { manufacturing: yard.id },
            pools: { manufacturing: "Assembly pool" }, costs: { prices: [{ typeId: 106, manual: "1", adjusted: "100" }],
                systemIndices: { manufacturing: "0.05" } } } } });
    const queue = () => responseJson(admin(context.path + "/proposals"));
    const generate = { operation: "generate", revision: context.version(), planRevision: 1 };
    await responseJson(regular(context.path + "/proposals", generate), 403);
    const foreign = crypto.randomUUID();
    db.prepare(`INSERT INTO corporate_projects (corporation,id,manager,manager_name,profile,status,mutation,created_at,updated_at)
        SELECT 99,?,manager,manager_name,profile,status,mutation,created_at,updated_at FROM corporate_projects WHERE id=?`)
        .bind(foreign, context.path.slice(1)).run();
    await responseJson(admin(`/${foreign}/proposals`), 404);
    const attempts = await Promise.all([admin(context.path + "/proposals", generate), admin(context.path + "/proposals", generate)]);
    assert.deepEqual(attempts.map(response => response.status), [200, 200]);
    assert.equal((await queue()).items.length, 1);
    let project = await responseJson(admin(context.path));
    const stock = await responseJson(admin(context.path + "/allocations", { ...context.payload("reserve", {
        items: [{ ...inventoryLine(106, 2), taskId: project.tasks[0].id }, { kind: "copy", blueprintId: copy.id, quantity: 1,
            taskId: project.tasks[0].id, purpose: "One assembly run" }] }), revision: project.revision }));
    let [proposal] = (await queue()).items;
    assert.equal(proposal.readiness, "ready_for_review");
    assert.deepEqual(proposal.recommendation.candidates.map(pilot => pilot.pilot), [builder.pilot]);
    assert.equal(proposal.recommendation.insufficientSkills, 1);
    const path = `${context.path}/proposals/${proposal.id}`;
    const approve = { revision: stock.revision, proposalRevision: proposal.revision, operation: "approve" };
    await responseJson(regular(path, approve), 403);
    await responseJson(admin(path, approve), 409);
    const reviewed = await responseJson(admin(path, { ...approve, budgetReason: "Manager reviewed projected overrun" }));
    [proposal] = (await queue()).items;
    assert.equal(proposal.status, "approved");
    const convert = { revision: reviewed.revision, proposalRevision: proposal.revision, operation: "convert", budgetReason: "Confirmed funds",
        transferIds: proposal.materials.picked };
    const orders = await Promise.all([responseJson(admin(path, convert)), responseJson(admin(path, convert))]);
    assert.deepEqual(orders[0], orders[1]);
    assert.deepEqual(await responseJson(admin(path, convert)), orders[0]);
    const orderId = orders[0].orderId;
    const current = async () => (await board(db, manager)).orders.find(order => order.id === orderId);
    assert.equal((await board(db, manager)).orders.length, 1);
    assert.equal((await current()).status, "REQUESTED");
    assert.deepEqual((await current()).reserved, { Mineral: 2 });
    assert.equal((await current()).assignee, null);
    const balance = () => db.prepare("SELECT quantity,available,project_reserved,order_reserved FROM stock_balance WHERE item='Mineral'").bind().first();
    assert.deepEqual({ ...balance() }, { quantity: 6, available: 4, project_reserved: 0, order_reserved: 2 });
    const dashboard = await commandApi(db, manager);
    const held = (await responseJson(dashboard("/inventory"))).stock.find(row => row.item === "Mineral");
    assert.deepEqual([held.projectReserved, held.orderReserved, held.available], [0, 2, 4]);
    project = await responseJson(admin(context.path));
    const blueprintId = proposal.blueprintHold.id;
    await responseJson(admin(context.path + "/allocations", { ...context.payload("release", { allocationId: blueprintId }),
        revision: project.revision }), 409);
    await changeOrder(db, manager, orderId, { next: "APPROVED", revision: (await current()).revision });
    await assignProducer(db, manager, { pool: "Assembly pool", order: orderId, pilot: builder.pilot, revision: (await current()).revision });
    assert.equal((await current()).assignee, builder.pilot);
    const occupied = await responseJson(dashboard("/production"));
    assert.equal(occupied.occupiedSlots, 1);
    assert.equal(occupied.people.find(row => row.pilot === builder.pilot).jobs, 1);
    for (const next of ["READY", "TRANSIT", "DELIVERED", "COMPLETE"]) {
        await changeOrder(db, manager, orderId, { next, revision: (await current()).revision });
        const reported = await responseJson(admin(context.path));
        assert.equal(reported.tasks[0].completedQuantity, 4);
        assert.equal(reported.tasks[0].fulfillmentQuantity, 0);
        assert.equal(reported.progress.overall.percent, 0);
    }
    const firstReceipt = receiptInput((await current()).revision, 101, 2);
    const received = await recordReceipt(db, manager, orderId, firstReceipt);
    assert.deepEqual(await recordReceipt(db, manager, orderId, firstReceipt), received);
    assert.equal((await responseJson(admin(context.path))).progress.overall.percent, 50);
    await recordReceipt(db, manager, orderId, receiptInput((await current()).revision, 101, 2));
    project = await responseJson(admin(context.path));
    assert.equal(project.progress.overall.percent, 100);
    assert.deepEqual({ ...balance() }, { quantity: 4, available: 4, project_reserved: 0, order_reserved: 0 });
    assert.equal(db.prepare("SELECT consumed_runs FROM corporate_blueprints WHERE id=?").bind(copy.id).first().consumed_runs, 1);
    const history = await responseJson(admin(context.path + "/allocations/history"));
    assert.equal(history.items.filter(event => event.action === "order_consumed").length, 1);
    assert.equal(history.items.filter(event => event.action === "order_blueprint_fulfilled").length, 1);
    assert.equal((await queue()).items[0].order_status, "COMPLETE");
    await accountOrder(db, manager, orderId, { operation: "actual", revision: (await current()).revision, costs: { Installation: "2.01", "Sale proceeds": "20" } });
    const finance = await responseJson(dashboard("/financial"));
    assert.equal(finance.totals.actualRecorded.amount, "2.01");
    assert.equal(finance.unlinkedOrders.recorded, null);
    assert.equal(finance.atRisk[0].id, project.id);
    const projects = await responseJson(dashboard("/projects"));
    assert.equal(projects.items.find(row => row.id === project.id).progress.overall.percent, 100);
    const consumed = (await responseJson(dashboard("/inventory"))).stock.find(row => row.item === "Mineral");
    assert.equal(consumed.historicallyConsumed, "2");
});

test("Rifter order linking shares proposal requirements and partial cancellation conserves stock and copy runs", async t => {
    const db = await rifterFixture(t);
    unrelatedBlueprints(db);
    const admin = await projectApi(db, manager, true);
    const yard = await saveFacility(db, manager, facilityInput);
    const pool = "Assembly pool";
    await createPool(db, manager, { name: pool, requirements: { Industry: 3 } });
    await availableProducer(db, builder, { Industry: 3 });
    const copy = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 691, remainingRuns: 2, me: 0, te: 0 });
    const context = await approvedAllocProject(admin, { name: "Rifter settlement", due: request.due,
        plan: { typeId: 587, quantity: 2, advanced: { facilityIds: { manufacturing: yard.id }, pools: { manufacturing: pool } } } },
    post => post("/tasks/import", {}));
    const detail = await responseJson(admin(context.path));
    const [task] = detail.tasks;
    const [job] = detail.plan.snapshot.jobs;
    assert.equal(job.runs, 2);
    for (const material of job.materials) await stockLevel(db, manager, { item: material.name, previous: 0, quantity: material.quantity });
    await context.allocation("reserve", { items: [...job.materials.map(row => ({ ...inventoryLine(row.typeId, row.quantity), taskId: task.id })),
        { kind: "copy", blueprintId: copy.id, quantity: job.runs, taskId: task.id, purpose: "Rifter runs" }] });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    let [proposal] = (await responseJson(admin(context.path + "/proposals"))).items;
    assert.equal(proposal.readiness, "ready_for_review");
    await context.post(`/proposals/${proposal.id}`, { operation: "approve", proposalRevision: proposal.revision, budgetReason: "Expense approved" });
    [proposal] = (await responseJson(admin(context.path + "/proposals"))).items;
    const order = { ...request, id: crypto.randomUUID(), item: task.item, quantity: task.quantity,
        pickup: proposal.pickup, destination: proposal.destination, due: proposal.due, plan: { kind: "Manufacturing", pool } };
    const wrong = await createOrder(db, manager, order);
    const link = { operation: "link_order", proposalId: proposal.id, proposalRevision: proposal.revision,
        orderId: wrong.id, budgetReason: "Expense approved" };
    const taskPath = `/tasks/${task.id}`;
    await context.post(taskPath, { operation: "link_order", orderId: wrong.id }, 409);
    await context.post(taskPath, link, 409);
    assert.equal((await responseJson(admin(context.path))).tasks[0].order, null);
    const matching = await createOrder(db, manager, { ...order, id: crypto.randomUUID(), plan: { ...order.plan,
        materials: Object.fromEntries(job.materials.map(row => [row.name, row.quantity])) } });
    const linked = await context.post(taskPath, { ...link, orderId: matching.id });
    assert.equal(linked.orderId, matching.id);
    const current = async () => (await board(db, manager)).orders.find(row => row.id === matching.id);
    const change = async (next, reconciliation) => changeOrder(db, manager, matching.id, {
        revision: (await current()).revision, next, reconciliation });
    await change("APPROVED");
    await assignProducer(db, manager, { pool, order: matching.id, pilot: builder.pilot, quantity: 1, revision: (await current()).revision });
    await change("finish-0");
    await assert.rejects(change("CANCELLED"), { status: 409 });
    assert.equal((await current()).batches[0].done, true);
    historicalStock(db, context.path.split("/").at(-1), 34, "Tritanium");
    const review = await cancellationDetails(db, manager, matching.id);
    await assert.rejects(cancellationDetails(db, member, matching.id), { status: 403 });
    const rec = { reason: "Verified input log and returned remaining materials", custody: "One Rifter held at assembly, pending manual Stock verification",
        lines: review.lines.map(({ kind, id, quantity }) => ({ kind, id, consumed: quantity / 2 })) };
    await assert.rejects(change("CANCELLED", { ...rec, lines: rec.lines.slice(1) }), { status: 409 });
    assert.equal(db.prepare("SELECT consumed_runs FROM corporate_blueprints WHERE id=?").bind(copy.id).first().consumed_runs, 0);
    const attempt = () => changeOrder(db, manager, matching.id, { next: "CANCELLED", revision: review.revision, reconciliation: rec });
    const race = await Promise.allSettled([attempt(), attempt()]);
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
    await assert.rejects(attempt(), { status: 409 });
    const settled = await cancellationDetails(db, manager, matching.id);
    assert.equal(settled.review.priorStatus, "BATCHES");
    assert.equal(settled.review.pilot, manager.pilot);
    for (const material of job.materials) {
        const row = db.prepare("SELECT quantity,available FROM stock_balance WHERE item=?").bind(material.name).first();
        assert.deepEqual({ ...row }, { quantity: material.quantity / 2, available: material.quantity / 2 });
    }
    assert.equal(db.prepare("SELECT consumed_runs FROM corporate_blueprints WHERE id=?").bind(copy.id).first().consumed_runs, 1);
    const history = await responseJson(admin(context.path + "/allocations/history"));
    assert.equal(history.items.filter(row => row.action === "cancellation_consumed").length, 5);
    assert.equal(history.items.filter(row => row.action === "cancellation_recovered").length, 5);
    assert.equal((await responseJson(admin(context.path))).tasks[0].completedQuantity, 1);
    const cancelled = await current();
    await accountOrder(db, manager, cancelled.id, { revision: cancelled.revision, operation: "actual",
        requestId: crypto.randomUUID(), costs: { Materials: "34.12", Installation: "0.09" }, reason: "Verified incurred costs on one finished hull" });
    const costs = (await responseJson(admin(context.path))).financial;
    assert.equal(costs.actualRecorded, "34.21");
    assert.equal(costs.openConverted, "0.00");
    assert.equal(db.prepare("SELECT consumed_runs FROM corporate_blueprints WHERE id=?").bind(copy.id).first().consumed_runs, 1);
});

test("financial boundaries protect project snapshots, activity and proposals while related pilots retain order costs", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const owner = await projectApi(db, member, true);
    const assigned = await projectApi(db, builder, true);
    const requester = { ...member, pilot: 4, name: "Requester" };
    const unrelated = { ...member, pilot: 5, name: "Unrelated" };
    const requestApi = await projectApi(db, requester, true);
    const ordinary = await projectApi(db, unrelated, true);
    let taskId;
    const context = await approvedAllocProject(admin, { name: "Private Rifter estimates", manager: member.pilot,
        estimatedBudget: "777.23", plan: { typeId: 101, quantity: 4, advanced: {
            costs: { prices: [{ typeId: 101, manual: "12345.67" }] } } },
        due: request.due }, async post => {
        ({ taskId } = await post("/tasks", { title: "Get Assembly", category: "procurement", typeId: 101, quantity: 4,
            estimate: "44.55" }, 201));
    }, true, "512.17");
    await context.post("/expenses", { description: "Private invoice", amount: "6.13" });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    const queue = context.path + "/proposals";
    const originals = await responseJson(admin(queue));
    const proposal = originals.items.find(row => row.task_id === taskId);
    await context.post(`/proposals/${proposal.id}`, { operation: "edit", proposalRevision: proposal.revision, estimate: "48.65",
        pickup: "Yard", destination: "HQ", due: request.due });
    const pending = await responseJson(admin(`${queue}/${proposal.id}`));
    await context.post(`/proposals/${proposal.id}`, { operation: "approve", proposalRevision: pending.revision, budgetReason: "Private override note" });
    const order = await createOrder(db, requester, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4,
        plan: { kind: "Procurement", estimate: { Materials: "44.55" } } });
    await context.post(`/tasks/${taskId}`, { operation: "link_order", orderId: order.id });
    await changeOrder(db, manager, order.id, { next: "APPROVED", revision: 1 });
    await changeOrder(db, builder, order.id, { next: "PRODUCTION", revision: 2 });
    await accountOrder(db, manager, order.id, { revision: 3, operation: "actual", costs: { Materials: "34.56" },
        reason: "Private order invoice" });
    const author = await responseJson(owner(context.path));
    assert.equal(author.financial.approvedBudget, "512.17");
    assert.equal(author.financial.actualRecorded, "40.69");
    assert.equal(author.expenses[0].description, "Private invoice");
    assert.equal((await responseJson(owner(`${context.path}/plans/1`))).parameters.advanced.costs.prices[0].manual, "12345.67");
    const managerQueue = await responseJson(owner(queue));
    assert.equal(managerQueue.items.find(row => row.id === proposal.id).settings.estimate, "48.65");
    for (const viewer of [assigned, requestApi, ordinary]) {
        const detail = await responseJson(viewer(context.path));
        assert.equal(detail.financial, null);
        assert.equal(detail.approval.budget, undefined);
        assert.deepEqual(detail.expenses, []);
        assert.equal(detail.plan.snapshot.costs, undefined);
        assert.equal(detail.plan.parameters, undefined);
        assert.ok(detail.plan.snapshot.jobs.every(job => job.installationCost === undefined));
        const text = JSON.stringify(await responseJson(viewer(`${queue}/history`)));
        assert.doesNotMatch(text, /48\.65|512\.17|Private override note/);
        assert.equal((await responseJson(viewer(`${context.path}/plans/1`))).snapshot.costs, undefined);
        assert.doesNotMatch(JSON.stringify(await responseJson(viewer(`${context.path}/activity`))), /Private invoice|777\.23|512\.17|Private override note/);
        assert.equal((await responseJson(viewer(queue))).budget, null);
        assert.equal((await responseJson(viewer())).items.find(row => row.id === author.id).financial, null);
    }
    assert.equal((await responseJson(ordinary(context.path))).tasks.find(row => row.id === taskId).order.estimate, null);
    const boardOrder = async who => (await board(db, who)).orders.find(row => row.id === order.id);
    for (const who of [manager, member, builder, requester]) {
        assert.equal((await boardOrder(who)).actual.Materials, "34.56");
        assert.equal((await expenditureHistory(db, who, order.id)).items[0].reason, "Private order invoice");
    }
    const other = await approvedAllocProject(admin, { name: "Unrelated project", estimatedBudget: "81.05" });
    assert.equal((await responseJson(owner(other.path))).financial, null);
    await responseJson(owner(`${context.path}/expenses`, { revision: author.revision, description: "Forbidden expense", amount: "1" }), 403);
    assert.equal((await boardOrder(unrelated)).actual, null);
    assert.equal((await boardOrder(unrelated)).plan.estimate, null);
    await assert.rejects(expenditureHistory(db, unrelated, order.id), { status: 403 });
    await assert.rejects(expenditureHistory(db, { ...manager, corporation: 999 }, order.id), { status: 404 });
    await assert.rejects(browserLogin({ DB: db }, { ...member, corporation: 999 }, true), { status: 403 });
    assert.equal((await handle(new Request(origin + "/api/projects" + context.path), { DB: db, PUBLIC_ORIGIN: origin }, true)).status, 401);
});

test("cancelled order expenditure is append-only, idempotent and leaves custody and reservations unchanged", async t => {
    const db = database(t, 15);
    const order = await createOrder(db, member, { ...request, id: crypto.randomUUID(), plan: { kind: "Manufacturing" } });
    db.prepare("UPDATE orders SET status='CANCELLED' WHERE id=?").bind(order.id).run();
    db.prepare("INSERT INTO orders(corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history,actual) " +
        "VALUES (?,?,?,1,?,?,?,?,?,?,'COMPLETE','[]',?)")
        .bind(manager.corporation, request.id, "Legacy", request.pickup, request.destination, request.due, "", member.pilot, member.name,
            '{"Installation":"1.03"}').run();
    db.migrate();
    assert.equal((await expenditureHistory(db, manager, request.id)).items.length, 0);
    const exact = { revision: 1, operation: "actual", requestId: crypto.randomUUID(),
        costs: { Materials: "999999999999.99", Installation: "999999999999.98" }, reason: "Verified invoice" };
    await assert.rejects(accountOrder(db, member, order.id, exact), { status: 403 });
    await assert.rejects(accountOrder(db, manager, order.id, { ...exact, costs: {} }), { status: 400 });
    await assert.rejects(accountOrder(db, manager, order.id, { ...exact, reason: "" }), { status: 400 });
    const same = await Promise.all([accountOrder(db, manager, order.id, exact), accountOrder(db, manager, order.id, exact)]);
    assert.deepEqual(same[0], same[1]);
    await assert.rejects(accountOrder(db, manager, order.id, { ...exact, reason: "Unrelated replay" }), { status: 409 });
    const correction = (reason, costs) => ({ ...exact, revision: 2, requestId: crypto.randomUUID(), reason, costs });
    await assert.rejects(accountOrder(db, manager, order.id, correction("", { Materials: "10.21" })), { status: 400 });
    const racing = await Promise.allSettled([
        accountOrder(db, manager, order.id, correction("Corrected first invoice", { Materials: "10.21" })),
        accountOrder(db, manager, order.id, correction("Corrected alternate invoice", { Materials: "12.13" }))
    ]);
    assert.equal(racing.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(racing.find(result => result.status === "rejected").reason.status, 409);
    const history = await expenditureHistory(db, manager, order.id);
    assert.deepEqual(history.items.map(row => row.classification), ["corrected", "recorded"]);
    assert.equal(history.items[0].previous.Materials, "999999999999.99");
    assert.equal(history.items[1].previous, null);
    const current = (await board(db, manager)).orders.find(row => row.id === order.id);
    assert.deepEqual(current.actual, history.items[0].resulting);
    assert.equal(current.status, "CANCELLED");
    assert.deepEqual(current.reserved, {});
    assert.equal((await responseJson((await commandApi(db, manager))("/financial"))).unlinkedOrders.recorded,
        history.items[0].resulting.Materials === "10.21" ? "11.24" : "13.16");
    assert.throws(() => db.prepare("UPDATE orders SET actual=NULL WHERE id=?").bind(order.id).run(), /requires an audit event/);
    assert.throws(() => db.prepare("DELETE FROM order_expenditure_events WHERE order_id=?").bind(order.id).run(), /immutable/);
});

test("proposal approvals share one budget and conversion moves the commitment without counting its estimate twice", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const context = await approvedAllocProject(admin, { name: "Shared spending limit", due: request.due, estimatedBudget: "0" },
        async post => {
            for (const title of ["First acquisition", "Second acquisition"]) {
                await post("/tasks", { title, quantity: 1, typeId: 101, category: "procurement",
                    estimate: "0", creditsResource: false, due: request.due }, 201);
            }
        }, true, "100.00");
    const path = context.path + "/proposals";
    const refresh = () => responseJson(admin(path));
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const initial = (await refresh()).items;
    assert.equal(initial.length, 2);
    for (const [index, row] of initial.entries()) {
        await context.post(`/proposals/${row.id}`, { operation: "edit", proposalRevision: row.revision,
            pickup: "Yard", destination: "HQ", due: request.due, estimate: index === 0 ? "60.09" : "50.02" });
    }
    const ready = await refresh();
    const approve = (row, reason, revision) => admin(`${path}/${row.id}`, {
        operation: "approve", revision, proposalRevision: row.revision, budgetReason: reason });
    const race = await Promise.all(ready.items.map(row => approve(row, undefined, ready.revision)));
    assert.deepEqual(race.map(row => row.status).sort(), [200, 409]);
    let current = await refresh();
    const selected = current.items.find(row => row.status === "approved");
    const second = current.items.find(row => row.id !== selected.id);
    assert.equal(current.budget.approvedUnconverted, selected.estimate);
    await responseJson(approve(second, undefined, current.revision), 409);
    await responseJson(approve(second, "Authorized seasonal overrun", current.revision));
    current = await refresh();
    assert.equal(current.budget.approvedUnconverted, "110.11");
    assert.equal(current.budget.projected, "110.11");
    const approvalHistory = await responseJson(admin(path + "/history"));
    const decision = approvalHistory.find(event => event.data.budget?.reason === "Authorized seasonal overrun");
    assert.equal(decision.actor, manager.pilot);
    assert.equal(decision.data.budget.report.additional, second.estimate);
    assert.equal(decision.data.budget.report.budget, "100.00");
    const selectedReady = current.items.find(row => row.id === selected.id);
    const conversion = { operation: "convert", revision: current.revision, proposalRevision: selectedReady.revision };
    await responseJson(admin(`${path}/${selected.id}`, conversion), 409);
    const converted = await responseJson(admin(`${path}/${selected.id}`, { ...conversion, budgetReason: "Confirmed overrun at conversion" }));
    let report = (await responseJson(admin(context.path))).financial;
    assert.equal(report.approvedUnconverted, second.estimate);
    assert.equal(report.openConverted, selected.estimate);
    assert.equal(report.projectedTotal, "110.11");
    const order = async () => (await board(db, manager)).orders.find(row => row.id === converted.orderId);
    const move = async next => changeOrder(db, manager, converted.orderId, { next, revision: (await order()).revision });
    await move("APPROVED");
    await move("PRODUCTION");
    await accountOrder(db, manager, converted.orderId, { revision: (await order()).revision, operation: "actual",
        costs: { Materials: "22.03" }, reason: "Procurement cost already incurred" });
    report = (await responseJson(admin(context.path))).financial;
    assert.equal(report.projectedTotal, "110.11");
    await move("CANCELLED");
    report = (await responseJson(admin(context.path))).financial;
    assert.equal(report.actualRecorded, "22.03");
    assert.equal(report.openConverted, "0.00");
    assert.equal(report.approvedUnconverted, second.estimate);
    assert.equal(report.overBudget, false);
    await accountOrder(db, manager, converted.orderId, { revision: (await order()).revision, operation: "actual",
        costs: { Materials: "100.01" }, reason: "Supplier invoice correction" });
    report = (await responseJson(admin(context.path))).financial;
    assert.equal(report.actualRecorded, "100.01");
    assert.equal(report.remainingBudget, "-0.01");
    assert.equal(report.overBudget, true);
    const projectPost = async (section, input, expected = 200) => responseJson(admin(context.path + section, {
        ...input, revision: (await responseJson(admin(context.path))).revision
    }), expected);
    await projectPost("/status", { status: "on_hold" });
    await projectPost("/status", { status: "planning" });
    await projectPost("", { estimatedBudget: "140.12" });
    await projectPost("/status", { status: "pending_approval" });
    await projectPost("/status", { status: "approved", approvedBudget: "70", planRevision: null }, 409);
    await projectPost("/status", { status: "approved", approvedBudget: "70", planRevision: null, reason: "Manager reviewed carried expenditure" });
    const resumed = await responseJson(admin(context.path));
    assert.equal(resumed.financial.revisedEstimate, "140.12");
    assert.equal(resumed.financial.actualRecorded, "100.01");
    assert.equal(resumed.financial.approvedUnconverted, "0.00");
    assert.equal(resumed.activity.items[0].data.budgetDecision.actual, "100.01");
});

test("forecast projection retains uncommitted scope and identifies unknown costs without inventing a precise total", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    let taskId;
    const context = await approvedAllocProject(admin, { name: "Forecast reconciliation", estimatedBudget: "100.07" }, async post => {
        ({ taskId } = await post("/tasks", { title: "Acquire Assembly", category: "procurement", typeId: 101, quantity: 1,
            estimate: "60.03", due: request.due }, 201));
    }, true, "200");
    await context.post("/proposals", { operation: "generate", planRevision: null });
    let queue = await responseJson(admin(context.path + "/proposals"));
    const row = queue.items.find(row => row.task_id === taskId);
    const path = `/proposals/${row.id}`;
    await context.post(path, { operation: "edit", proposalRevision: row.revision, pickup: "Yard", destination: "HQ", due: request.due });
    queue = await responseJson(admin(context.path + "/proposals"));
    await context.post(path, { operation: "approve", proposalRevision: queue.items.find(item => item.id === row.id).revision });
    const report = (await responseJson(admin(context.path))).financial;
    assert.equal(report.approvedUnconverted, "60.03");
    assert.equal(report.uncommittedForecast, "40.04");
    assert.equal(report.projectedTotal, "100.07");
    const unknown = await approvedAllocProject(admin, { name: "Unknown project forecast" });
    const incomplete = (await responseJson(admin(unknown.path))).financial;
    assert.equal(incomplete.projectedTotal, null);
    assert.equal(incomplete.knownExposure, "0.00");
});

test("migration 0016 retains approved and converted commitments, manual expenses and legacy terminal actuals", async t => {
    const db = await productionFixture(t, 15);
    const admin = await projectApi(db, manager, true);
    const context = await approvedAllocProject(admin, { name: "Schema 15 finance", estimatedBudget: "20.98", due: request.due },
        async post => {
            for (const title of ["First acquisition", "Second acquisition"]) {
                await post("/tasks", { title, quantity: 1, typeId: 101, category: "procurement", estimate: "4.56", due: request.due }, 201);
            }
        }, true, "90");
    await context.post("/expenses", { category: "administrative", description: "Existing overhead", amount: "1.43" });
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const path = context.path + "/proposals";
    for (const row of (await responseJson(admin(path))).items) {
        const suffix = `/proposals/${row.id}`;
        await context.post(suffix, { operation: "edit", proposalRevision: row.revision, pickup: "Yard", destination: "HQ", due: request.due });
        const edit = await responseJson(admin(`${path}/${row.id}`));
        await context.post(suffix, { operation: "approve", proposalRevision: edit.revision });
    }
    const [first] = (await responseJson(admin(path))).items;
    const linked = await context.post(`/proposals/${first.id}`, { operation: "convert", proposalRevision: first.revision });
    db.prepare("UPDATE orders SET status='COMPLETE',actual=? WHERE id=?").bind('{"Materials":"3.27"}', linked.orderId).run();
    const cancelled = await createOrder(db, manager, { ...request, id: crypto.randomUUID() });
    db.prepare("UPDATE orders SET status='CANCELLED',actual=? WHERE id=?").bind('{"Hauling":"2.17"}', cancelled.id).run();
    const before = await responseJson(admin(context.path));
    const oldQueue = await responseJson(admin(path));
    assert.equal(before.financial.actualRecorded, "4.70");
    assert.equal(before.financial.approvedUnconverted, "4.56");
    db.migrate(16);
    const after = await responseJson(admin(context.path));
    assert.deepEqual(after.financial, before.financial);
    assert.deepEqual(after.expenses, before.expenses);
    assert.deepEqual((await responseJson(admin(path))).items.map(row => [row.id, row.order_id, row.status]),
        oldQueue.items.map(row => [row.id, row.order_id, row.status]));
    assert.equal((await board(db, manager)).orders.find(row => row.id === cancelled.id).actual.Hauling, "2.17");
    assert.equal((await expenditureHistory(db, manager, linked.orderId)).items.length, 0);
    assert.equal((await expenditureHistory(db, manager, cancelled.id)).items.length, 0);
    await accountOrder(db, manager, cancelled.id, { operation: "actual", revision: 1,
        costs: { Hauling: "2.19" }, reason: "Verified revised invoice", requestId: crypto.randomUUID() });
    const recorded = await expenditureHistory(db, manager, cancelled.id);
    db.migrate();
    assert.deepEqual(await expenditureHistory(db, manager, cancelled.id), recorded);
    assert.equal((await board(db, manager)).orders.find(row => row.id === cancelled.id).actual.Hauling, "2.19");
});

test("industrial closure records verified target stock or a formal exception and preserves unsettled task holds", async t => {
    const db = await rifterFixture(t);
    const admin = await projectApi(db, manager, true);
    const input = { name: "Rifter objectives", plan: { typeId: 587, quantity: 2, advanced: {} } };
    const closure = { status: "completed", completion: { method: "stock", reference: "Verified corporation storage" } };
    const empty = await approvedAllocProject(admin, input);
    await empty.post("/status", { status: "completed" }, 409);
    await empty.post("/status", closure, 409);
    await stockLevel(db, manager, { item: "Rifter", previous: 0, quantity: 2 });
    await empty.post("/status", closure);
    let project = await responseJson(admin(empty.path));
    assert.equal(project.activity.items[0].data.completion.outcome, "fulfilled");
    const cancelled = await approvedAllocProject(admin, { ...input, plan: { ...input.plan, quantity: 3 } }, post => post("/tasks/import", {}));
    project = await responseJson(admin(cancelled.path));
    for (const task of project.tasks) await cancelled.post(`/tasks/${task.id}`, { operation: "progress", status: "cancelled" });
    await cancelled.post("/status", closure, 409);
    await cancelled.post("/status", { status: "completed", completion: { method: "waiver", reference: "Manager approved ending the campaign with two Rifter hulls" } });
    project = await responseJson(admin(cancelled.path));
    assert.equal(project.activity.items[0].data.completion.outcome, "with_exceptions");
    assert.deepEqual(project.completion, project.activity.items[0].data.completion);

    const worked = await approvedAllocProject(admin, { ...input, plan: { ...input.plan, quantity: 3 } }, post => post("/tasks/import", {}));
    const [task] = (await responseJson(admin(worked.path))).tasks;
    await stockLevel(db, manager, { item: "Tritanium", previous: 0, quantity: 32000 });
    await worked.allocation("reserve", { items: [{ ...inventoryLine(34, 32000), taskId: task.id }] });
    await worked.post(`/tasks/${task.id}`, { operation: "progress", status: "ready" });
    await worked.post(`/tasks/${task.id}`, { operation: "progress", status: "completed", completedQuantity: task.quantity });
    await worked.post("/status", { status: "cancelled" }, 409);
    await worked.post("/status", { status: "completed", completion: { method: "waiver", reference: "Closure approved" } }, 409);
    assert.equal((await responseJson(admin(worked.path + "/allocations"))).allocations[0].status, "reserved");
});

test("upgraded legacy reservations survive started, shipped and delivered cancellation until reconciled", async t => {
    const db = database(t, 13);
    const { id } = await createOrder(db, manager, { ...request, id: crypto.randomUUID(),
        plan: { kind: "Manufacturing", materials: { Mineral: 8 } } });
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 10 });
    await accountOrder(db, manager, id, { operation: "reserve", revision: 1 });
    db.prepare("UPDATE orders SET status='PRODUCTION',revision=3 WHERE id=?").bind(id).run();
    db.migrate();
    const order = async () => (await board(db, manager)).orders.find(row => row.id === id);
    const change = async next => changeOrder(db, manager, id, { next, revision: (await order()).revision });
    const available = () => db.prepare("SELECT quantity,available FROM stock_balance WHERE item='Mineral'").bind().first();
    await assert.rejects(change("CANCELLED"), { status: 409 });
    await change("APPROVED"); // A released assignment still needs verified consumption.
    await assert.rejects(change("CANCELLED"), { status: 409 });
    await change("PRODUCTION");
    for (const state of ["READY", "TRANSIT", "DELIVERED"]) {
        await change(state);
        await assert.rejects(change("CANCELLED"), { status: 409 });
        assert.deepEqual({ ...available() }, { quantity: 10, available: 2 });
    }
    assert.throws(() => db.prepare("UPDATE orders SET status='CANCELLED' WHERE id=?").bind(id).run(), /requires reconciliation/);
    const review = await cancellationDetails(db, manager, id);
    const reconciliation = { reason: "Confirmed the entire material issue was consumed", custody: "Output delivered, receiving pilot reviewing receipt",
        lines: [{ ...review.lines[0], consumed: 8 }] };
    await changeOrder(db, manager, id, { revision: review.revision, next: "CANCELLED", reconciliation });
    assert.deepEqual({ ...available() }, { quantity: 2, available: 2 });
    await assert.rejects(change("COMPLETE"), { status: 403 });
    assert.deepEqual({ ...available() }, { quantity: 2, available: 2 });
});

test("the shared manual link categories accept compatible orders and reject mismatched catalog items", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const taskIds = new Map();
    const specifications = Object.entries(orderKinds).map(([category, kind]) => [category, categoryFields[kind] ?? {}]);
    const context = await approvedAllocProject(admin, { name: "Manual work category links" }, async post => {
        for (const [category] of specifications) {
            const task = await post("/tasks", { title: category, typeId: 101, quantity: 4, category }, 201);
            taskIds.set(category, task.taskId);
        }
    });
    const wrong = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Mineral", quantity: 4 });
    for (const [category, fields] of specifications) {
        const taskPath = `/tasks/${taskIds.get(category)}`;
        await context.post(taskPath, { operation: "link_order", orderId: wrong.id }, 400);
        const order = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4,
            plan: { kind: orderKinds[category], fields } });
        await context.post(taskPath, { operation: "link_order", orderId: order.id });
    }
    assert.ok((await responseJson(admin(context.path))).tasks.every(task => task.order?.status === "REQUESTED"));
});

async function dispatchFixture(t) {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const yard = await saveFacility(db, manager, facilityInput);
    const pool = "Assembly";
    await createPool(db, manager, { name: pool, requirements: { Industry: 3 } });
    await availableProducer(db, builder, { Industry: 3 }, 1);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 20 });
    const project = (quantity = 4) => approvedAllocProject(admin, { name: "Dispatch fixture", due: request.due,
        plan: { typeId: 101, quantity, overrides: [{ typeId: 101, blueprintTypeId: 205, activity: "manufacturing" }],
            advanced: { facilityIds: { manufacturing: yard.id }, pools: { manufacturing: pool }, maxRunsPerJob: 1 } } },
    post => post("/tasks/import", {}));
    const blueprint = (input = {}) => saveBlueprint(db, manager, { ...blueprintRecord, typeId: 205, remainingRuns: 1, me: 0, te: 0, ...input });
    const convert = async context => {
        const { tasks: [task] } = await responseJson(admin(context.path));
        const copy = await blueprint();
        await context.allocation("reserve", { items: [{ ...inventoryLine(106, 2), taskId: task.id },
            { kind: "copy", blueprintId: copy.id, quantity: 1, taskId: task.id, purpose: "Approved run" }] });
        await context.post("/proposals", { operation: "generate", planRevision: 1 });
        const queue = () => responseJson(admin(context.path + "/proposals"));
        let proposal = (await queue()).items.find(row => row.task_id === task.id);
        const path = `/proposals/${proposal.id}`;
        await context.post(path, { operation: "approve", proposalRevision: proposal.revision, budgetReason: "Test reviewed" });
        proposal = (await queue()).items.find(row => row.id === proposal.id);
        const { orderId } = await context.post(path, { operation: "convert", proposalRevision: proposal.revision, budgetReason: "Test reviewed" });
        const order = db.prepare("SELECT revision FROM orders WHERE id=?").bind(orderId).first();
        return changeOrder(db, manager, orderId, { next: "APPROVED", revision: order.revision });
    };
    return { db, admin, yard, pool, project, blueprint, convert };
}

test("industrial dispatch agrees with the board and dashboard and rejects stale, incomplete or unavailable producers", async t => {
    const { db, admin, yard, pool, project, convert } = await dispatchFixture(t);
    const context = await project();
    const order = await convert(context);
    const overview = await commandApi(db, builder);
    const claim = () => changeOrder(db, builder, order.id, { next: "PRODUCTION", revision: order.revision });
    const assign = membership => assignProducer(db, manager, { pool, order: order.id, revision: order.revision, pilot: builder.pilot }, membership);
    const status = async status => responseJson(admin(context.path + "/status",
        { status, revision: (await responseJson(admin(context.path))).revision }));
    const producer = db.prepare("SELECT skills,updated,slots,untilUtc FROM producers WHERE pilot=?").bind(builder.pilot).first();
    const mismatch = async code => {
        const verdict = await industrialOrderEligibility(db, manager.corporation, order.id, builder.pilot);
        assert.deepEqual(verdict.blockers.map(row => row.code), [code]);
        assert.equal(verdict.eligible, false);
        assert.equal((await responseJson(overview())).work.items.some(row => row.id === order.id && row.claimable), false);
        assert.equal((await board(db, builder)).orders.find(row => row.id === order.id).actions.some(action => action.next === "PRODUCTION"), false);
        const rejected = error => error.status === 409 && error.eligibility.blockers[0].code === code;
        await assert.rejects(claim(), rejected);
        await assert.rejects(() => assign(), rejected);
    };
    const profile = overrides => {
        const row = { ...producer, ...overrides };
        db.prepare("UPDATE producers SET skills=?,updated=?,slots=?,untilUtc=? WHERE pilot=?")
            .bind(row.skills, row.updated, row.slots, row.untilUtc, builder.pilot).run();
    };
    const initialBoard = await board(db, builder);
    assert.ok(initialBoard.orders.find(row => row.id === order.id).actions.some(action => action.next === "PRODUCTION"));
    profile({ updated: "2000-01-01T00:00:00.000Z" });
    assert.notEqual((await board(db, builder, initialBoard.version)).version, initialBoard.version);
    await mismatch("stale_skills");
    profile({ skills: "{}" });
    await mismatch("required_skills");
    profile({ slots: null });
    await mismatch("availability_missing");
    profile({ untilUtc: "2000-01-01T00:00:00.000Z" });
    await mismatch("availability_expired");
    profile({});
    db.prepare("UPDATE orders SET plan=json_set(plan,'$.pool','') WHERE id=?").bind(order.id).run();
    await mismatch("producer_pool");
    db.prepare("UPDATE orders SET plan=json_set(plan,'$.pool',?) WHERE id=?").bind(pool, order.id).run();
    db.prepare("UPDATE production_pools SET requirements=? WHERE name=?").bind('{"Industry":1}', pool).run();
    await mismatch("producer_pool");
    db.prepare("UPDATE production_pools SET requirements=? WHERE name=?").bind('{"Industry":3,"Science":2}', pool).run();
    await mismatch("required_skills");
    db.prepare("UPDATE production_pools SET requirements=? WHERE name=?").bind('{"Industry":3}', pool).run();
    db.prepare("UPDATE production_facilities SET profile=json_set(profile,'$.activities.manufacturing.timeReduction','5') WHERE id=?").bind(yard.id).run();
    await mismatch("facility");
    db.prepare("UPDATE production_facilities SET profile=json_set(profile,'$.activities.manufacturing.timeReduction','0') WHERE id=?").bind(yard.id).run();
    await status("on_hold");
    await mismatch("project_inactive");
    assert.equal((await workload(db, manager)).items.find(row => row.orderStatus === "APPROVED").blockers[0].code, "project_inactive");
    assert.equal((await responseJson(admin(context.path))).tasks[0].industrial.assignment.blockers[0].code, "project_inactive");
    await status("active");
    const task = (await responseJson(admin(context.path))).tasks[0];
    db.prepare("UPDATE project_tasks SET details=json_set(details,'$.dependencies',json(?)) WHERE id=?")
        .bind(JSON.stringify([crypto.randomUUID()]), task.id).run();
    await mismatch("prerequisites");
    db.prepare("UPDATE project_tasks SET details=json_set(details,'$.dependencies',json('[]')) WHERE id=?").bind(task.id).run();
    await assert.rejects(() => assign(async () => 999), { status: 409 });
    await assert.rejects(() => changeOrder(db, builder, order.id, { next: "PRODUCTION", revision: order.revision }, async () => 999),
        error => error.status === 409 && error.eligibility.blockers[0].code === "membership");
    await assert.rejects(dispatchEligibility(db, builder, order.id), { status: 403 });
    assert.equal((await dispatchEligibility(db, manager, order.id)).eligible, true);
    assert.equal((await responseJson(overview())).work.items.find(row => row.id === order.id).claimable, 1);
    const other = await convert(await project());
    const race = await Promise.allSettled([claim(), assignProducer(db, manager,
        { pool, order: other.id, revision: other.revision, pilot: builder.pilot })]);
    assert.equal(race.filter(row => row.status === "fulfilled").length, 1);
    const loser = race[0].status === "fulfilled" ? other.id : order.id;
    const winner = loser === order.id ? other.id : order.id;
    assert.equal((await dispatchEligibility(db, manager, winner)).blockers[0].code, "order_status");
    const exhausted = await industrialOrderEligibility(db, manager.corporation, loser, builder.pilot);
    assert.equal(exhausted.blockers[0].code, "capacity_exhausted");
    assert.throws(() => db.prepare("UPDATE orders SET status='PRODUCTION',assignee=? WHERE id=?").bind(builder.pilot, loser).run(),
        /industrial eligibility changed/);
});

test("job blueprint readiness distinguishes physical ownership, general holds, efficiency and sequential original reuse", async t => {
    const { db, admin, project, blueprint } = await dispatchFixture(t);
    const original = await blueprint({ kind: "original", remainingRuns: null });
    // Plan at the original's 0 ME/TE. Register incompatible copies after snapshotting.
    const context = await project(8);
    const incompatible = [await blueprint({ me: 10 }), await blueprint({ te: 20 })];
    const stock = await responseJson(admin(context.path));
    const { tasks } = stock;
    const snapshot = () => responseJson(admin(context.path + "/allocations"));
    const hold = (record, task) => ({ kind: record.kind, blueprintId: record.id, quantity: 1,
        ...(task ? { taskId: task.id } : {}), purpose: "Blueprint readiness" });
    assert.equal(tasks.length, 2);
    const general = await context.allocation("reserve", { items: [hold(original)] });
    assert.ok((await snapshot()).jobs.every(job => !job.blueprintReady));
    const dashboard = await commandApi(db, manager);
    const projects = await responseJson(dashboard("/projects"));
    assert.equal(projects.items.find(row => row.id === context.path.slice(1)).blueprints.uncovered, 2);
    await context.allocation("release", { allocationId: general.allocations[0].id });
    for (const copy of incompatible) {
        const wrong = await context.allocation("reserve", { items: [hold(copy, tasks[0])] });
        assert.ok((await snapshot()).jobs.every(job => !job.blueprintReady));
        await context.allocation("release", { allocationId: wrong.allocations[0].id });
    }
    const first = await context.allocation("reserve", { items: [hold(original, tasks[0])] });
    await context.allocation("reserve", { items: [hold(original, tasks[1])] }, 409);
    let jobs = (await snapshot()).jobs;
    assert.equal(jobs.find(job => job.id === tasks[0].sourceJob).blueprintReady, true);
    assert.equal(jobs.find(job => job.id === tasks[1].sourceJob).blueprintReady, false);
    await context.allocation("release", { allocationId: first.allocations[0].id });
    await context.allocation("reserve", { items: [hold(original, tasks[1])] });
    jobs = (await snapshot()).jobs;
    assert.equal(jobs.find(job => job.id === tasks[1].sourceJob).blueprintReady, true);
    const projectId = context.path.slice(1);
    db.prepare(`INSERT INTO project_plans SELECT corporation,project_id,2,parameters,snapshot,estimate,release,author,created_at
        FROM project_plans WHERE project_id=? AND version=1`).bind(projectId).run();
    db.prepare("UPDATE corporate_projects SET plan_revision=2,latest_plan=2,approval=json_set(approval,'$.planRevision',2) WHERE id=?").bind(projectId).run();
    db.prepare("UPDATE project_tasks SET plan_revision=2 WHERE project_id=?").bind(projectId).run();
    assert.equal((await snapshot()).jobs.find(job => job.id === tasks[1].sourceJob).blueprintReady, false);
});

test("coordination keeps reactions and dependencies visible, reconciles shortages, and audits rejection and department routing", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const regular = await projectApi(db, member, true);
    const context = await approvedAllocProject(admin, { name: "Dependency coordination", due: request.due,
        plan: { typeId: 101, quantity: 1, overrides: [{ typeId: 105, strategy: "purchase" }], advanced: {} } });
    const base = context.path + "/proposals";
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    const queue = async () => (await responseJson(admin(base))).items;
    const before = await queue();
    assert.equal(before.find(row => row.kind === "reaction").facts.quantity, 5);
    assert.equal(before.filter(row => row.kind === "manufacturing").length, 3);
    assert.ok(before.find(row => row.facts.typeId === 101).blockers.some(blocker => blocker.code === "prerequisites"));
    assert.ok(before.some(row => row.kind === "blueprint_acquisition"));
    const procurement = before.find(row => row.kind === "procurement" && row.facts.typeId === 105);
    assert.equal(procurement.facts.quantity, 7);
    await stockLevel(db, manager, { item: "Planet Product", previous: 0, quantity: 3 });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    let smaller = (await queue()).find(row => row.id === procurement.id);
    assert.equal(smaller.facts.quantity, 4);
    assert.equal(smaller.revision, procurement.revision + 1);
    await stockLevel(db, manager, { item: "Planet Product", previous: 3, quantity: 7 });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    assert.equal((await queue()).find(row => row.id === smaller.id).status, "superseded");
    await stockLevel(db, manager, { item: "Planet Product", previous: 7, quantity: 3 });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    smaller = (await queue()).find(row => row.id === smaller.id);
    assert.equal(smaller.status, "draft");
    const reject = { operation: "reject", proposalRevision: smaller.revision, reason: "Request a new vendor quote" };
    await responseJson(regular(`${base}/${smaller.id}`, { ...reject, revision: context.version() }), 403);
    await context.post(`/proposals/${smaller.id}`, reject);
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    assert.equal((await queue()).find(row => row.id === smaller.id).status, "rejected");
    const audit = await responseJson(admin(`${base}/history?id=${smaller.id}`));
    assert.ok(audit.some(row => row.kind === "proposal_reject" && row.data.reason === reject.reason));
    const routes = (identity, path, body) => handle(new Request(origin + path, { headers: { cookie: identity, "Content-Type": "application/json" },
        method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) }), { DB: db, NWMIN_MANAGERS: "1" }, true);
    const cookie = (await browserLogin({ DB: db }, manager, true)).headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const updated = await responseJson(routes(cookie, "/api/coordination/departments/reactions",
        { name: "Reaction team", revision: 0, categories: ["reaction"], priority: "high", members: [builder.pilot] }));
    assert.equal(updated.revision, 1);
    const workload = await responseJson(routes(cookie, "/api/coordination/workload"));
    assert.ok(workload.items.some(row => row.department === "reactions" && row.readiness === "blocked"));
    assert.equal(workload.departments.find(row => row.id === "reactions").name, "Reaction team");
    const dashboard = await commandApi(db, manager);
    const overview = await responseJson(dashboard());
    assert.equal(overview.departments.find(row => row.id === "reactions").blockedProposals, 1);
    const attention = await responseJson(dashboard("/attention"));
    assert.ok(attention.items.some(row => row.code === "prerequisites"));
    assert.ok(attention.items.some(row => row.code === "blueprint_missing"));
    assert.ok(attention.items.some(row => row.code === "facility_gap"));
});

test("command center reports empty data and keeps company records and producer details role scoped", async t => {
    const db = await productionFixture(t);
    const visitor = await commandApi(db);
    const admin = await commandApi(db, manager);
    const pilot = await commandApi(db, member);
    await responseJson(visitor(), 401);
    await responseJson(pilot("/financial"), 403);
    await responseJson(admin("/activity?before=invalid"), 400);
    const empty = await responseJson(admin());
    assert.equal(empty.projects.active, 0);
    assert.equal(empty.orders.active, 0);
    assert.equal(empty.capacity.own, null);
    assert.equal((await responseJson(admin("/financial"))).totals.approvedBudget.amount, null);
    assert.deepEqual((await responseJson(admin("/attention"))).items, []);
    const foreign = { ...manager, corporation: 99, pilot: 91 };
    await stockLevel(db, foreign, { item: "Mineral", previous: 0, quantity: 99999 });
    await createOrder(db, foreign, { ...request, id: crypto.randomUUID(), item: "Foreign cargo" });
    await availableProducer(db, foreign, { Industry: 5 });
    await availableProducer(db, manager, { Industry: 5 }, 3);
    await availableProducer(db, member, { Industry: 2 }, 2);
    const known = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Known cargo", due: "2020-01-02T00:00:00.000Z" });
    const visible = await responseJson(pilot());
    assert.equal(visible.orders.active, 1);
    assert.equal(visible.orders.overdue, 1);
    assert.equal(visible.capacity.availableProducers, 2);
    assert.equal(visible.capacity.own.pilot, member.pilot);
    const personal = await responseJson(pilot("/production"));
    assert.deepEqual(personal.people.map(row => row.pilot), [member.pilot]);
    assert.equal(personal.people[0].skills, undefined);
    assert.equal(personal.skillGaps, null);
    assert.equal((await responseJson(admin("/production"))).people.length, 2);
    assert.equal((await responseJson(admin("/inventory"))).stock.length, 0);
    assert.ok((await responseJson(pilot("/agenda"))).items.every(row => row.title !== "Foreign cargo" &&
        (row.kind !== "availability" || row.id === String(member.pilot))));
    const overdue = await responseJson(pilot("/agenda?when=overdue"));
    assert.deepEqual(overdue.items.map(row => row.id), [known.id]);
    assert.ok((await responseJson(pilot("/attention"))).items.some(row => row.code === "overdue_order" && row.orderId === known.id));
});

test("dashboard counts free stock once across projects, labels stale quotes, and pages existing activity without duplicates", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const dashboard = await commandApi(db, manager);
    const pilot = await commandApi(db, member);
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 6 });
    const projects = await Promise.all(["A", "B"].map(name => approvedAllocProject(admin,
        { name: `Dashboard campaign ${name}`, resources: [{ typeId: 106, quantity: 5 }] })));
    db.prepare(`INSERT INTO industry_market_quotes(region,type_id,ask,bid,pages,source_at,checked_at,expires_at)
        VALUES (10000002,106,'2.01','2',1,'2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z','2025-01-01T00:00:01.000Z')`).bind().run();
    const inventory = await responseJson(dashboard("/inventory"));
    assert.deepEqual(inventory.requirements.map(row => [row.typeId, row.required, row.available, row.shortage, row.projects]),
        [[106, "10", "6", "4", 2]]);
    assert.deepEqual([inventory.stock[0].valuation.stale, inventory.stock[0].valuation.replacement], [true, null]);
    const alerts = await responseJson(dashboard("/attention"));
    assert.equal(alerts.items.filter(row => row.code === "material_shortage" && row.typeId === 106).length, 1);
    const ordinary = await responseJson(pilot("/projects"));
    assert.ok(ordinary.items.every(row => row.financial === null));
    const context = projects[0];
    for (let index = 0; index < 22; index++) await context.post("/notes", { note: `Dashboard message ${index}` });
    const read = before => responseJson(dashboard("/activity?" + new URLSearchParams({ kind: "project", ...(before ? { before } : {}) })));
    const first = await read();
    const second = await read(first.nextBefore);
    assert.equal(first.items.length, 25);
    assert.ok(second.items.length > 0);
    assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, first.items.length + second.items.length);
    assert.ok(first.items.at(-1).at >= second.items[0].at);
});

test("linked receipt unblocks proposals, partial work stays outstanding, and changing approval supersedes the old queue", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    let gate, partial, dependent, peer;
    const context = await approvedAllocProject(admin, { name: "Manual coordination", due: request.due },
        async post => {
            const task = (title, typeId, dependencies = []) => post("/tasks",
                { title, typeId, due: request.due, quantity: 4, estimate: "1", category: "procurement", dependencies }, 201);
            gate = (await task("Prerequisite delivery", 106)).taskId;
            partial = (await task("Partial delivery", 106)).taskId;
            dependent = (await task("Dependent purchase", 105, [gate])).taskId;
            peer = (await task("Parallel purchase", 105, [gate])).taskId;
        });
    const existing = await createOrder(db, manager,
        { ...request, id: crypto.randomUUID(), item: "Mineral", quantity: 4, plan: { kind: "Procurement" } });
    await context.post(`/tasks/${gate}`, { operation: "link_order", orderId: existing.id });
    await context.post(`/tasks/${partial}`, { operation: "progress", status: "ready" });
    await context.post(`/tasks/${partial}`, { operation: "progress", status: "in_progress", completedQuantity: 2 });
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const queue = async () => (await responseJson(admin(context.path + "/proposals"))).items;
    let rows = await queue();
    assert.equal(rows.some(row => row.task_id === gate), false);
    assert.equal(rows.find(row => row.task_id === partial).facts.quantity, 2);
    assert.equal(rows.find(row => row.task_id === partial).readiness, "blocked");
    assert.ok(rows.find(row => row.task_id === dependent).blockers.some(row => row.code === "prerequisites"));
    let revision = existing.revision;
    for (const next of ["APPROVED", "PRODUCTION", "READY", "TRANSIT", "DELIVERED", "COMPLETE"]) {
        await changeOrder(db, manager, existing.id, { next, revision: revision++ });
    }
    assert.ok((await queue()).find(row => row.task_id === dependent).blockers.some(row => row.code === "prerequisites"));
    await recordReceipt(db, manager, existing.id, receiptInput(revision++, 106, 2));
    assert.ok((await queue()).find(row => row.task_id === dependent).blockers.some(row => row.code === "prerequisites"));
    await recordReceipt(db, manager, existing.id, receiptInput(revision, 106, 2));
    rows = await queue();
    assert.equal(rows.find(row => row.task_id === dependent).blockers.some(row => row.code === "prerequisites"), false);
    for (const taskId of [dependent, peer]) {
        const row = rows.find(row => row.task_id === taskId);
        await context.post(`/proposals/${row.id}`, { operation: "edit", proposalRevision: row.revision, pickup: "Market", destination: "HQ" });
    }
    rows = await queue();
    const chosen = rows.filter(row => [peer, dependent].includes(row.task_id));
    assert.ok(chosen.every(row => row.readiness === "ready_for_review"));
    await context.post("/proposals", { operation: "approve", proposals: chosen.map(row => ({ id: row.id, revision: row.revision })),
        budgetReason: "Manual order costs and approved scope reviewed" });
    assert.equal((await queue()).filter(row => row.status === "approved").length, 2);
    await context.post("/status", { status: "on_hold" });
    await context.post("/status", { status: "planning" });
    assert.ok((await queue()).every(row => row.status === "superseded"));
    await context.post("/status", { status: "pending_approval" });
    await context.post("/status", { status: "approved", approvedBudget: "100", planRevision: null });
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const reconciled = await queue();
    assert.equal(reconciled.filter(row => row.status === "superseded").length, 3);
    assert.equal(reconciled.filter(row => !row.stale).length, 3);
    assert.equal(reconciled.some(row => row.task_id === gate), false);
});

test("only changed boards or changed permissions return a fresh snapshot", async t => {
    const db = database(t);
    const empty = await board(db, member);
    await createOrder(db, member, request);
    const current = await board(db, member, empty.version);
    assert.equal(current.orders.length, 1);
    assert.deepEqual(await board(db, member, current.version), { version: current.version });
    assert.equal((await board(db, { ...member, manager: true }, current.version)).member.manager, true);
    await changeOrder(db, manager, request.id, { next: "APPROVED", revision: 1 });
    assert.equal((await board(db, member, current.version)).orders[0].status, "APPROVED");
});

test("manufacturing batches consume slots, release capacity and roll up before shipping", async t => {
    const db=database(t);
    const pool="Ammo";
    await createPool(db,manager,{name:pool,requirements:{Industry:3}});
    for(const p of [builder,member]){
        await saveProfile(db,p,{skills:{Industry:3},revision:null});
        const [profile]=(await program(db,p)).profiles;
        await availability(db,p,{base:"Jita",slots:1,untilUtc:new Date(Date.now()+86400000).toISOString(),revision:profile.revision});
    }
    await createOrder(db,member,{...request,plan:{kind:"Manufacturing",pool}});
    await changeOrder(db,manager,request.id,{revision:1,next:"APPROVED"});
    const assign=(p,quantity,revision)=>assignProducer(db,manager,{order:request.id,revision,pilot:p.pilot,pool,quantity});
    await assign(builder,8,2);
    await assert.rejects(assign(builder,12,3),{status:409});
    await assert.rejects(assign(member,13,3),{status:409});
    await assign(member,12,3);
    await assert.rejects(changeOrder(db,member,request.id,{revision:4,next:"finish-0"}),{status:403});
    await changeOrder(db,builder,request.id,{revision:4,next:"finish-0"});
    assert.equal((await program(db,builder)).profiles[0].jobs,0);
    const ready=await changeOrder(db,member,request.id,{revision:5,next:"finish-1"});
    assert.equal(ready.status,"READY");
    assert.equal(ready.batches.reduce((n,b)=>n+b.quantity,0),20);
});

test("reservations cannot overlap, can be topped up, release on cancellation and debit on completion",async t=>{
    const db=database(t);
    const input={...request,plan:{kind:"Manufacturing",materials:{Tritanium:7},estimate:{Materials:"10.25"}}};
    const second=crypto.randomUUID();
    await createOrder(db,member,input);
    await createOrder(db,member,{...input,id:second});
    await stockLevel(db,manager,{item:"tritanium",quantity:10,previous:0});
    const reserve=(id,revision)=>accountOrder(db,member,id,{revision,operation:"reserve"});
    await reserve(request.id,1);
    await reserve(second,1);
    const balance=()=>db.prepare("SELECT * FROM stock_balance WHERE corporation=?").bind(manager.corporation).first();
    assert.equal(balance().available,0);
    await assert.rejects(stockLevel(db,manager,{item:"Tritanium",previous:10,quantity:9}),{status:409});
    assert.equal((await board(db,member)).orders.find(o=>o.id===second).reserved.Tritanium,3);
    await changeOrder(db,member,request.id,{revision:2,next:"CANCELLED"});
    await reserve(second,2);
    let revision=3;
    for(const next of ["APPROVED","PRODUCTION","READY","TRANSIT","DELIVERED","COMPLETE"]){
        await changeOrder(db,manager,second,{revision:revision++,next});
    }
    assert.equal(balance().quantity,3);
    assert.equal(balance().available,3);
    await accountOrder(db,member,second,{operation:"actual",revision,costs:{Materials:"12.50","Sale proceeds":"20"}});
    const job=(await board(db,member)).orders.find(o=>o.id===second);
    assert.equal(job.plan.estimate.Materials,"10.25");
    assert.equal(job.actual.Materials,"12.50");
});

test("recurring PI runs require colony readiness, eligible hauler and named receiver",async t=>{
    const db=database(t);
    const pool="PI pickup";
    await createPool(db,manager,{name:pool,requirements:{"Gallente Hauler":2}});
    await saveProfile(db,builder,{skills:{"Gallente Hauler":3},revision:null});
    const plan={kind:"PI",intervalDays:3,pool,fields:{System:"Jita",Planet:"IV","Customs office":"North","Receiving pilot":builder.name}};
    const change=(p,next,revision,outcome)=>changeOrder(db,p,request.id,{next,revision,outcome});
    await createOrder(db,member,{...request,plan});
    await change(manager,"APPROVED",1);
    await assert.rejects(change(builder,"READY",2),{status:403});
    await change(member,"READY",2);
    await assert.rejects(change(member,"TRANSIT",3),{status:409});
    await change(builder,"TRANSIT",3);
    await change(builder,"DELIVERED",4);
    await assert.rejects(change(member,"COMPLETE",5,"20 units"),{status:403});
    await assert.rejects(change(builder,"COMPLETE",5),{status:400});
    await change(builder,"COMPLETE",5,"20 units");
    await assert.rejects(change(builder,"COMPLETE",5,"20 units"),{status:409});
    const orders=(await board(db,manager)).orders;
    assert.equal(orders.length,2);
    const followup=orders.find(o=>o.id!==request.id);
    assert.equal(followup.status,"APPROVED");
    assert.equal(followup.plan.pool,pool);
    assert.ok(followup.due>request.due);
});

test("voluntary profiles match every pool threshold and isolate rosters by role and corporation", async t => {
    const db = database(t);
    const pool = { name: "Shipbuilders", requirements: { Industry: 4, Science: 2 } };
    await assert.rejects(createPool(db, member, pool), { status: 403 });
    await createPool(db, manager, pool);
    await saveProfile(db, builder, { skills: { industry: 5, Science: 2 }, revision: null });
    await saveProfile(db, member, { skills: { Industry: 5 }, revision: null });
    const roster = await program(db, manager);
    assert.deepEqual(roster.matches.map(row => row.pilot), [builder.pilot]);
    assert.equal(roster.profiles.length, 2);
    assert.equal((await program(db, member)).profiles.length, 1);
    assert.equal((await program(db, { ...manager, corporation: 99 })).profiles.length, 0);
    await assert.rejects(saveProfile(db, member, { skills: { Industry: 6 }, revision: null }), { status: 400 });
    const revision = roster.profiles.find(p => p.pilot === builder.pilot).revision;
    await saveProfile(db, builder, { skills: { Industry: 3, Science: 2 }, revision });
    assert.equal((await program(db, manager)).matches.length, 0);
    await leaveProgram(db, builder);
    await assert.rejects(saveProfile(db, builder, { skills: { Industry: 5 }, revision }, "EVE import"), { status: 409 });
    assert.equal((await program(db, builder)).profiles.length, 0);
});

test("pool assignments recheck eligibility, membership and order revision before handing off work", async t => {
    const db = database(t);
    await createOrder(db, member, request);
    await changeOrder(db, manager, request.id, { next: "APPROVED", revision: 1 });
    await createPool(db, manager, { name: "General builds", requirements: { Industry: 1 } });
    await saveProfile(db, builder, { skills: { Industry: 2 }, revision: null });
    const job = { pool: "General builds", order: request.id, pilot: builder.pilot, revision: 2 };
    await assert.rejects(assignProducer(db, member, job), { status: 403 });
    await assert.rejects(assignProducer(db, manager, { ...job, pilot: member.pilot }), { status: 409 });
    await assert.rejects(assignProducer(db, manager, job, async () => 99), { status: 409 });
    await assert.rejects(assignProducer(db, manager, job, async () => {
        await leaveProgram(db, builder);
        return manager.corporation;
    }), { status: 409 });
    await saveProfile(db, builder, { skills: { Industry: 1 }, revision: null });
    await assignProducer(db, manager, job);
    await assert.rejects(assignProducer(db, manager, job), { status: 409 });
    const [order] = (await board(db, builder)).orders;
    assert.equal(order.assignee, builder.pilot);
    assert.equal(order.history.at(-1).pilot, manager.pilot);
    assert.match(order.history.at(-1).label, /General builds/);
    assert.equal((await program(db, manager)).profiles[0].jobs, 1);
    await leaveProgram(db, builder);
    await changeOrder(db, builder, request.id, { next: "READY", revision: order.revision });
});

test("corporation isolation covers reads, writes and identical request IDs", async t => {
    const db = database(t);
    const other = { ...manager, corporation: 999 };
    await createOrder(db, member, request);
    assert.equal((await board(db, other)).orders.length, 0);
    await assert.rejects(changeOrder(db, other, request.id, { next: "APPROVED", revision: 1 }), { status: 404 });
    await createOrder(db, other, { ...request, quantity: 5 });
    assert.equal((await board(db, manager)).orders[0].quantity, 20);
    assert.equal((await board(db, other)).orders[0].quantity, 5);
    assert.throws(() => workspaceMember(other, {}), { status: 403 });
});

test("retries, permissions, concurrent claims and the handoff to a hauler", async t => {
    const db = database(t);
    const change = (pilot, next, revision) => changeOrder(db, pilot, request.id, { next, revision });
    await createOrder(db, member, request);
    await createOrder(db, member, request);
    assert.equal((await board(db, member)).orders.length, 1);
    await assert.rejects(createOrder(db, member, { ...request, quantity: 10 }), { status: 409 });
    await assert.rejects(change(member, "APPROVED", 1), { status: 403 });
    await change(manager, "APPROVED", 1);
    const claims = await Promise.allSettled([change(builder, "PRODUCTION", 2), change(member, "PRODUCTION", 2)]);
    assert.equal(claims.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(claims.find(result => result.reason)?.reason.status, 409);
    const owner = claims.find(result => result.value).value.assignee === member.pilot ? member : builder;
    const hauler = owner === builder ? member : builder;
    await assert.rejects(change(hauler, "READY", 3), { status: 403 });
    await change(owner, "READY", 3);
    await change(hauler, "TRANSIT", 4);
    await assert.rejects(change(owner, "DELIVERED", 5), { status: 403 });
    await change(hauler, "DELIVERED", 5);
    await assert.rejects(change(builder, "COMPLETE", 6), { status: 403 });
    const result = await change(member, "COMPLETE", 6);
    assert.equal(result.history.length, 7);
    assert.deepEqual(result.actions, []);
});

test("production routes require membership, protect browser writes and redeem codes once", async t => {
    const env = { DB: database(t), PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const login = await browserLogin(env, member, false);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const api = (route, headers = {}, body) => worker.fetch(new Request(origin + "/api/" + route, {
        method: body ? "POST" : "GET", headers: { ...headers, "Content-Type": "application/json" },
        body: body && JSON.stringify(body)
    }), env);
    assert.equal((await api("board")).status, 401);
    assert.equal((await api("pair", { cookie, origin: "https://other.example" }, {})).status, 403);
    const pair = await (await api("pair", { cookie }, {})).json();
    assert.equal((await api("board", { authorization: "Bearer " + pair.code })).status, 401);
    const redemptions = await Promise.all([api("redeem", {}, pair), api("redeem", {}, pair)]);
    assert.deepEqual(redemptions.map(response => response.status).sort(), [200, 401]);
    const desktop = await redemptions.find(response => response.status === 200).json();
    assert.equal((await api("redeem", {}, pair)).status, 401);
    const headers = { authorization: "Bearer " + desktop.token };
    assert.equal((await api("items?id=587", headers)).status, 200);
    assert.equal((await api("orders", headers, { ...request, corporation: 999, manager: true })).status, 201);
    const snapshot = await (await api("board", { cookie })).json();
    assert.equal(snapshot.member.manager, false);
    assert.equal(snapshot.orders[0].requester, member.pilot);
    assert.equal((await api("logout", headers, {})).status, 200);
    assert.equal((await api("board", headers)).status, 401);
    assert.equal((await api("board", { cookie })).status, 200);
    assert.equal((await worker.fetch(new Request(origin + "/auth/login?member"), env)).status, 503);
});

test("web beta permits authenticated planning and board reads and rejects operational writes", async t => {
    const db = await rifterFixture(t, true);
    const env = { DB: db, PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1", WEB_BETA_MODE: "true" };
    await createOrder(db, manager, request);
    const cookieFor = async identity => {
        const login = await browserLogin(env, identity, false);
        return login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    };
    const managerCookie = await cookieFor(manager);
    const memberCookie = await cookieFor(member);
    const send = (method, path, cookie, input, settings = env) => worker.fetch(new Request(origin + path, {
        method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(input ? { "Content-Type": "application/json" } : {}) },
        body: input ? JSON.stringify(input) : undefined
    }), settings);
    const initial = await responseJson(send("GET", "/api/board/v2", managerCookie));
    assert.equal(initial.member.manager, true);
    const id = initial.orders[0].id;
    for (const path of [
        "/api/board/v2?mode=history", "/api/board/v2?mode=delta&cursor=" + encodeURIComponent(initial.cursor),
        "/api/board/v2/orders/" + id, "/api/command-center", "/api/items?id=587",
        "/api/blueprints?productId=587", "/api/blueprints/691", "/api/blueprints/691/availability?runs=2",
        "/api/blueprint-inventory", "/api/production-facilities", "/api/industry-reference"
    ]) {
        assert.equal((await send("GET", path, managerCookie)).status, 200, path);
        assert.equal((await send("GET", path)).status, 401, path);
    }
    assert.equal((await responseJson(send("GET", "/api/board/v2", memberCookie))).member.manager, false);
    for (const advanced of [undefined, {}]) {
        const body = { typeId: 587, quantity: 2, advanced };
        const plan = await responseJson(send("POST", "/api/production-plan", managerCookie, body));
        assert.ok(plan.requirements.some(line => line.typeId === 34));
        assert.equal((await send("POST", "/api/production-plan", undefined, body)).status, 401);
    }
    const mutations = [
        ["/api/stock", { item: "Tritanium", previous: 0, quantity: 10, reason: "Fixture" }],
        ["/api/orders", request],
        ["/api/orders/" + id, { next: "APPROVED", revision: 1 }],
        ["/api/orders/" + id, { operation: "actual", revision: 1, costs: { Installation: "1" } }],
        ["/api/orders/" + id, { operation: "partial_delivery", revision: 1, quantity: 1 }],
        ["/api/orders/" + id, { operation: "settle", revision: 1 }],
        ["/api/orders/" + id + "/receipts", {}],
        ["/api/projects", {}], ["/api/projects/" + id + "/status", { status: "completed" }],
        ["/api/projects/" + id + "/allocations", {}], ["/api/projects/" + id + "/proposals", {}],
        ["/api/producers/assign", {}], ["/api/producers/profile", {}],
        ["/api/blueprint-inventory", {}], ["/api/production-facilities", {}],
        ["/api/industry-reference/refresh", {}], ["/api/industry-reference/market-quote", {}],
        ["/api/pair", {}], ["/api/redeem", {}], ["/api/future-operation", {}]
    ];
    for (const cookie of [managerCookie, memberCookie]) {
        for (const [path, body] of mutations) {
            const response = await send("POST", path, cookie, body);
            assert.equal(response.status, 403, path);
            assert.match((await response.json()).error, /unavailable in the web beta/);
        }
        for (const path of ["/auth/producer-skills", "/api/command-center/financial", "/api/stock",
            "/api/projects", "/api/orders/" + id + "/receipts", "/api/orders/" + id + "/expenditure",
            "/api/blueprints/691/unknown", "/api/future-view"]) {
            assert.equal((await send("GET", path, cookie)).status, 403, path);
        }
    }
    assert.equal((await send("PATCH", "/api/production-plan", managerCookie, {})).status, 403);
    assert.equal((await send("POST", "/api/production-plan/", managerCookie, {})).status, 403);
    assert.equal((await send("POST", "/api/%73tock", managerCookie, mutations[0][1])).status, 403);
    assert.equal((await send("POST", "/api/blueprints/691/availability", managerCookie, {})).status, 403);
    assert.equal(db.prepare("SELECT count(*) AS count FROM stock").bind().first().count, 0);
    assert.deepEqual((await responseJson(send("GET", "/api/board/v2", managerCookie))).orders, initial.orders);
    assert.equal((await send("POST", "/api/stock", managerCookie, mutations[0][1], { ...env, WEB_BETA_MODE: "false" })).status, 200);
    assert.equal((await send("GET", "/api/board/v2", managerCookie, undefined, { ...env, WEB_BETA_MODE: "typo" })).status, 503);
    assert.equal((await send("POST", "/api/logout", memberCookie, {})).status, 200);
    assert.equal((await send("GET", "/api/board/v2", memberCookie)).status, 401);
});

test("EVE sign-in checks state, token audience and current corporation membership", async t => {
    const env = { DB: database(t), PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1",
        EVE_CLIENT_ID: "test-client", EVE_CLIENT_SECRET: "fixture" };
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const key = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    let corporation = manager.corporation;
    let audience = env.EVE_CLIENT_ID;
    let pilot = manager.pilot;
    let scopes = [];
    let issuer = "https://login.eveonline.com";
    let expiration = "5m";
    let signer = privateKey;
    t.mock.method(globalThis, "fetch", async (url, options) => {
        switch (String(url)) {
            case "https://login.eveonline.com/v2/oauth/token": {
                const token = await new SignJWT({ name: manager.name, scp: scopes })
                    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
                    .setSubject("CHARACTER:EVE:" + pilot).setIssuer(issuer)
                    .setAudience([audience, "EVE Online"]).setExpirationTime(expiration).sign(signer);
                return Response.json({ access_token: token });
            }
            case "https://login.eveonline.com/oauth/jwks":
                return Response.json({ keys: [key] });
            case "https://esi.evetech.net/characters/1/":
                return Response.json({ corporation_id: corporation });
            case "https://esi.evetech.net/characters/1/skills/":
                assert.match(options.headers.Authorization, /^Bearer /);
                return Response.json({ skills: [{ skill_id: 3380, active_skill_level: 3, trained_skill_level: 5 },
                    { skill_id: 999, active_skill_level: 5 }, { skill_id: 2403, active_skill_level: 4 }] });
            case "https://esi.evetech.net/universe/groups/268/":
                return Response.json({ types: [3380] });
            case "https://esi.evetech.net/universe/groups/270/":
            case "https://esi.evetech.net/universe/groups/1218/":
                return Response.json({ types: [] });
            case "https://esi.evetech.net/universe/ids/":
                assert.deepEqual(JSON.parse(options.body), ["Advanced Planetology"]);
                return Response.json({ inventory_types: [{ id: 2403, name: "Advanced Planetology" }] });
            case "https://esi.evetech.net/universe/names/":
                assert.deepEqual(JSON.parse(options.body), [3380, 2403]);
                return Response.json([{ id: 3380, name: "Industry" }, { id: 2403, name: "Advanced Planetology" }]);
            default:
                throw new Error("Unexpected EVE request");
        }
    });
    const start = await worker.fetch(new Request(origin + "/auth/login"), env);
    const state = new URL(start.headers.get("Location")).searchParams.get("state");
    const callback = value => worker.fetch(new Request(origin + "/auth/callback?code=test&state=" + value,
        { headers: { Cookie: "state=" + state } }), env);
    assert.equal((await callback("invalid")).status, 400);
    env.WEB_BETA_MODE = "true";
    const login = await callback(state);
    assert.equal(login.status, 303);
    assert.match(login.headers.getSetCookie().find(value => value.startsWith("session=")), /HttpOnly; SameSite=Lax; Max-Age=28800; Secure/);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    assert.equal((await (await worker.fetch(new Request(origin + "/api/board/v2", { headers: { cookie } }), env)).json()).member.manager, true);
    env.WEB_BETA_MODE = "false";
    const snapshot = () => worker.fetch(new Request(origin + "/api/board", { headers: { cookie } }), env);
    assert.equal((await (await snapshot()).json()).member.manager, true);
    const beginImport = () => worker.fetch(new Request(origin + "/auth/producer-skills", { headers: { cookie } }), env);
    assert.equal((await beginImport()).status, 403);
    await saveProfile(env.DB, manager, { skills: {}, revision: null });
    await createPool(env.DB, manager, { name: "Colony surveys", requirements: { "Advanced Planetology": 4 } });
    const grant = new URL((await beginImport()).headers.get("Location"));
    assert.equal(grant.searchParams.get("scope"), "esi-skills.read_skills.v1");
    const importState = grant.searchParams.get("state");
    const finishImport = () => worker.fetch(new Request(origin + "/auth/callback?code=test&state=" + importState,
        { headers: { cookie: cookie + "; state=" + importState } }), env);
    env.WEB_BETA_MODE = "true";
    const blockedCallback = await finishImport();
    assert.equal(blockedCallback.status, 403);
    assert.match(await blockedCallback.text(), /Skill import is unavailable/);
    env.WEB_BETA_MODE = "false";
    assert.equal((await finishImport()).status, 403);
    scopes = ["esi-skills.read_skills.v1"];
    pilot = builder.pilot;
    assert.equal((await finishImport()).status, 403);
    pilot = manager.pilot;
    assert.equal((await finishImport()).status, 303);
    const [profile] = (await program(env.DB, manager)).profiles;
    assert.deepEqual(profile.skills, { Industry: 3, "Advanced Planetology": 4 });
    assert.deepEqual((await program(env.DB, manager)).matches.map(match => match.pool), ["Colony surveys"]);
    assert.equal(profile.source, "EVE import");
    corporation = 999;
    assert.equal((await callback(state)).status, 403);
    await env.DB.prepare("UPDATE sessions SET verified = 0").bind().run();
    assert.equal((await snapshot()).status, 401);
    corporation = manager.corporation;
    audience = "another-client";
    assert.equal((await callback(state)).status, 401);
    audience = env.EVE_CLIENT_ID;
    issuer = "https://example.invalid";
    assert.equal((await callback(state)).status, 401);
    issuer = "https://login.eveonline.com";
    expiration = "1m ago";
    assert.equal((await callback(state)).status, 401);
    expiration = "5m";
    signer = (await generateKeyPair("RS256")).privateKey;
    assert.equal((await callback(state)).status, 401);
});

test("workspace JSON checks length and counts UTF-8 bytes as the body arrives", async () => {
    const stream = chunks => new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
        }
    });
    const requestWith = (chunks, headers = {}) => new Request(origin + "/api/orders", {
        method: "POST", duplex: "half", body: stream(chunks), headers: { "Content-Type": "application/json", ...headers }
    });
    const exact = '{"item":"É"}';
    assert.deepEqual(await readBody(requestWith([exact.slice(0, 7), exact.slice(7)]), 13), { item: "É" });
    await assert.rejects(readBody(requestWith([exact]), 12), { status: 413 });
    await assert.rejects(readBody(requestWith([exact], { "Content-Length": "1" }), 12), { status: 413 });
    await assert.rejects(readBody(requestWith(["{}"], { "Content-Length": "100" }), 12), { status: 413 });
    await assert.rejects(readBody(requestWith(["{"]), 12), { status: 400 });
    await assert.rejects(readBody(requestWith(["{}"], { "Content-Type": "text/plain" }), 12), { status: 415 });
});

test("ESI membership outages preserve sessions without authorizing requests and revoked sessions stay revoked", async t => {
    const env = { DB: database(t), PUBLIC_ORIGIN: origin, NWMIN_MANAGERS: "1" };
    const login = await browserLogin(env, member, false);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
    const request = () => new Request(origin + "/api/board", { headers: { cookie } });
    env.DB.exec("UPDATE sessions SET verified=0");
    let reply = async () => Response.json({ incomplete: true });
    t.mock.method(globalThis, "fetch", async (_url, config) => {
        assert.ok(config.signal instanceof AbortSignal);
        assert.equal(config.redirect, "error");
        assert.equal(config.headers["X-Compatibility-Date"], "2026-06-01");
        return reply();
    });
    await assert.rejects(authenticate(request(), env, false), { status: 503 });
    reply = async () => { throw new Error("Temporary network failure"); };
    await assert.rejects(authenticate(request(), env, false), { status: 503 });
    assert.equal(env.DB.prepare("SELECT verified FROM sessions").bind().first().verified, 0);
    reply = async () => Response.json({ corporation_id: member.corporation });
    assert.equal((await authenticate(request(), env, false)).member.pilot, member.pilot);
    env.DB.exec("UPDATE sessions SET verified=0");
    reply = async () => {
        env.DB.exec("DELETE FROM sessions");
        return Response.json({ corporation_id: member.corporation });
    };
    await assert.rejects(authenticate(request(), env, false), { status: 401 });
    assert.equal(env.DB.prepare("SELECT count(*) AS count FROM sessions").bind().first().count, 0);
});

test("market refresh validates catalog and region before using a bounded shared refresh budget", async t => {
    const db = await productionFixture(t);
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    let calls = 0;
    const fetcher = async () => { calls++; return Response.json([]); };
    await assert.rejects(refreshMarketQuote(db, 99999999, 101, fetcher, now), { status: 400 });
    await assert.rejects(refreshMarketQuote(db, 10000002, 99999999, fetcher, now), { status: 400 });
    assert.equal(calls, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM industry_market_quotes").bind().first().count, 0);
    const ids = db.prepare("SELECT type_id AS id FROM sde_types WHERE published=1 ORDER BY type_id LIMIT 7").bind().all().results;
    const results = await Promise.all(ids.map(item => refreshMarketQuote(db, 10000002, item.id, fetcher, now)));
    assert.equal(results.filter(row => row.outcome === "updated").length, 6);
    assert.equal(results.filter(row => row.outcome === "rate-limited").length, 1);
    assert.equal(calls, 6);
    const retry = await refreshMarketQuote(db, 10000002, ids.at(-1).id, fetcher, now + 60001);
    assert.equal(retry.outcome, "updated");
    assert.equal(calls, 7);
});

test("legacy stock, existing orders, identities, blueprints and projects survive representative migration upgrades", async t => {
    for (const startingVersion of [4, 6, 9, 12, 14]) {
        const db = database(t, startingVersion);
        const id = crypto.randomUUID();
        const history = JSON.stringify([{ pilot: member.pilot, name: member.name, label: "Ready for receipt", at: request.due }]);
        const session = await browserLogin({ DB: db }, member, true);
        const cookie = session.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
        db.prepare("INSERT INTO stock VALUES (?,?,?)").bind(manager.corporation, "Mineral", 10).run();
        db.prepare("INSERT INTO producers(corporation,pilot,name,skills,source,updated,revision) VALUES (?,?,?,?,?,?,?)")
            .bind(manager.corporation, member.pilot, member.name, '{"Industry":3}', "Manual", request.due, crypto.randomUUID()).run();
        await createPool(db, manager, { name: "Legacy pool", requirements: { Industry: 1 } });
        db.prepare(`INSERT INTO orders (corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history,reserved,actual)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'{"Mineral":3}',NULL)`)
            .bind(manager.corporation, id, "Assembly", 1, request.pickup, request.destination, request.due, "",
                member.pilot, member.name, "DELIVERED", history).run();
        const completedId = crypto.randomUUID();
        db.prepare(`INSERT INTO orders (corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history,actual)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'{"Materials":"2.17"}')`)
            .bind(manager.corporation, completedId, "Earlier delivery", 1, request.pickup, request.destination, request.due, "",
                member.pilot, member.name, "COMPLETE", history).run();
        let projectId;
        if (startingVersion >= 6) {
            const blueprintId = crypto.randomUUID();
            db.prepare(`INSERT INTO corporate_blueprints(corporation,id,blueprint_type_id,kind,quantity,me,te,remaining_runs,location,status,notes,created_at,updated_at)
                VALUES (?,?,205,'copy',1,0,0,2,'Station','available','Legacy record',?,?)`)
                .bind(manager.corporation, blueprintId, request.due, request.due).run();
        }
        if (startingVersion >= 9) projectId = (await createProject(db, manager, { name: "Existing campaign" })).id;
        assert.equal(db.prepare("SELECT available FROM stock_balance WHERE corporation=? AND item='Mineral'").bind(manager.corporation).first().available, 7);
        db.migrate();
        assert.equal((await authenticate(new Request(origin, { headers: { cookie } }), { DB: db }, true)).member.pilot, member.pilot);
        assert.equal((await program(db, member)).pools[0].name, "Legacy pool");
        if (startingVersion >= 6) {
            const blueprint = db.prepare("SELECT remaining_runs,consumed_runs FROM corporate_blueprints").bind().first();
            assert.deepEqual([blueprint.remaining_runs, blueprint.consumed_runs], [2, 0]);
        }
        if (projectId) assert.equal((await findProject(db, manager, projectId)).profile.name, "Existing campaign");
        assert.equal((await board(db, member)).orders.find(row => row.id === completedId).actual.Materials, "2.17");
        const active = (await board(db, member)).orders.find(row => row.id === id);
        assert.deepEqual(active.reserved, { Mineral: 3 });
        await changeOrder(db, member, id, { next: "COMPLETE", revision: active.revision });
        await assert.rejects(changeOrder(db, member, id, { next: "COMPLETE", revision: active.revision }), { status: 409 });
        assert.equal(db.prepare("SELECT quantity FROM stock WHERE corporation=?").bind(manager.corporation).first().quantity, 7);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").bind().all().results, []);
    }
});

test("legacy linked-order writes cannot exceed the combined material requirement after a transfer", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    let taskId;
    const context = await approvedAllocProject(admin, { name: "Legacy settlement", resources: [{ typeId: 106, quantity: 6 }] }, async post => {
        taskId = (await post("/tasks", { title: "Assembly", typeId: 101, quantity: 4, category: "manufacturing" }, 201)).taskId;
    });
    await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 10 });
    const order = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4,
        plan: { kind: "Manufacturing", materials: { Mineral: 4 } } });
    await context.post(`/tasks/${taskId}`, { operation: "link_order", orderId: order.id });
    const reserved = await context.allocation("reserve", { items: [inventoryLine(106, 2)] });
    await context.allocation("transfer", { allocationId: reserved.allocations[0].id, orderId: order.id });
    assert.throws(() => db.prepare("UPDATE orders SET reserved=? WHERE corporation=? AND id=?")
        .bind('{"Mineral":3}', manager.corporation, order.id).run(), /legacy reservation exceeds project scope/);
    const current = (await board(db, manager)).orders.find(row => row.id === order.id);
    assert.deepEqual(current.reserved, { Mineral: 2 });
    await accountOrder(db, manager, order.id, { operation: "reserve", revision: current.revision });
    assert.deepEqual((await board(db, manager)).orders.find(row => row.id === order.id).reserved, { Mineral: 4 });
});

test("plans and allocations work with 2,000 unrelated inventory records", async t => {
    const db = await productionFixture(t);
    db.prepare("UPDATE sde_types SET name=?,name_key=? WHERE type_id=106").bind("Échantillon", "échantillon").run();
    await stockLevel(db, manager, { item: "Échantillon", previous: 0, quantity: 10 });
    db.prepare(`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<2000)
        INSERT INTO stock SELECT ?, 'Unrelated fixture '||n, 100 FROM sequence`).bind(manager.corporation).run();
    const plan = await calculateProduction(productionData(db, manager.corporation), { typeId: 106, quantity: 3 });
    assert.equal(plan.requirements[0].stockAllocated, 3);
    assert.ok(plan.warnings.some(warning => warning.code === "SCOPED_STOCK"));
    const admin = await projectApi(db, manager, true);
    const context = await approvedAllocProject(admin, { name: "Large stockroom", resources: [{ typeId: 106, quantity: 6 }] });
    const held = await context.allocation("reserve", { items: [inventoryLine(106, 4)] });
    assert.equal(held.allocations[0].quantity, 4);
    const detail = await responseJson(admin(context.path));
    assert.equal(detail.resources.items[0].available, 6);
});

test("direct claims respect declared producer capacity", async t => {
    const db = database(t);
    await availableProducer(db, builder, { Industry: 3 }, 1);
    const orders = await Promise.all([1, 2].map(() => createOrder(db, manager, { ...request, id: crypto.randomUUID() })));
    await Promise.all(orders.map(row => changeOrder(db, manager, row.id, { next: "APPROVED", revision: row.revision })));
    const attempts = await Promise.allSettled(orders.map(row => changeOrder(db, builder, row.id, { next: "PRODUCTION", revision: row.revision + 1 })));
    assert.equal(attempts.filter(row => row.status === "fulfilled").length, 1);
    assert.equal(attempts.find(row => row.status === "rejected").reason.status, 409);
});

test("cancelling a split order retains finished batch counts and requires replacement review", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    await availableProducer(db, builder, { Industry: 3 }, 1);
    await createPool(db, manager, { name: "Assembly pool", requirements: { Industry: 1 } });
    let taskId;
    const context = await approvedAllocProject(admin, { name: "Partial campaign" }, async post => {
        taskId = (await post("/tasks", { title: "Assembly", typeId: 101, quantity: 4, category: "manufacturing" }, 201)).taskId;
    });
    const order = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4,
        plan: { kind: "Manufacturing", pool: "Assembly pool" } });
    await context.post(`/tasks/${taskId}`, { operation: "link_order", orderId: order.id });
    const approved = await changeOrder(db, manager, order.id, { next: "APPROVED", revision: order.revision });
    await assignProducer(db, manager, { pilot: builder.pilot, pool: "Assembly pool", order: order.id, revision: approved.revision, quantity: 2 });
    const assigned = (await board(db, builder)).orders.find(row => row.id === order.id);
    const partlyFinished = await changeOrder(db, builder, order.id, { next: "finish-0", revision: assigned.revision });
    await changeOrder(db, manager, order.id, { next: "CANCELLED", revision: partlyFinished.revision });
    const detail = await responseJson(admin(context.path));
    assert.equal(detail.tasks[0].status, "cancelled");
    assert.equal(detail.tasks[0].completedQuantity, 2);
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const proposals = await responseJson(admin(context.path + "/proposals"));
    assert.equal(proposals.items[0].facts.quantity, 4);
    assert.ok(proposals.items[0].blockers.some(blocker => blocker.code === "manual_planning"));
    const pending = await receiptDetails(db, manager, order.id, null);
    await recordReceipt(db, manager, order.id, receiptInput(pending.revision, 101, 2));
    await context.post("/proposals", { operation: "generate", planRevision: null });
    assert.equal((await responseJson(admin(context.path + "/proposals"))).items[0].facts.quantity, 2);
});

function receiptInput(revision, typeId, quantity, changes = {}) {
    return { requestId: crypto.randomUUID(), revision, classification: "credit", typeId,
        received: quantity, accepted: quantity, reason: "Matched the physical delivery record", location: "HQ", ...changes };
}

test("prospective receipt conserves stock across split production, competing receipts, cancellation and corrections", async t => {
    const db = await rifterFixture(t);
    const order = await createOrder(db, member, { ...request, id: crypto.randomUUID(), item: "Rifter", quantity: 10 });
    const get = () => receiptDetails(db, member, order.id, null);
    const put = input => recordReceipt(db, manager, order.id, input);
    const count = () => db.prepare("SELECT quantity FROM stock WHERE item='Rifter' AND corporation=?")
        .bind(manager.corporation).first()?.quantity ?? 0;
    await assert.rejects(recordReceipt(db, member, order.id, receiptInput(order.revision, 587, 1)), { status: 403 });
    await assert.rejects(recordReceipt(db, { ...manager, corporation: 99 }, order.id, receiptInput(order.revision, 587, 1)), { status: 404 });
    await assert.rejects(put(receiptInput(order.revision, 587, 1)), { status: 409 });
    await changeOrder(db, manager, order.id, { next: "APPROVED", revision: order.revision });
    db.prepare("UPDATE orders SET status='BATCHES',batches=? WHERE id=?").bind(JSON.stringify([
        { pilot: member.pilot, name: member.name, quantity: 6, done: true },
        { pilot: builder.pilot, name: builder.name, quantity: 4, done: false }
    ]), order.id).run();
    const partial = await get();
    assert.equal(partial.produced, 6);
    assert.equal(count(), 0);
    await assert.rejects(put(receiptInput(partial.revision, 587, 7)), { status: 409 });
    const first = receiptInput(partial.revision, 587, 6);
    const attempts = await Promise.allSettled([put(first), put(receiptInput(partial.revision, 587, 6))]);
    assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(attempts[1].reason.status, 409);
    assert.equal(count(), 6);
    assert.deepEqual(await put(first), attempts[0].value);
    await assert.rejects(put({ ...first, accepted: 5 }), { status: 409 });
    const beforeCorrection = await get();
    await put(receiptInput(beforeCorrection.revision, 587, 1, { classification: "correction", corrects: attempts[0].value.id }));
    assert.equal(count(), 5);
    const next = await get();
    await changeOrder(db, manager, order.id, { next: "CANCELLED", revision: next.revision });
    const cancelled = await get();
    assert.equal(cancelled.produced, 6);
    assert.equal(cancelled.outstanding, 5);
    const final = await put(receiptInput(cancelled.revision, 587, 1));
    assert.equal((await get()).produced, 6);
    assert.equal(count(), 6);
    const admin = await projectApi(db, manager, true);
    const downstream = await approvedAllocProject(admin, { name: "Rifter reservation", resources: [{ typeId: 587, quantity: 1 }] });
    const hold = await downstream.allocation("reserve", { items: [inventoryLine(587, 1)] });
    await assert.rejects(put(receiptInput((await get()).revision, 587, 1, { classification: "correction", corrects: final.id })), { status: 409 });
    await downstream.allocation("release", { allocationId: hold.allocations[0].id });
    await stockLevel(db, manager, { item: "Rifter", previous: 6, quantity: 5, reason: "Confirmed stock issue" });
    await stockLevel(db, manager, { item: "Rifter", previous: 5, quantity: 6, reason: "Separate stock intake" });
    await assert.rejects(put(receiptInput((await get()).revision, 587, 1, { classification: "correction", corrects: final.id })), { status: 409 });
    assert.equal((await get()).receipts.length, 3);
    assert.equal(count(), 6);
});

test("0017 upgrade retains historical stock and permits only bounded adjustment attribution", async t => {
    const db = await productionFixture(t, 17);
    const orders = [];
    for (let index = 0; index < 3; index++) {
        const row = await createOrder(db, manager, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4 });
        db.prepare("UPDATE orders SET status='COMPLETE' WHERE id=?").bind(row.id).run();
        orders.push(row);
    }
    await stockLevel(db, manager, { item: "Assembly", previous: 0, quantity: 8, reason: "Verified combined delivery" });
    db.migrate();
    assert.equal(db.prepare("SELECT count(*) AS total FROM order_receipts").bind().first().total, 0);
    await assert.rejects(recordReceipt(db, manager, orders[0].id, receiptInput(orders[0].revision, 101, 4)), { status: 409 });
    const reconcile = order => recordReceipt(db, manager, order.id,
        receiptInput(order.revision, 101, 4, { classification: "reconcile", adjustmentSequence: 1 }));
    const results = await Promise.allSettled(orders.map(reconcile));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 2);
    assert.equal(results[2].reason.status, 409);
    assert.equal(db.prepare("SELECT quantity FROM stock WHERE item='Assembly'").bind().first().quantity, 8);
    assert.equal(db.prepare("SELECT count(*) AS total FROM stock_adjustment_history").bind().first().total, 1);
});

const categoryFields = {
    Mining: { System: "System", "Belt or moon": "Belt" },
    Refining: { Refinery: "Yard", "Ore feedstock": "Ore", "Ore received (units)": "6" },
    PI: { System: "System", Planet: "Planet", "Customs office": "Office", "Receiving pilot": member.name },
    Hauling: { "Cargo volume (m³)": "20" }
};

test("all order categories distinguish creation of stock from transport and refining reconciliation", async t => {
    const db = await productionFixture(t);
    const count = item => db.prepare("SELECT quantity FROM stock WHERE item=?").bind(item).first()?.quantity ?? 0;
    let stock = 0;
    for (const kind of Object.values(orderKinds)) {
        const order = await createOrder(db, member, { ...request, id: crypto.randomUUID(), item: "Assembly", quantity: 4,
            plan: { kind, fields: categoryFields[kind] } });
        let revision = order.revision;
        const steps = ["APPROVED", ...(["PI", "Hauling"].includes(kind) ? [] : ["PRODUCTION"]), "READY", "TRANSIT", "DELIVERED", "COMPLETE"];
        for (const next of steps) {
            await changeOrder(db, manager, order.id, { next, revision: revision++, outcome: "Logged actual delivery" });
            if (kind !== "Hauling" || next !== "TRANSIT") continue;
            const input = { quantity: 2, revision, requestId: crypto.randomUUID() };
            await assert.rejects(reportPartialDelivery(db, member, order.id, input), { status: 403 });
            const delivery = await reportPartialDelivery(db, manager, order.id, input);
            assert.deepEqual(await reportPartialDelivery(db, manager, order.id, input), delivery);
            const partial = await receiptDetails(db, member, order.id, null);
            assert.equal(partial.delivered, 2);
            assert.equal(partial.inTransit, 2);
            await recordReceipt(db, manager, order.id, receiptInput(delivery.revision, 101, 2, { classification: "custody" }));
            revision = delivery.revision + 1;
        }
        assert.equal(count("Assembly"), stock);
        const report = await receiptDetails(db, manager, order.id, null);
        assert.equal(report.fulfilled, kind === "Hauling" ? 2 : 0);
        if (kind === "Hauling" || kind === "Refining") {
            await assert.rejects(recordReceipt(db, manager, order.id, receiptInput(revision, 101, 4)), { status: 409 });
            if (kind === "Hauling") {
                await recordReceipt(db, manager, order.id, receiptInput(revision, 101, 2, { classification: "custody" }));
                assert.equal((await receiptDetails(db, manager, order.id, null)).fulfilled, 4);
            } else {
                await stockLevel(db, manager, { item: "Mineral", previous: 0, quantity: 2, reason: "Logged refining yields" });
                const adjustment = db.prepare("SELECT sequence FROM stock_adjustment_history WHERE item='Mineral'").bind().first().sequence;
                await recordReceipt(db, manager, order.id, receiptInput(revision, 106, 2, { classification: "reconcile", adjustmentSequence: adjustment }));
                assert.equal(count("Mineral"), 2);
            }
        } else {
            await recordReceipt(db, manager, order.id, receiptInput(revision, 101, 4));
            stock += 4;
        }
        assert.equal(count("Assembly"), stock);
    }
});

test("pinned SDE Rifter custody supplies the approved Wolf job without double allocation or settlement", async t => {
    const db = await rifterFixture(t, true, process.env.WINTERCORE_TEST_IMPORTED_SDE);
    const admin = await projectApi(db, manager, true);
    const facility = await saveFacility(db, manager, facilityInput);
    const pool = "Rifter and Wolf assembly";
    const skills = { Industry: 5, "Advanced Small Ship Construction": 1, "Minmatar Starship Engineering": 1, "Mechanical Engineering": 1 };
    await createPool(db, manager, { name: pool, requirements: skills });
    await availableProducer(db, builder, skills);
    const startProject = async (typeId, quantity, name, overrides = []) => {
        const context = await approvedAllocProject(admin, { name, due: request.due,
            plan: { typeId, quantity, overrides, advanced: { facilityIds: { manufacturing: facility.id }, pools: { manufacturing: pool } } } },
        post => post("/tasks/import", {}), true, "250");
        const detail = await responseJson(admin(context.path));
        const task = detail.tasks.find(row => row.typeId === typeId);
        const job = detail.plan.snapshot.jobs.find(row => row.id === task.sourceJob);
        return { ...context, task, job };
    };
    const prepare = async (context, blueprintType, alreadyStocked = []) => {
        const copy = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: blueprintType, remainingRuns: context.job.runs, me: 0, te: 0 });
        for (const material of context.job.materials.filter(row => !alreadyStocked.includes(row.typeId))) {
            await stockLevel(db, manager, { item: material.name, previous: 0, quantity: material.quantity });
        }
        const holdings = await context.allocation("reserve", { items: [
            ...context.job.materials.map(row => ({ ...inventoryLine(row.typeId, row.quantity), taskId: context.task.id })),
            { kind: "copy", blueprintId: copy.id, quantity: context.job.runs, taskId: context.task.id, purpose: "Approved blueprint runs" }
        ] });
        await context.post("/proposals", { operation: "generate", planRevision: 1 });
        const proposal = async () => (await responseJson(admin(context.path + "/proposals"))).items.find(row => row.task_id === context.task.id);
        const draft = await proposal();
        assert.equal(draft.readiness, "ready_for_review", JSON.stringify(draft.blockers));
        await context.post("/proposals/" + draft.id, { operation: "approve", proposalRevision: draft.revision, budgetReason: "Approved expenditure" });
        const approved = await proposal();
        const converted = await context.post("/proposals/" + draft.id, { operation: "convert", proposalRevision: approved.revision, budgetReason: "Approved expenditure" });
        const id = converted.orderId;
        const order = () => db.prepare("SELECT revision,status FROM orders WHERE corporation=? AND id=?").bind(manager.corporation,id).first();
        const change = (next, actor = manager) => changeOrder(db, actor, id, { next, revision: order().revision });
        const assign = quantity => assignProducer(db, manager, { pool, order: id, pilot: builder.pilot, quantity, revision: order().revision });
        const receipt = (typeId, quantity) => receiptInput(order().revision,typeId,quantity);
        await change("APPROVED");
        return { id, order, change, assign, receipt, copy, holdings };
    };
    const count = item => db.prepare("SELECT quantity FROM stock WHERE corporation=? AND item=?").bind(manager.corporation,item).first()?.quantity ?? 0;
    const consumedRuns = copy => db.prepare("SELECT consumed_runs FROM corporate_blueprints WHERE corporation=? AND id=?")
        .bind(manager.corporation,copy.id).first().consumed_runs;
    const record = (order, input) => recordReceipt(db, manager, order.id, input);
    const complete = async (context, reference, expected = 200) => {
        const detail = await responseJson(admin(context.path));
        return responseJson(admin(context.path + "/status", { revision: detail.revision, status: "completed",
            completion: { method: "stock", reference } }), expected);
    };
    const rifter = await startProject(587, 2, "Approved Rifter production");
    const upstream = await prepare(rifter, 691);
    await upstream.assign(1);
    await upstream.change("finish-0", builder);
    assert.equal((await receiptDetails(db, member, upstream.id, null)).produced, 1);
    const first = upstream.receipt(587, 1);
    const firstResult = await record(upstream, first);
    assert.equal(count("Rifter"), 1);
    assert.deepEqual(await record(upstream, first), firstResult);
    assert.equal(count("Rifter"), 1);
    await upstream.assign(1);
    await upstream.change("finish-1", builder);
    for (const next of ["TRANSIT", "DELIVERED", "COMPLETE"]) await upstream.change(next);
    await complete(rifter, "Verified inventory", 409);
    assert.equal(consumedRuns(upstream.copy), 2);
    for (const material of rifter.job.materials) assert.equal(count(material.name), 0);
    await record(upstream, upstream.receipt(587, 1));
    assert.equal(count("Rifter"), 2);
    assert.equal(consumedRuns(upstream.copy), 2);
    await complete(rifter, "Verified both Rifter receipts in stock");

    // The scenario supplies other Wolf components from stock so it can exercise the Rifter custody dependency.
    const wolfComponents = db.prepare(`SELECT e.type_id AS typeId FROM sde_catalog c JOIN sde_blueprint_entries e
        ON e.snapshot=c.snapshot WHERE c.id=1 AND e.blueprint_type_id=11372 AND e.activity='manufacturing'
        AND e.kind='materials' ORDER BY e.position`).bind().all().results;
    const wolf = await startProject(11371, 1, "Approved Wolf production",
        wolfComponents.map(({ typeId }) => ({ typeId, strategy: "inventory" })));
    assert.equal(wolf.job.materials.find(line => line.typeId === 587).quantity, 1);
    const downstream = await prepare(wolf, 11372, [587]);
    const competitor = await approvedAllocProject(admin, { name: "Competing Rifter allocation", resources: [{ typeId: 587, quantity: 2 }] });
    await competitor.allocation("reserve", { items: [inventoryLine(587, 2)] }, 409);
    const balance = db.prepare("SELECT available,order_reserved FROM stock_balance WHERE corporation=? AND item='Rifter'")
        .bind(manager.corporation).first();
    assert.deepEqual({ ...balance }, { available: 1, order_reserved: 1 });
    await downstream.assign();
    for (const next of ["READY", "TRANSIT", "DELIVERED", "COMPLETE"]) await downstream.change(next);
    assert.equal(count("Rifter"), 1);
    assert.equal(count("Wolf"), 0);
    assert.equal(consumedRuns(downstream.copy), 1);
    await accountOrder(db, manager, downstream.id, { operation: "actual", revision: downstream.order().revision,
        costs: { Installation: "7.89" }, requestId: crypto.randomUUID() });
    const before = await responseJson(admin(wolf.path));
    assert.equal(before.financial.actualRecorded, "7.89");
    assert.equal(before.financial.openConverted, "0.00");
    assert.equal(before.progress.overall.percent, 0);
    await complete(wolf, "Verified Wolf custody", 409);
    await record(downstream, downstream.receipt(11371, 1));
    assert.equal(count("Wolf"), 1);
    assert.equal(consumedRuns(downstream.copy), 1);
    await complete(wolf, "Verified Wolf custody");
    const after = await responseJson(admin(wolf.path));
    assert.equal(after.progress.overall.percent, 100);
    assert.equal(after.completion.outcome, "fulfilled");
    assert.equal(after.financial.actualRecorded, "7.89");
});

test("approved reaction co-products and resolved discrepancies control project fulfillment", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const yard = await saveFacility(db, manager, facilityInput);
    const pool = "Reaction operation";
    await createPool(db, manager, { name: pool, requirements: { Industry: 3, Reactions: 5 } });
    await availableProducer(db, builder, { Industry: 3, Reactions: 5 });
    const original = await saveBlueprint(db, manager, { ...blueprintRecord, typeId: 204, kind: "original", remainingRuns: null, me: 0, te: 0 });
    const context = await approvedAllocProject(admin, { name: "Co-product custody", due: request.due,
        plan: { typeId: 104, quantity: 5, advanced: { facilityIds: { reaction: yard.id }, pools: { reaction: pool } } } },
    post => post("/tasks/import", {}), true, "500");
    const detail = await responseJson(admin(context.path));
    const task = detail.tasks[0];
    const job = detail.plan.snapshot.jobs[0];
    for (const material of job.materials) await stockLevel(db, manager, { item: material.name, previous: 0, quantity: material.quantity });
    await context.allocation("reserve", { items: [...job.materials.map(row => ({ ...inventoryLine(row.typeId,row.quantity), taskId: task.id })),
        { kind: "original", blueprintId: original.id, quantity: 1, taskId: task.id, purpose: "Reaction formula capacity" }] });
    await context.post("/proposals", { operation: "generate", planRevision: 1 });
    const proposal = async () => (await responseJson(admin(context.path + "/proposals"))).items.find(row => row.task_id === task.id);
    const candidate = await proposal();
    const suffix = "/proposals/" + candidate.id;
    await context.post(suffix, { operation: "edit", proposalRevision: candidate.revision, pool });
    const edited = await proposal();
    assert.equal(edited.readiness, "ready_for_review", JSON.stringify({ blockers: edited.blockers, skills: job.requiredSkills }));
    await context.post(suffix, { operation: "approve", proposalRevision: edited.revision, budgetReason: "Authorized reaction" });
    const { orderId } = await context.post(suffix, { operation: "convert", proposalRevision: (await proposal()).revision, budgetReason: "Authorized reaction" });
    const get = () => receiptDetails(db, manager, orderId, null);
    const change = async next => changeOrder(db, manager, orderId, { next, revision: (await get()).revision });
    await change("APPROVED");
    await assignProducer(db, manager, { pool, order: orderId, pilot: builder.pilot, revision: (await get()).revision });
    for (const next of ["READY", "TRANSIT", "DELIVERED", "COMPLETE"]) await change(next);
    const put = async (typeId, quantity, input) => recordReceipt(db, manager, orderId, receiptInput((await get()).revision, typeId, quantity, input));
    const primary = await put(104, 5, { accepted: 4 });
    await assert.rejects(put(104, 1), { status: 409 });
    assert.equal((await get()).disputed, 1);
    assert.deepEqual((await get()).discrepancies, { rejected: 1 });
    await put(104, 0, { classification: "resolution", corrects: primary.id, reason: "Rejected unit returned to the producer" });
    assert.equal((await get()).disputed, 0);
    await put(104, 1);
    assert.equal((await responseJson(admin(context.path))).tasks[0].progressStatus, "awaiting_receipt");
    await assert.rejects(put(108, 4), { status: 409 });
    const disputed = await put(108, 1, { classification: "dispute", discrepancy: "excess", reason: "Unexpected product held for review" });
    assert.deepEqual((await get()).discrepancies, { excess: 1 });
    await put(108, 3);
    assert.equal((await responseJson(admin(context.path))).tasks[0].progressStatus, "awaiting_receipt");
    await put(108, 0, { classification: "resolution", corrects: disputed.id, reason: "Excess output returned without credit" });
    assert.equal((await responseJson(admin(context.path))).tasks[0].status, "completed");
    assert.equal(db.prepare("SELECT quantity FROM stock WHERE item=?").bind(job.outputs.find(row => row.typeId === 108).name).first().quantity, 3);
});

test("manual categories generate proposals and production proposals require approved jobs to convert", async t => {
    const db = await productionFixture(t);
    const admin = await projectApi(db, manager, true);
    const context = await approvedAllocProject(admin, { name: "All manual categories", due: request.due }, async post => {
        for (const category of Object.keys(orderKinds)) {
            await post("/tasks", { category, typeId: 101, title: category, quantity: 4, estimate: "2.00", due: request.due }, 201);
        }
    }, true, "80");
    await context.post("/proposals", { operation: "generate", planRevision: null });
    const initial = await responseJson(admin(context.path + "/proposals"));
    assert.equal(initial.items.length, 7);
    const convertedOrders = [];
    for (const row of initial.items) {
        const kind = orderKinds[row.kind];
        const suffix = "/proposals/" + row.id;
        const post = async (input, expected) => {
            const current = await responseJson(admin(context.path));
            return responseJson(admin(context.path + suffix, { ...input, revision: current.revision }), expected);
        };
        await post({ operation: "edit", proposalRevision: row.revision, pickup: "Yard", destination: "HQ",
            fields: categoryFields[kind] ?? {} });
        const edited = await responseJson(admin(context.path + suffix));
        if (["Manufacturing", "Reaction"].includes(kind)) {
            assert.equal(edited.readiness, "blocked");
            assert.ok(edited.blockers.some(blocker => blocker.code === "manual_planning"));
            await post({ operation: "approve", proposalRevision: edited.revision }, 409);
            continue;
        }
        assert.equal(edited.readiness, "ready_for_review");
        await post({ operation: "approve", proposalRevision: edited.revision, budgetReason: "Reviewed all category commitments" });
        const approved = await responseJson(admin(context.path + suffix));
        const converted = await post({ operation: "convert", proposalRevision: approved.revision, budgetReason: "Authorized this manual order" });
        const order = (await board(db, manager)).orders.find(order => order.id === converted.orderId);
        assert.equal(order.plan.kind,kind);
        assert.deepEqual(order.plan.fields,categoryFields[kind] ?? {});
        convertedOrders.push(order);
    }
    for (const order of convertedOrders) {
        const cancelled = await changeOrder(db, manager, order.id, { next: "CANCELLED", revision: order.revision });
        assert.equal(cancelled.status,"CANCELLED");
        assert.equal((await receiptDetails(db,manager,order.id,null)).accepted,0);
    }
});

test("bounded board pages and replay conserve active membership during concurrent mutations", async t => {
    const db = database(t, 18);
    const first = await createOrder(db, manager, { ...request, id: "00000000-0000-4000-8000-000000000010" });
    const insert = db.prepare(`INSERT INTO orders(corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history)
        VALUES(?,?,?,1,'HQ','Yard',?,'',?,'Member',?,'[]')`);
    for (let n = 11; n < 91; n++) {
        insert.bind(member.corporation, "00000000-0000-4000-8000-" + String(n).padStart(12,"0"), "Order "+n, request.due, member.pilot,"REQUESTED").run();
    }
    db.migrate();
    const { synchronizedBoard } = await import("../src/board-sync.js");
    const get = (params = {}, viewer = member) => synchronizedBoard(db, viewer, new URLSearchParams(params));
    const page = await get();
    assert.equal(page.orders.length,40);
    assert.ok(page.orders.every(order => !("history" in order) && !("actual" in order)));
    const inserted = await createOrder(db, manager, { ...request, id: "00000000-0000-4000-8000-000000000005" });
    await changeOrder(db, manager, first.id, { revision: first.revision, next: "CANCELLED" });
    const second = await get({cursor:page.next});
    assert.equal(second.orders.length,40);
    assert.ok(second.orders.every(order => !page.orders.some(previous => previous.id === order.id)));
    const params = {mode:"delta", cursor:page.cursor};
    const delta = await get(params);
    assert.deepEqual(await get(params), delta);
    assert.equal(delta.changes.find(row => row.id === first.id).order,null);
    assert.equal(delta.changes.find(row => row.id === inserted.id).order.status,"REQUESTED");
    await assert.rejects(get(params,{...member,corporation:9}),{status:403});
    assert.equal((await get(params,{...member,manager:true})).reset,true);
    await assert.rejects(get({mode:"delta",cursor:"!"}),{status:400});
    assert.deepEqual((await get({mode:"history"})).orders.map(order => order.id),[first.id]);
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2050)
        INSERT INTO orders(corporation,id,item,quantity,pickup,destination,due,notes,requester,requestedBy,status,history)
        SELECT ?,printf('00000000-0000-4000-9000-%012d',n),'Old order',1,'HQ','Yard',?,'',?,'Member','COMPLETE','[]' FROM seq`)
        .bind(member.corporation,request.due,member.pilot).run();
    assert.equal((await get(params)).reset,true);
    assert.equal(db.prepare("SELECT count(*) AS count FROM board_sync_changes").bind().first().count,2048);
    assert.equal((await get({mode:"history"})).orders.length,40);
});

test("board details bound activity and recheck financial authorization without an order change", async t => {
    const db = database(t);
    const { synchronizedBoard, synchronizedOrder } = await import("../src/board-sync.js");
    const row = await createOrder(db, manager, { ...request, plan: { kind: "Manufacturing", estimate: { Materials: "12.50" } } });
    const events = Array.from({length:115},(_, n) => ({ at:request.due,name:manager.name,label:"Entry "+n }));
    db.prepare("UPDATE orders SET history=? WHERE id=?").bind(JSON.stringify(events),row.id).run();
    const recent = await synchronizedOrder(db, manager,row.id,new URLSearchParams());
    assert.equal(recent.order.history.length,50);
    assert.equal(recent.before,65);
    const earlier = await synchronizedOrder(db, manager,row.id,new URLSearchParams({before:recent.before}));
    assert.equal(earlier.order.history[0].label,"Entry 15");
    assert.equal(earlier.order.history.at(-1).label,"Entry 64");
    const limited = await synchronizedOrder(db, member,row.id,new URLSearchParams());
    assert.equal(limited.order.plan.estimate,null);
    assert.equal(limited.order.canViewFinances,false);
    const boardPage = await synchronizedBoard(db, manager,new URLSearchParams());
    assert.equal(boardPage.orders[0].plan.estimate,undefined);
    await assert.rejects(synchronizedOrder(db,{...manager,corporation:9},row.id,new URLSearchParams()),{status:404});
});

test("receipt revisions enter the board feed while project manager changes are checked on detail reads", async t => {
    const db = await rifterFixture(t);
    const { synchronizedBoard, synchronizedOrder } = await import("../src/board-sync.js");
    const admin = await projectApi(db,manager,true);
    const existing = await createOrder(db,manager,{...request,id:crypto.randomUUID(),item:"Rifter",quantity:1,
        plan:{kind:"Manufacturing",estimate:{Materials:"300"}}});
    let taskId;
    const project = await approvedAllocProject(admin,{name:"Scoped details"}, async post => {
        taskId=(await post("/tasks",{title:"Build",typeId:587,category:"manufacturing",quantity:1},201)).taskId;
    });
    await project.post("/tasks/"+taskId,{operation:"link_order",orderId:existing.id});
    const read = () => synchronizedOrder(db,member,existing.id,new URLSearchParams());
    assert.equal((await read()).order.plan.estimate,null);
    db.prepare("UPDATE corporate_projects SET manager=? WHERE id=?").bind(member.pilot,project.path.slice(1)).run();
    const granted = await read();
    assert.equal(granted.order.plan.estimate.Materials,"300");
    db.prepare("UPDATE corporate_projects SET manager=? WHERE id=?").bind(manager.pilot,project.path.slice(1)).run();
    assert.equal((await read()).order.plan.estimate,null);
    assert.equal((await read()).order.revision,granted.order.revision);
    let current = existing;
    for (const next of ["APPROVED","PRODUCTION","READY"]) current=await changeOrder(db,manager,current.id,{revision:current.revision,next});
    const baseline = await synchronizedBoard(db, member,new URLSearchParams());
    await recordReceipt(db,manager,current.id,receiptInput(current.revision,587,1));
    const delta = await synchronizedBoard(db,member,new URLSearchParams({mode:"delta",cursor:baseline.cursor}));
    assert.equal(delta.changes[0].order.revision,current.revision+1);
    assert.equal(delta.changes[0].order.history,undefined);
    assert.match((await read()).order.history.at(-1).label,/receipt/i);
});
