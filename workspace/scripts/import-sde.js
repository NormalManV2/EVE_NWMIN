import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { blueprintTables, readBlueprints } from "./sde-blueprints.js";

const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const literal = value => "'" + value.replaceAll("'", "''") + "'";
const readLines = path => createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });

export async function catalogData(lines, build, blueprintImport) {
    if (!nonNegativeInteger(build) || build === 0) throw new Error("Enter a positive SDE build number.");
    const release = blueprintImport?.release;
    if (blueprintImport && !/^\d{8}T\d{6}Z$/.test(release ?? "")) throw new Error("Enter the pinned SDE release ID.");

    const types = new Map();
    let lineNumber = 0;
    for await (const line of lines) {
        lineNumber++;
        if (!line.trim()) continue;
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            throw new Error(`Invalid JSON on line ${lineNumber}.`);
        }
        const id = row?.typeID ?? row?._key;
        const name = row?.name?.en?.trim?.();
        const marketGroup = row?.marketGroupID ?? null;
        if (!nonNegativeInteger(id) || !nonNegativeInteger(row?.groupID) ||
            (marketGroup !== null && !nonNegativeInteger(marketGroup)) || typeof row?.published !== "boolean" ||
            !name || name.length > 256 || /[\u0000-\u001f]/.test(name)) {
            throw new Error(`Invalid SDE type on line ${lineNumber}.`);
        }
        if (types.has(id)) throw new Error(`Duplicate SDE type ID ${id} on line ${lineNumber}.`);
        types.set(id, [id, name, row.groupID, marketGroup, Number(row.published)]);
    }
    if (!types.size) throw new Error("The SDE type catalog is empty.");

    const rows = [...types.values()].sort(([a], [b]) => a - b);
    const blueprints = blueprintImport ? await readBlueprints(blueprintImport.lines) : [];
    const hash = createHash("sha256").update(JSON.stringify(rows));
    if (blueprintImport) hash.update(JSON.stringify(blueprints));
    return {
        rows, blueprints,
        snapshot: `${release ? release + ":" : ""}${build}-${hash.digest("hex")}`
    };
}

export async function catalogSql(lines, build, blueprintImport) {
    const { rows, blueprints, snapshot: identity } = await catalogData(lines, build, blueprintImport);
    const release = blueprintImport?.release;
    const snapshot = literal(identity);
    const statements = [];
    // Keep each INSERT under D1's 100 KB statement limit, including escaped UTF-8 names.
    for (let i = 0; i < rows.length; i += 40) {
        const values = rows.slice(i, i + 40).map(([id, name, group, market, published]) =>
            `(${snapshot},${build},${id},${literal(name)},${literal(name.toLowerCase())},${group},${market ?? "NULL"},${published})`);
        statements.push(`INSERT INTO sde_types VALUES\n${values.join(",\n")}\n` +
            "ON CONFLICT(snapshot, type_id) DO NOTHING;");
    }
    const counts = [["sde_types", rows.length]];
    if (blueprintImport) {
        for (const [table, key, data] of blueprintTables(blueprints)) {
            counts.push([table, data.length]);
            for (let i = 0; i < data.length; i += 300) {
                const values = data.slice(i, i + 300).map(row => `(${snapshot},${row.map(value =>
                    typeof value === "string" ? literal(value) : value ?? "NULL").join(",")})`);
                statements.push(`INSERT INTO ${table} VALUES\n${values.join(",\n")}\nON CONFLICT(snapshot, ${key}) DO NOTHING;`);
            }
        }
    }
    const complete = counts.map(([table, count]) =>
        `(SELECT count(*) FROM ${table} WHERE snapshot = ${snapshot}) = ${count}`).join("\nAND ");
    const releaseColumn = blueprintImport ? ", release" : "";
    const releaseValue = blueprintImport ? `, ${literal(release)}` : "";
    const setRelease = blueprintImport ? ", release = excluded.release" : "";
    statements.push(`INSERT INTO sde_catalog (id, build, snapshot${releaseColumn})
SELECT 1, ${build}, ${snapshot}${releaseValue}
WHERE ${complete}
ON CONFLICT(id) DO UPDATE SET build = excluded.build, snapshot = excluded.snapshot${setRelease}
WHERE excluded.build >= sde_catalog.build;`);
    if (blueprintImport) {
        const active = "(SELECT snapshot FROM sde_catalog WHERE release IS NOT NULL)";
        statements.push(`DELETE FROM sde_blueprints WHERE snapshot < ${active};`);
        statements.push(`DELETE FROM sde_types WHERE instr(snapshot, ':') > 0 AND snapshot < ${active};`);
    }
    statements.push("DELETE FROM sde_types WHERE build < (SELECT build FROM sde_catalog WHERE id = 1);");
    return { count: rows.length, blueprintCount: blueprints.length, sql: statements.join("\n") + "\n" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const [build, input, output, blueprintFile, release, ...extra] = process.argv.slice(2);
        if (!/^\d+$/.test(build ?? "") || !input || !output || Boolean(blueprintFile) !== Boolean(release) || extra.length) {
            throw new Error("Usage: node scripts/import-sde.js <build> <types.jsonl> <output.sql> [<blueprints.jsonl> <release>]");
        }
        // Open the blueprint stream after the types file has been consumed.
        const blueprints = blueprintFile && { release, get lines() { return readLines(blueprintFile); } };
        const { count, blueprintCount, sql } = await catalogSql(readLines(input), Number(build), blueprints);
        await writeFile(output, sql, { flag: "wx" });
        const definitions = blueprintCount ? ` and ${blueprintCount} blueprints` : "";
        console.log(`Prepared ${count} types${definitions} for SDE build ${build} in ${output}.`);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
