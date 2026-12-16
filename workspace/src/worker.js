import { authenticate, beginLogin, clearSession, corporationOf, finishLogin, pairCode, redeem } from "./auth.js";
import { assignProducer, availability, createPool, leaveProgram, program, saveProfile } from "./producers.js";
import { accountOrder, stockLevel } from "./job-planning.js";
import { board, changeOrder, createOrder } from "./orders.js";
import { body, json, Problem } from "./http.js";

async function route(request, env, preview) {
    const { origin, pathname } = new URL(request.url);
    const method = request.method;
    if (!preview && env.PUBLIC_ORIGIN !== origin) throw new Problem(403, "Check the workspace URL.");
    if (method === "POST" && request.headers.get("Origin") && request.headers.get("Origin") !== origin) {
        throw new Problem(403, "This request must come from the workspace.");
    }
    if (method === "GET" && pathname === "/auth/login") return beginLogin(env);
    if (method === "GET" && pathname === "/auth/callback") return finishLogin(request, env);
    if (method === "POST" && pathname === "/api/redeem") {
        return json({ token: await redeem(env, (await body(request)).code) });
    }
    const { session, member } = await authenticate(request, env, preview);
    if (method==="GET" && pathname==="/api/stock") {
        const {results}=await env.DB.prepare("SELECT item,quantity,available FROM stock_balance WHERE corporation=? ORDER BY item")
            .bind(member.corporation).all();
        return json(results);
    }
    if (method === "GET" && pathname === "/api/producers") {
        return json({ ...await program(env.DB, member), importEnabled: !preview });
    }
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
    if (method !== "POST") throw new Problem(404, "Unknown endpoint.");
    const input = await body(request, ["/api/producers/profile","/api/orders"].includes(pathname) ? 16384 : 4096);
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
    const match = /^\/api\/orders\/([a-f0-9-]{36})$/.exec(pathname);
    if (match) return json(input.operation ? await accountOrder(env.DB,member,match[1],input) : await changeOrder(env.DB, member, match[1], input));
    throw new Problem(404, "Unknown endpoint.");
}

export async function handle(request, env, preview = false) {
    try {
        return await route(request, env, preview);
    } catch (error) {
        const known = error instanceof Problem;
        const status = known ? error.status : 500;
        const message = known ? error.message : "Workspace unavailable. Please try again.";
        if (new URL(request.url).pathname.startsWith("/auth/")) {
            return new Response(message, { status, headers: { "Cache-Control": "no-store",
                "Content-Type": "text/plain; charset=utf-8" } });
        }
        return json({ error: message }, status);
    }
}

export default { fetch: (request, env) => handle(request, env) };
