import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { board, createOrder, changeOrder } from "../src/orders.js";
import { authenticate, browserLogin, workspaceMember } from "../src/auth.js";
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

const origin = "https://workspace.example";
const manager = { pilot: 1, corporation: 98791779, name: "Manager", manager: true };
const member = { pilot: 2, corporation: 98791779, name: "Member", manager: false };
const builder = { ...member, pilot: 3, name: "Builder" };
const request = { id: crypto.randomUUID(), item: "Retriever", quantity: 20, pickup: "Jita",
    destination: "HQ", notes: "", due: "2027-01-01T12:30:00.000Z" };

function database(t, initialVersion = Infinity) {
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    const migrations = new URL("../migrations/", import.meta.url);
    const files = readdirSync(migrations).sort();
    let applied = 0;
    function migrate(version = Infinity) {
        while (applied < files.length && Number(files[applied].slice(0, 4)) <= version) {
            sql.exec(readFileSync(new URL(files[applied], migrations), "utf8"));
            applied++;
        }
    }
    migrate(initialVersion);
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

async function productionFixture(t) {
    const db = database(t);
    db.exec((await catalogSql(planTypes, 103, { release: "20261214T010000Z", lines: planRecipes.map(row => JSON.stringify(row)) })).sql);
    return db;
}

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
    await createPool(db, manager, { name: "Science", requirements: { Reactions: 2 } });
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
    await accountOrder(db, manager, order.id, { revision, operation: "actual", costs: { Materials: "30.33", Installation: "10.00", "Sale proceeds": "500.00" } });
    project = await responseJson(admin(path + "/expenses", { revision: project.revision, category: "administrative", description: "Documentation", amount: "1.55" }));
    const fulfilled = await responseJson(regular(path));
    assert.equal(fulfilled.progress.overall.percent, 100);
    assert.equal(fulfilled.resources.items[0].confirmed, 0);
    assert.equal(fulfilled.financial.actualRecorded, "62.00");
    assert.equal(fulfilled.financial.workOrderRecorded, "40.33");
    assert.equal(fulfilled.financial.remainingBudget, "63.00");
    assert.equal(fulfilled.financial.verifiedWallet, null);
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

async function approvedAllocProject(api, input, setup, activate = true) {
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
    await post("/status", { status: "approved", planRevision: created.planRevision, approvedBudget: "0" });
    if (activate) await post("/status", { status: "active" });
    const payload = (operation, input = {}, requestId = crypto.randomUUID()) => ({ operation, reason: "Allocation test",
        planRevision: created.planRevision, requestId, ...input });
    return { path, post, payload, version: () => revision, allocation: (operation, supply, status) => post("/allocations", payload(operation, supply), status) };
}

const inventoryLine = (typeId, quantity) => ({ kind: "stock", typeId, quantity, purpose: "Approved materials" });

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
    }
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
    const login = await callback(state);
    assert.equal(login.status, 303);
    assert.match(login.headers.getSetCookie().find(value => value.startsWith("session=")), /HttpOnly; SameSite=Lax; Max-Age=28800; Secure/);
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("session=")).split(";")[0];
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
    for (const startingVersion of [4, 6, 9, 12]) {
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
    assert.equal(proposals.items[0].facts.quantity, 2);
    assert.ok(proposals.items[0].blockers.some(blocker => blocker.code === "manual_planning"));
});
