import { synchronizedBoard, synchronizedOrder } from "./board-sync.js";
import { authenticate, beginLogin, clearSession, corporationOf, finishLogin, pairCode, redeem } from "./auth.js";
import { assignProducer, availability, createPool, leaveProgram, program, saveProfile } from "./producers.js";
import { accountOrder, stockLevel } from "./job-planning.js";
import { board, cancellationDetails, changeOrder, createOrder, expenditureHistory, reportPartialDelivery } from "./orders.js";
import { receiptDetails, recordReceipt } from "./order-receipts.js";
import { body, json, Problem } from "./http.js";
import { itemCatalog } from "./item-catalog.js";
import { blueprintRoutes } from "./blueprint-routes.js";
import { calculateProduction, PlanningError } from "./production-planner.js";
import { productionData } from "./production-data.js";
import { advancedProduction } from "./advanced-production.js";
import { facilities, saveFacility } from "./production-facilities.js";
import { referenceStatus, refreshReference } from "./industry-cache.js";
import { refreshMarketQuote } from "./industry-market.js";
import { projectRoutes } from "./project-routes.js";
import { departments, saveDepartment, workload } from "./coordination-departments.js";
import { commandSection } from "./command-center.js";
import { dispatchEligibility } from "./industrial-eligibility.js";
import { webBetaAllows, webBetaEnabled } from "./web-beta.js";

async function route(request, env, preview) {
    const url = new URL(request.url);
    const { origin, pathname } = url;
    const method = request.method;
    if (!preview && env.PUBLIC_ORIGIN !== origin) throw new Problem(403, "Check the workspace URL.");
    if (method === "POST" && request.headers.get("Origin") && request.headers.get("Origin") !== origin) {
        throw new Problem(403, "This request must come from the workspace.");
    }
    const beta = webBetaEnabled(env);
    if (beta && !webBetaAllows(method, pathname)) {
        throw new Problem(403, "This operation is unavailable in the web beta.");
    }
    if (method === "GET" && pathname === "/auth/login") return beginLogin(env);
    if (method === "GET" && pathname === "/auth/callback") return finishLogin(request, env, !beta);
    if (method === "POST" && pathname === "/api/redeem") {
        return json({ token: await redeem(env, (await body(request)).code) });
    }
    const { session, member } = await authenticate(request, env, preview);
    if (method === "GET" && /^\/api\/command-center(?:\/[a-z]+)?$/.test(pathname)) {
        const result = await commandSection(env.DB, member, url);
        return json(pathname === "/api/command-center" && env.WORKSPACE_ENV === "staging" ? { ...result, environment: "staging" } : result);
    }
    if (/^\/api\/projects(?:\/|$)/.test(pathname)) return projectRoutes(request, url, env.DB, member, preview ? null : corporationOf);
    if (method === "GET" && pathname === "/api/coordination/departments") return json(await departments(env.DB, member.corporation));
    if (method === "GET" && pathname === "/api/coordination/workload") return json(await workload(env.DB, member));
    const departmentPath = pathname.match(/^\/api\/coordination\/departments\/([a-z0-9-]+)$/);
    if (method === "POST" && departmentPath) {
        return json(await saveDepartment(env.DB, member, departmentPath[1], await body(request, 8000), preview ? null : corporationOf));
    }
    if (method === "POST" && pathname === "/api/production-plan") {
        const input = await body(request, 65536);
        return json(input.advanced === undefined ? await calculateProduction(productionData(env.DB, member.corporation), input) :
            await advancedProduction(env.DB, member, input));
    }
    if (method === "GET" && pathname === "/api/production-facilities") {
        return json({ items: await facilities(env.DB, member.corporation), manager: member.manager });
    }
    if (method === "POST" && /^\/api\/production-facilities(?:\/[^/]+)?$/.test(pathname)) {
        if (!member.manager) throw new Problem(403, "A workspace manager is required.");
        const id = pathname.split("/")[3];
        return json(await saveFacility(env.DB, member, await body(request, 32768), id), id ? 200 : 201);
    }
    if (method === "GET" && pathname === "/api/industry-reference") return json(await referenceStatus(env.DB));
    if (method === "POST" && pathname === "/api/industry-reference/refresh") return json(await refreshReference(env.DB));
    if (method === "POST" && pathname === "/api/industry-reference/market-quote") {
        const input = await body(request);
        return json(await refreshMarketQuote(env.DB, input.regionId, input.typeId));
    }
    if (/^\/api\/(blueprints|blueprint-inventory)(\/|$)/.test(pathname)) {
        return blueprintRoutes(request, url, env.DB, member, preview ? null : corporationOf);
    }
    if (method === "GET" && pathname === "/api/items") {
        return json(await itemCatalog(env.DB, new URL(request.url).searchParams));
    }
    if (method==="GET" && pathname==="/api/stock") {
        const {results}=await env.DB.prepare("SELECT item,quantity,available,project_reserved AS projectReserved,order_reserved AS orderReserved FROM stock_balance WHERE corporation=? ORDER BY item")
            .bind(member.corporation).all();
        return json(results);
    }
    if (method === "GET" && pathname === "/api/stock/history") {
        const { results } = await env.DB.prepare(`SELECT sequence,item,previous,quantity,actor_name AS actor,reason,at
            FROM stock_adjustment_history WHERE corporation=? ORDER BY sequence DESC LIMIT 50`).bind(member.corporation).all();
        return json(results);
    }
    if (method === "GET" && pathname === "/api/producers") {
        return json({ ...await program(env.DB, member), importEnabled: !preview });
    }
    const dispatch = /^\/api\/producers\/eligibility\/([a-f0-9-]{36})$/.exec(pathname);
    if (method === "GET" && dispatch) return json(await dispatchEligibility(env.DB, member, dispatch[1]));
    if (method === "GET" && pathname === "/auth/producer-skills") {
        if (preview || session.kind !== "browser") throw new Problem(400, "Import skills from the signed-in EVE website.");
        const profile = await env.DB.prepare("SELECT revision FROM producers WHERE corporation=? AND pilot=?")
            .bind(member.corporation, member.pilot).first();
        if (!profile) throw new Problem(403, "Join the producers program first.");
        return beginLogin(env, profile.revision);
    }
    if (method === "GET" && pathname === "/api/board") {
        return json(await board(env.DB, member, new URL(request.url).searchParams.get("version")));
    }
    if (method === "GET" && pathname === "/api/board/v2") {
        return json(await synchronizedBoard(env.DB, member, url.searchParams));
    }
    const detail = /^\/api\/board\/v2\/orders\/([a-f0-9-]{36})$/.exec(pathname);
    if (method === "GET" && detail) return json(await synchronizedOrder(env.DB, member, detail[1], url.searchParams));
    const match = /^\/api\/orders\/([a-f0-9-]{36})$/.exec(pathname);
    const receipts = /^\/api\/orders\/([a-f0-9-]{36})\/receipts$/.exec(pathname);
    if (receipts && method === "GET") {
        const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : null;
        if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw new Problem(400, "Invalid receipt history cursor.");
        return json(await receiptDetails(env.DB, member, receipts[1], before));
    }
    if (receipts && method === "POST") return json(await recordReceipt(env.DB, member, receipts[1], await body(request)));
    const history = /^\/api\/orders\/([a-f0-9-]{36})\/expenditure$/.exec(pathname);
    if (method === "GET" && history) {
        const before = Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before < 1) throw new Problem(400, "Invalid expenditure history cursor.");
        return json(await expenditureHistory(env.DB, member, history[1], before));
    }
    if (method === "GET" && match) return json(await cancellationDetails(env.DB, member, match[1]));
    if (method !== "POST") throw new Problem(404, "Unknown endpoint.");
    const input = await body(request, match ? 262144 : ["/api/producers/profile","/api/orders"].includes(pathname) ? 16384 : 4096);
    if (pathname === "/api/stock") return json(await stockLevel(env.DB,member,input));
    if (pathname === "/api/producers/availability") return json(await availability(env.DB,member,input));
    if (pathname === "/api/producers/profile") return json(await saveProfile(env.DB, member, input));
    if (pathname === "/api/producers/leave") return json(await leaveProgram(env.DB, member));
    if (pathname === "/api/producers/pools") return json(await createPool(env.DB, member, input), 201);
    if (pathname === "/api/producers/assign") return json(await assignProducer(env.DB, member, input, preview ? null : corporationOf));
    if (pathname === "/api/pair") return json({ code: await pairCode(env.DB, session) });
    if (pathname === "/api/logout") {
        await env.DB.prepare("DELETE FROM sessions WHERE digest=?").bind(session.digest).run();
        return json({}, 200, { "Set-Cookie": clearSession(preview) });
    }
    if (pathname === "/api/orders") return json(await createOrder(env.DB, member, input), 201);
    if (match && input.operation === "partial_delivery") return json(await reportPartialDelivery(env.DB, member, match[1], input));
    if (match) return json(input.operation ? await accountOrder(env.DB,member,match[1],input) :
        await changeOrder(env.DB, member, match[1], input, preview ? null : corporationOf));
    throw new Problem(404, "Unknown endpoint.");
}

