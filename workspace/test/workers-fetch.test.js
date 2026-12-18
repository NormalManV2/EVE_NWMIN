import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// Use the same pinned Miniflare/workerd distribution as Wrangler.
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler/package.json"))("miniflare");
const [production, staging] = await Promise.all(["wrangler.jsonc", "wrangler.staging.example.jsonc"]
    .map(async file => JSON.parse(await readFile(new URL("../" + file, import.meta.url), "utf8"))));
const root = new URL("../src/", import.meta.url);
const modules = await Promise.all(["esi-request.js", "http.js"].map(async name => {
    const url = new URL(name, root);
    return { type: "ESModule", path: fileURLToPath(url), contents: await readFile(url, "utf8") };
}));
const entry = `
    import { identityJson } from "./esi-request.js";
    export default {
        async fetch(request, env) {
            const route = new URL(request.url);
            const url = env.FIXTURE_ORIGIN + route.pathname;
            const options = { method: "POST", headers: { Authorization: "Basic synthetic-fixture" } };
            if (route.searchParams.has("raw")) {
                try {
                    const response = await fetch(url, {
                        ...options, redirect: "error", signal: AbortSignal.timeout(8000)
                    });
                    await response.body?.cancel();
                    return Response.json({ upstreamStatus: response.status });
                } catch (error) {
                    return Response.json({ name: error.name, message: error.message });
                }
            }
            try {
                const result = await identityJson(url, options, "Fixture identity unavailable.", 401);
                return Response.json(result);
            } catch (error) {
                return Response.json({ status: error.status, message: error.message }, { status: error.status });
            }
        }
    };
`;

async function listen(t, listener) {
    const server = createServer(listener);
    server.listen(0, "127.0.0.1");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    });
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t, { compatibility_date, compatibility_flags }) {
    const destination = [];
    const upstream = [];
    const target = await listen(t, (request, response) => {
        destination.push(request.url);
        response.writeHead(200).end();
    });
    const origin = await listen(t, (request, response) => {
        upstream.push({ path: request.url, authorization: request.headers.authorization });
        if (request.url === "/slow") return;
        if (request.url === "/disconnect") return request.socket.destroy();
        if (request.url === "/no-location") return response.writeHead(302).end();
        const status = Number(request.url.slice(1)) || 200;
        const headers = [301, 302, 303, 307, 308].includes(status) ? { Location: target + "/target" } : {};
        response.writeHead(status, headers).end('{"fixture":true}');
    });
    const runtime = new Miniflare(convertV4MiniflareOptions({
        compatibilityDate: compatibility_date,
        compatibilityFlags: compatibility_flags,
        bindings: { FIXTURE_ORIGIN: origin },
        modulesRoot: fileURLToPath(root),
        modules: [{ type: "ESModule", path: fileURLToPath(new URL("fetch-regression-worker.js", root)), contents: entry },
            ...modules]
    }));
    t.after(() => runtime.dispose());
    return { destination, upstream, request: path => runtime.dispatchFetch("http://localhost" + path) };
}

test("pre-fix Workers date rejects redirect error before sending an identity request", async t => {
    const f = await fixture(t, { compatibility_date: "2026-06-01", compatibility_flags: [] });
    const raw = await (await f.request("/200?raw")).json();
    assert.equal(raw.name, "TypeError");
    assert.match(raw.message, /fetch_redirect_error/);
    const response = await f.request("/200");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { status: 503, message: "Fixture identity unavailable." });
    assert.deepEqual(f.upstream, []);
});

test("configured Workers reject redirects while processing identity HTTP responses", { timeout: 25000 }, async t => {
    assert.equal(staging.compatibility_date, production.compatibility_date);
    assert.deepEqual(staging.compatibility_flags, production.compatibility_flags);
    assert.ok(production.compatibility_flags.includes("fetch_redirect_error"));
    const f = await fixture(t, production);

    await t.test("successful request reaches and returns JSON from the intended origin", async () => {
        const response = await f.request("/200");
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { fixture: true });
        assert.deepEqual(f.upstream.at(-1), { path: "/200", authorization: "Basic synthetic-fixture" });
    });

    await t.test("upstream errors preserve application status mapping", async () => {
        for (const [upstream, expected] of [[400, 401], [401, 401], [429, 503], [503, 503]]) {
            const response = await f.request("/" + upstream);
            assert.equal(response.status, expected);
            assert.deepEqual(await response.json(), { status: expected, message: "Fixture identity unavailable." });
            assert.equal(f.upstream.at(-1).path, "/" + upstream);
        }
        assert.deepEqual(await (await f.request("/304?raw")).json(), { upstreamStatus: 304 });
    });

    await t.test("redirects fail without sending a request or credentials to the destination", async () => {
        const redirects = ["/301", "/302", "/303", "/307", "/308", "/no-location"];
        const initialCount = f.upstream.length;
        for (const path of redirects) {
            const response = await f.request(path);
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { status: 503, message: "Fixture identity unavailable." });
        }
        assert.deepEqual(f.upstream.slice(initialCount).map(request => request.path), redirects);
        assert.deepEqual(f.destination, []);
    });

    await t.test("a dropped connection returns the controlled transport failure", async () => {
        const response = await f.request("/disconnect");
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { status: 503, message: "Fixture identity unavailable." });
        assert.equal(f.upstream.at(-1).path, "/disconnect");
    });

    await t.test("a non-responding upstream hits the real eight-second timeout", async () => {
        const start = performance.now();
        const response = await f.request("/slow");
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { status: 503, message: "Fixture identity unavailable." });
        assert.equal(f.upstream.at(-1).path, "/slow");
        assert.ok(performance.now() - start >= 7500);
    });
});
