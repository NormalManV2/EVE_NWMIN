import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { board, createOrder, changeOrder } from "../src/orders.js";
import { browserLogin, workspaceMember } from "../src/auth.js";
import worker from "../src/worker.js";
import { assignProducer, availability, createPool, leaveProgram, program, saveProfile } from "../src/producers.js";
import { accountOrder, stockLevel } from "../src/job-planning.js";

const origin = "https://workspace.example";
const manager = { pilot: 1, corporation: 98791779, name: "Manager", manager: true };
const member = { pilot: 2, corporation: 98791779, name: "Member", manager: false };
const builder = { ...member, pilot: 3, name: "Builder" };
const request = { id: crypto.randomUUID(), item: "Retriever", quantity: 20, pickup: "Jita",
    destination: "HQ", notes: "", due: "2027-01-01T12:30:00.000Z" };

function database(t) {
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    const migrations = new URL("../migrations/", import.meta.url);
    for (const name of readdirSync(migrations).sort()) {
        sql.exec(readFileSync(new URL(name, migrations), "utf8"));
    }
    return {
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
    const desktop = await (await api("redeem", {}, pair)).json();
    assert.equal((await api("redeem", {}, pair)).status, 401);
    const headers = { authorization: "Bearer " + desktop.token };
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
    t.mock.method(globalThis, "fetch", async (url, options) => {
        switch (String(url)) {
            case "https://login.eveonline.com/v2/oauth/token": {
                const token = await new SignJWT({ name: manager.name, scp: scopes })
                    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
                    .setSubject("CHARACTER:EVE:" + pilot).setIssuer("https://login.eveonline.com")
                    .setAudience([audience, "EVE Online"]).setExpirationTime("5m").sign(privateKey);
                return Response.json({ access_token: token });
            }
            case "https://login.eveonline.com/oauth/jwks":
                return Response.json({ keys: [key] });
            case "https://esi.evetech.net/characters/1":
                return Response.json({ corporation_id: corporation });
            case "https://esi.evetech.net/characters/1/skills":
                assert.match(options.headers.Authorization, /^Bearer /);
                return Response.json({ skills: [{ skill_id: 3380, active_skill_level: 3, trained_skill_level: 5 },
                    { skill_id: 999, active_skill_level: 5 }, { skill_id: 2403, active_skill_level: 4 }] });
            case "https://esi.evetech.net/universe/groups/268":
                return Response.json({ types: [3380] });
            case "https://esi.evetech.net/universe/groups/270":
            case "https://esi.evetech.net/universe/groups/1218":
                return Response.json({ types: [] });
            case "https://esi.evetech.net/universe/ids":
                assert.deepEqual(JSON.parse(options.body), ["Advanced Planetology"]);
                return Response.json({ inventory_types: [{ id: 2403, name: "Advanced Planetology" }] });
            case "https://esi.evetech.net/universe/names":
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
});
