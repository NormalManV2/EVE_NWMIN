import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const example = "wrangler.staging.example.jsonc";
const configPath = resolve(process.argv[2] ?? example);
const production = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const staging = JSON.parse(readFileSync(configPath, "utf8"));
const template = configPath === resolve(example);
const [database] = staging.d1_databases ?? [];
const databaseId = database?.database_id ?? "";
const origin = staging.vars?.PUBLIC_ORIGIN ?? "";
const expectedOrigin = /^https:\/\/evenwmin-workspace-staging\.[a-z\d-]+\.workers\.dev$/;
const customHost = "workspace-nwmin.normalplugins.com";
const routes = staging.routes ?? [];
const [route] = Array.isArray(routes) ? routes : [];
const workersDev = staging.workers_dev === true && Array.isArray(routes) && routes.length === 0 &&
    (template || expectedOrigin.test(origin));
const customDomain = !template && staging.workers_dev === false && origin === `https://${customHost}` &&
    Array.isArray(routes) && routes.length === 1 && route?.pattern === customHost &&
    route.custom_domain === true && Object.keys(route).length === 2;
const productionDatabase = production.d1_databases.some(entry => entry.database_id?.toLowerCase() === databaseId.toLowerCase() ||
    entry.database_name === database?.database_name);

if (staging.name !== "evenwmin-workspace-staging" || staging.main !== "src/worker.js" || !(workersDev || customDomain) ||
    staging.vars?.WORKSPACE_ENV !== "staging" || origin === production.vars.PUBLIC_ORIGIN ||
    staging.d1_databases?.length !== 1 || database.binding !== "DB" || database.database_name !== "evenwmin-staging" ||
    productionDatabase || staging.route || staging.env || staging.account_id ||
    (!template && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(databaseId))) {
    throw new Error("Use the isolated staging Worker, an approved staging origin, and a separate D1 database.");
}

const result = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--config", configPath],
    { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
