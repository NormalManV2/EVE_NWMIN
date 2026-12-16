import { body, json, Problem } from "./http.js";
import { blueprintDetails, blueprintNumber, blueprintPage, blueprintsForProduct, searchBlueprints } from "./blueprints.js";
import { compareBlueprintRuns, listBlueprintInventory, saveBlueprint } from "./blueprint-inventory.js";

export async function blueprintRoutes(request, url, db, member, checkMembership) {
    const { pathname, searchParams: params } = url;
    if (request.method === "GET") {
        if (pathname === "/api/blueprints") {
            const page = blueprintPage(params);
            const product = params.get("productId");
            return json(product === null ? await searchBlueprints(db, page) : await blueprintsForProduct(db,
                blueprintNumber(product, "Product type ID", 0), params.get("activity") ?? "manufacturing", page));
        }
        if (pathname === "/api/blueprint-inventory") {
            return json({ ...await listBlueprintInventory(db, member, {
                ...blueprintPage(params), kind: params.get("kind") ?? "", status: params.get("status") ?? ""
            }), member: { name: member.name, manager: member.manager } });
        }
        const match = /^\/api\/blueprints\/([^/]+)(\/availability)?$/.exec(pathname);
        if (match) {
            const typeId = blueprintNumber(match[1], "Blueprint type ID");
            return json(match[2] ? await compareBlueprintRuns(db, member, typeId, blueprintNumber(params.get("runs"), "Requested runs"),
                params.get("activity") ?? "manufacturing") : await blueprintDetails(db, typeId));
        }
    }
    if (request.method === "POST") {
        const match = /^\/api\/blueprint-inventory(?:\/([^/]+))?$/.exec(pathname);
        if (match) {
            if (!member.manager) throw new Problem(403, "A workspace manager is required.");
            return json(await saveBlueprint(db, member, await body(request, 8192), match[1], checkMembership), match[1] ? 200 : 201);
        }
    }
    throw new Problem(404, "Unknown endpoint.");
}
