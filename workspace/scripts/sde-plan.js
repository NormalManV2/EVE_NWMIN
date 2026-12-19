import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { catalogData } from "./import-sde.js";
import { blueprintTables } from "./sde-blueprints.js";

export const tables = {
    sde_types: ["type_id name name_key group_id market_group_id published", 1, 3],
    sde_blueprints: ["type_id max_production_limit", 1, 1],
    sde_blueprint_activities: ["blueprint_type_id activity duration_seconds", 2, 1],
    sde_blueprint_entries: ["blueprint_type_id activity kind position type_id amount probability", 4, 2]
};
export const sha = value => createHash("sha256").update(value).digest("hex");
export const json = value => JSON.stringify(value);
export const sql = value => typeof value === "string" ? "'" + value.replaceAll("'", "''") + "'" : value ?? "NULL";
export const columns = table => tables[table][0].split(" ");
export const rowKey = (table, row) => json(row.slice(0, tables[table][1]));
export const countsSql = snapshot => Object.keys(tables).map(table =>
    `(SELECT count(*) FROM ${table} WHERE snapshot = ${sql(snapshot)}) AS ${table}`).join(", ");
const hashFile = async path => {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    return digest.digest("hex");
};
const lines = path => createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
const pinned = {
    release: "20261215T110706Z", build: 3844434,
    types: "d9f2d36b5458c1831643174c729fe4b02ee55168dd74d95f86d6730733c9daf7",
    blueprints: "eeb235bd28f1de9a91a66fe82a2910d5ba272d9b7a8860d45a319f2fa78b90bd"
};

export function validateTarget(target) {
    if (!target || !["local", "staging", "production"].includes(target.environment) ||
        typeof target.database !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(target.database) ||
        (target.environment === "local" ? target.account !== undefined :
            !/^[0-9a-f]{32}$/.test(target.account ?? "") ||
            !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(target.database))) {
        throw new Error("Invalid import target.");
    }
    return target;
}

function checkReferences(rows, blueprints, reviewedSource) {
    const ids = new Map(rows.map(([id, , , , published]) => [id, published]));
    const exceptions = [];
    for (const [id, , activities] of blueprints) {
        if (!ids.has(id)) throw new Error(`Blueprint ${id} is missing from the type catalog.`);
        for (const [activity, , entries] of activities) {
            for (const [kind, position, type] of entries) {
                if (ids.has(type)) continue;
                if (!reviewedSource || ids.get(id)) throw new Error(`Blueprint ${id} references missing type ${type}.`);
                exceptions.push({ blueprint: id, activity, kind, position, type });
            }
        }
    }
    return exceptions;
}

export async function planImport({ directory, target, build, release, typeFile, blueprintFile, batchRows = 4000 }) {
    validateTarget(target);
    if (!Number.isInteger(batchRows) || batchRows < 1 || batchRows > 5000) throw new Error("Invalid batch row limit.");
    const source = { types: await hashFile(typeFile), blueprints: await hashFile(blueprintFile) };
    const reviewedSource = source.types === pinned.types && source.blueprints === pinned.blueprints;
    if (reviewedSource !== (release === pinned.release && build === pinned.build) ||
        (release === pinned.release && build !== pinned.build)) {
        throw new Error("The pinned SDE release, build and source checksums must match.");
    }
    const { rows, blueprints, snapshot } = await catalogData(lines(typeFile), build, {
        release, get lines() { return lines(blueprintFile); }
    });
    if (source.types !== await hashFile(typeFile) || source.blueprints !== await hashFile(blueprintFile)) {
        throw new Error("SDE source changed during planning.");
    }
    const referenceExceptions = checkReferences(rows, blueprints, reviewedSource);
    const groups = [
        ["sde_types", rows.map(([id, name, group, market, published]) =>
            [id, name, name.toLowerCase(), group, market, published])],
        ...blueprintTables(blueprints).map(([table, , records]) => [table, records])
    ];
    const manifest = { version: 1, target, release, build, snapshot, source, referenceExceptions, counts: {}, batches: [] };
    await mkdir(directory);
    for (const [table, records] of groups) {
        manifest.counts[table] = records.length;
        for (let start = 0; start < records.length;) {
            let end = Math.min(start + batchRows, records.length);
            while (end < records.length && records[end - 1][0] === records[end][0]) end++;
            const data = json(records.slice(start, end));
            const id = manifest.batches.length + 1;
            const count = end - start;
            manifest.batches.push({
                id, table, first: records[start][0], last: records[end - 1][0], count,
                sha256: sha(data), estimate: {
                    writes: count * tables[table][2],
                    reads: count * 8 + 500,
                    bytes: Buffer.byteLength(data) * 4 + count * 200
                }
            });
            await writeFile(join(directory, `batch-${id}.json`), data, { flag: "wx" });
            start = end;
        }
    }
    const checksum = sha(json(manifest));
    await writeFile(join(directory, "manifest.json"), json({ manifest, checksum }) + "\n", { flag: "wx" });
    return describePlan(manifest, checksum);
}

export function describePlan(manifest, checksum) {
    const { target, release, build, snapshot, source, counts, batches } = manifest;
    const estimate = { writes: 0, reads: 0, bytes: 0 };
    for (const batch of batches) {
        for (const key of Object.keys(estimate)) estimate[key] += batch.estimate[key];
    }
    return { target, release, build, snapshot, source, counts, checksum, batches: batches.length,
        referenceExceptions: manifest.referenceExceptions, estimate };
}

export async function loadPlan(directory) {
    const { manifest, checksum } = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    if (manifest?.version !== 1 || checksum !== sha(json(manifest))) throw new Error("Import manifest checksum mismatch.");
    validateTarget(manifest.target);
    return { manifest, checksum };
}

export async function batchRows(directory, batch) {
    const data = await readFile(join(directory, `batch-${batch.id}.json`), "utf8");
    if (sha(data) !== batch.sha256) throw new Error(`Batch ${batch.id} checksum mismatch.`);
    return JSON.parse(data);
}

export function insertBatch(manifest, table, rows) {
    const columnNames = columns(table).join(", ");
    const build = table === "sde_types" ? ", build" : "";
    const values = rows.map(row => {
        const prefix = table === "sde_types" ? [manifest.snapshot, manifest.build] : [manifest.snapshot];
        return "(" + [...prefix, ...row].map(sql).join(",") + ")";
    });
    const statements = [];
    const chunk = table === "sde_types" ? 40 : 300;
    for (let start = 0; start < values.length; start += chunk) {
        const statement = `INSERT INTO ${table} (snapshot${build}, ${columnNames})
SELECT * FROM (VALUES ${values.slice(start, start + chunk).join(",\n")})
WHERE NOT EXISTS (SELECT 1 FROM sde_catalog WHERE id = 1 AND snapshot = ${sql(manifest.snapshot)})
ON CONFLICT DO NOTHING;`;
        if (Buffer.byteLength(statement) >= 100000) throw new Error("Batch statement exceeds D1 SQL length.");
        statements.push(statement);
    }
    return statements.join("\n");
}
