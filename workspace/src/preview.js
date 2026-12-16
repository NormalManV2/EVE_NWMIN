import { browserLogin } from "./auth.js";
import { handle } from "./worker.js";
import { json } from "./http.js";

// Loaded only by the local development command. Production has no preview login route.
export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (!["localhost", "127.0.0.1"].includes(url.hostname)) return new Response(null, { status: 403 });
        const config = { DB: env.DB, NWMIN_MANAGERS: "101" };
        if (url.pathname === "/api/preview") return json({ preview: true });
        if (url.pathname === "/auth/login") {
            const identity = url.searchParams.has("member")
                ? { pilot: 102, name: "Iris Vale" } : { pilot: 101, name: "Ronan North" };
            return browserLogin(config, { ...identity, corporation: 98791779 }, true);
        }
        return handle(request, config, true);
    }
};
