import { Problem } from "./http.js";

const reads = new Set([
    "/auth/login",
    "/auth/callback",
    "/api/command-center",
    "/api/board/v2",
    "/api/items",
    "/api/blueprints",
    "/api/blueprint-inventory",
    "/api/production-facilities",
    "/api/industry-reference"
]);

const orderDetail = /^\/api\/board\/v2\/orders\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const blueprintDetail = /^\/api\/blueprints\/\d+(?:\/availability)?$/;

export function webBetaEnabled(env) {
    if (env.WEB_BETA_MODE === undefined || env.WEB_BETA_MODE === "false") return false;
    if (env.WEB_BETA_MODE === "true") return true;
    throw new Problem(503, "The web beta configuration is invalid.");
}

export function webBetaAllows(method, pathname) {
    if (method === "GET") return reads.has(pathname) || orderDetail.test(pathname) || blueprintDetail.test(pathname);
    // Planning calculates a response from stored data. Logout only expires the requesting session.
    return method === "POST" && (pathname === "/api/production-plan" || pathname === "/api/logout");
}