export async function handle(request, env, preview = false) {
    try {
        return await route(request, env, preview);
    } catch (error) {
        if (error instanceof PlanningError) return json({ complete: false, error: error.message, issues: [error.issue] }, error.status);
        if (/cancellation requires reconciliation|cancellation commitments changed/i.test(error.message)) {
            return json({ error: "Review the current commitments and confirm reconciliation before cancelling." }, 409);
        }
        if (/industrial eligibility changed/i.test(error.message)) {
            return json({ error: "Industrial eligibility changed. Review the current blockers." }, 409);
        }
        if (/blueprint has committed capacity|stock below commitments|legacy reservation exceeds project scope/i.test(error.message)) {
            return json({ error: "This adjustment conflicts with recorded commitments. Reconcile existing allocations first." }, 409);
        }
        const known = error instanceof Problem;
        const status = known ? error.status : 500;
        const message = known ? error.message : "Workspace unavailable. Please try again.";
        if (new URL(request.url).pathname.startsWith("/auth/")) {
            return new Response(message, { status, headers: { "Cache-Control": "no-store",
                "Content-Type": "text/plain; charset=utf-8" } });
        }
        return json({ error: message, ...(known && error.eligibility ? { eligibility: error.eligibility } : {}),
            ...(known && error.allocation ? { allocation: error.allocation } : {}) }, status);
    }
}

export default { fetch: (request, env) => handle(request, env) };
