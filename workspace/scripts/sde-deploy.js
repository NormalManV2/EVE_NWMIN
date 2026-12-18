import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { batchRows, columns, countsSql, describePlan, insertBatch, json, loadPlan, planImport, rowKey, sha, sql, tables, validateTarget } from "./sde-plan.js";

const workspace = fileURLToPath(new URL("..", import.meta.url));
const invoke = promisify(execFile);
const utc = () => new Date().toISOString();
const amount = value => Number.isSafeInteger(value) && value >= 0;
const checkpoint = directory => join(directory, "checkpoint.json");
const limits = { reads: 5_000_000, writes: 100_000, bytes: 5_000_000_000, databaseBytes: 500_000_000 };

export function checkCapacity(usage, estimate, now = new Date(), marginPercent = 15) {
    const time = Date.parse(usage?.observedAt);
    if (!Number.isFinite(time) || now - time < 0 || now - time > 120_000 ||
        !Number.isInteger(marginPercent) || marginPercent < 10 || marginPercent > 50 ||
        !Object.keys(limits).every(key => amount(usage[key])) ||
        !["reads", "writes", "bytes"].every(key => amount(estimate[key])) ||
        usage.databaseBytes > usage.bytes || usage.observedAt.slice(0, 10) !== now.toISOString().slice(0, 10)) {
        throw new Error("Account-wide D1 usage is missing, stale, or contradictory.");
    }
    const allowed = Object.entries(limits).every(([key, limit]) =>
        usage[key] + estimate[key === "databaseBytes" ? "bytes" : key] <= limit * (1 - marginPercent / 100));
    if (!allowed) {
        const next = new Date(now);
        next.setUTCHours(24, 0, 0, 0);
        throw new Error(`Insufficient D1 Free capacity. Recheck usage after ${next.toISOString()} with separate authorization.`);
    }
    return { observed: usage, estimated: estimate, marginPercent };
}

async function save(path, state) {
    const tmp = path + "." + randomUUID();
    const file = await open(tmp, "wx");
    try {
        await file.writeFile(json({ state, checksum: sha(json(state)) }) + "\n");
        await file.sync();
    } finally {
        await file.close();
    }
    await rename(tmp, path);
}

async function readCheckpoint(directory, plan) {
    try {
        const { state, checksum } = JSON.parse(await readFile(checkpoint(directory), "utf8"));
        if (sha(json(state)) !== checksum || state.manifest !== plan.checksum ||
            !sameTarget(state.target, plan.manifest.target) || !state.batches) throw new Error();
        return state;
    } catch (error) {
        if (error.code === "ENOENT") return { manifest: plan.checksum, target: plan.manifest.target, batches: {} };
        throw new Error("Checkpoint is corrupt or belongs to another manifest. Archive it with recover after checking the target.");
    }
}

function sameTarget(first, second) {
    return first?.environment === second.environment && first?.account === second.account && first?.database === second.database;
}

async function withLock(path, action) {
    try {
        await mkdir(path);
    } catch (error) {
        if (error.code === "EEXIST") throw new Error(`Import lock exists at ${path}. Check for a live operator or import before clearing a stale lock.`);
        throw error;
    }
    try {
        return await action();
    } finally {
        await rmdir(path);
    }
}

async function inspectBatch(directory, db, manifest, batch) {
    const expected = await batchRows(directory, batch);
    const names = columns(batch.table);
    const build = batch.table === "sde_types" ? ", build" : "";
    const found = await db.query(`SELECT ${names.join(", ")}${build} FROM ${batch.table}
        WHERE snapshot = ${sql(manifest.snapshot)} AND ${names[0]} BETWEEN ${batch.first} AND ${batch.last}
        LIMIT ${batch.count + 1}`);
    const missing = new Map(expected.map(row => [rowKey(batch.table, row), row]));
    for (const record of found) {
        const row = names.map(name => record[name]);
        const key = rowKey(batch.table, row);
        if (json(missing.get(key)) !== json(row) || (build && record.build !== manifest.build)) {
            throw new Error(`Batch ${batch.id} contains unexpected rows or different values.`);
        }
        missing.delete(key);
    }
    return [...missing.values()];
}

const activeRow = async db => (await db.query("SELECT snapshot, build, release FROM sde_catalog WHERE id = 1"))[0];

async function verifyContents(directory, db, manifest) {
    const counts = (await db.query(`SELECT ${countsSql(manifest.snapshot)}`))[0];
    for (const table of Object.keys(tables)) {
        if (counts[table] !== manifest.counts[table]) throw new Error(`Incorrect row count for ${table}.`);
    }
    for (const batch of manifest.batches) {
        if ((await inspectBatch(directory, db, manifest, batch)).length) throw new Error(`Batch ${batch.id} is incomplete.`);
    }
    for (const table of Object.keys(tables).slice(2)) {
        if ((await db.query(`PRAGMA foreign_key_check(${table})`)).length) {
            throw new Error(`Foreign key check failed for ${table}.`);
        }
    }
    if (db.integrity) await db.integrity();
    return counts;
}

export async function runImport({ operation, directory, db, target, authorization, expectedActive, margin }) {
    const plan = await loadPlan(directory);
    const { manifest } = plan;
    if (!sameTarget(validateTarget(target), manifest.target)) throw new Error("Selected database or environment differs from the manifest.");
    if (!["run", "recover", "verify", "activate", "rollback"].includes(operation)) throw new Error("Unsupported import operation.");
    const changing = ["activate", "rollback"].includes(operation);
    if (changing && (authorization !== operation || expectedActive === undefined)) {
        throw new Error("Activation and rollback require explicit authorization and the expected active snapshot (or none).");
    }
    return withLock(db.lock, async () => {
        const old = await readCheckpoint(directory, plan).catch(error => {
            if (operation !== "recover") throw error;
            return null;
        });
        if (old?.databasePath && old.databasePath !== db.path) throw new Error("Checkpoint is bound to a different local database file.");
        if (operation === "recover") {
            try {
                const archived = checkpoint(directory) + ".archived-" + randomUUID();
                await rename(checkpoint(directory), archived);
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
        }
        const state = await readCheckpoint(directory, plan);
        state.databasePath = db.path;
        const record = async (status, details = {}) => {
            state.lastOperation = { operation, status, at: utc(), ...details };
            await save(checkpoint(directory), state);
        };
        const budget = async estimate => {
            if (!db.usage) return;
            const observed = await db.usage();
            const prior = db.openWindow ? await db.openWindow(observed.observedAt.slice(0, 10)) : null;
            const accounting = prior ? {
                ...observed, reads: observed.reads + prior.reads, writes: observed.writes + prior.writes,
                bytes: observed.bytes + prior.bytes, databaseBytes: observed.databaseBytes + prior.bytes
            } : observed;
            const checked = checkCapacity(accounting, estimate, new Date(), margin);
            if (estimate.writes) await db.chargeWindow?.(estimate);
            return { ...checked, observed, reservedForEarlierAttempts: prior };
        };
        const estimate = changing || operation === "verify" ? {
            reads: Object.values(manifest.counts).reduce((sum, count) => sum + 8 * count, 100_000),
            writes: changing ? 4 : 0, bytes: changing ? 1024 * 1024 : 0
        } : null;
        if (estimate && db.usage) checkCapacity(await db.usage(), estimate, new Date(), margin);
        try {
            if (changing || operation === "verify") {
                const active = await activeRow(db);
                if (changing && (active?.snapshot ?? "none") !== expectedActive) throw new Error("The active snapshot changed.");
                if (operation === "rollback" && (!active?.release || manifest.release >= active.release)) {
                    throw new Error("Rollback requires an independently verified, retained older release.");
                }
                const counts = await verifyContents(directory, db, manifest);
                if (changing && active?.snapshot !== manifest.snapshot) {
                    const guard = Object.entries(counts).map(([table, count]) =>
                        `(SELECT count(*) FROM ${table} WHERE snapshot=${sql(manifest.snapshot)})=${count}`).join(" AND ");
                    const activeGuard = active ?
                        `EXISTS(SELECT 1 FROM sde_catalog WHERE id=1 AND snapshot=${sql(active.snapshot)})` :
                        "NOT EXISTS(SELECT 1 FROM sde_catalog WHERE id=1)";
                    const insert = operation === "rollback" ? "INSERT OR REPLACE" : "INSERT";
                    const update = operation === "rollback" ? "" :
                        " ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot, build=excluded.build, release=excluded.release";
                    state.quota = await budget(estimate);
                    await record("attempted");
                    await db.write(`${insert} INTO sde_catalog (id,build,snapshot,release)
                        SELECT 1,${manifest.build},${sql(manifest.snapshot)},${sql(manifest.release)}
                        WHERE ${activeGuard} AND ${guard}${update};`);
                    if ((await activeRow(db))?.snapshot !== manifest.snapshot) throw new Error("Activation guard refused the snapshot.");
                    await db.confirmWindow?.();
                }
                state.batches = Object.fromEntries(manifest.batches.map(batch => [batch.id,
                    { status: "verified", verifiedRows: batch.count }]));
                await record(changing ? "active" : "verified", { counts });
                return state.lastOperation;
            }
            if (db.usage) {
                const previousReads = manifest.batches.reduce((sum, batch) => sum + batch.count, 100_000);
                checkCapacity(await db.usage(), { reads: previousReads * 2, writes: 0, bytes: 0 }, new Date(), margin);
            }
            for (const batch of manifest.batches) {
                if (state.batches[batch.id]?.status === "verified") continue;
                const missing = await inspectBatch(directory, db, manifest, batch);
                if (missing.length) {
                    const estimate = batch.estimate;
                    if (operation === "recover") {
                        state.batches[batch.id] = { status: "pending", verifiedRows: batch.count - missing.length };
                        await record("recovered", { batch: batch.id });
                        return state.lastOperation;
                    }
                    state.quota = await budget(estimate);
                    state.batches[batch.id] = { status: "attempted", verifiedRows: batch.count - missing.length, startedAt: utc() };
                    await record("attempted", { batch: batch.id });
                    await db.write(insertBatch(manifest, batch.table, missing));
                    if ((await inspectBatch(directory, db, manifest, batch)).length) throw new Error(`Batch ${batch.id} is still incomplete.`);
                    await db.confirmWindow?.();
                }
                state.batches[batch.id] = { status: "verified", verifiedRows: batch.count };
                await record("verified", { batch: batch.id, inserted: missing.length });
                if (missing.length) return { ...state.lastOperation, pending: manifest.batches.length - batch.id, quota: state.quota };
            }
            await record("ready-to-verify");
            return state.lastOperation;
        } catch (error) {
            await record("stopped", { reason: error.message });
            throw error;
        }
    });
}

export async function localDatabase(path) {
    const actual = await realpath(path);
    const connection = new DatabaseSync(actual);
    connection.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    return {
        path: actual,
        lock: actual + ".sde-import.lock",
        query: async text => connection.prepare(text).all(),
        write: async text => {
            connection.exec("BEGIN IMMEDIATE;");
            try {
                connection.exec(text);
                connection.exec("COMMIT;");
            } catch (error) {
                connection.exec("ROLLBACK;");
                throw error;
            }
        },
        integrity: async () => {
            if (connection.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("SQLite integrity check failed.");
        },
        close: () => connection.close()
    };
}

export async function accountUsage(target, expectedName, command) {
    const observedAt = utc();
    const databases = await command(["list"]);
    const ids = Array.isArray(databases) ? new Set(databases.map(row => row?.uuid)) : new Set();
    const names = Array.isArray(databases) ? new Set(databases.map(row => row?.name)) : new Set();
    if (!ids.has(target.database) || ids.size !== databases.length || ids.size > 10 || ids.size !== names.size ||
        databases.some(row => !row?.uuid || typeof row.name !== "string" || !row.name)) {
        throw new Error("Account-wide D1 database inventory is incomplete.");
    }
    const totals = { observedAt, reads: 0, writes: 0, bytes: 0 };
    for (const database of databases) {
        const result = await command(["info", database.name]);
        const info = Array.isArray(result) && result.length === 1 ? result[0] : result;
        if (info?.uuid !== database.uuid ||
            ![info.rows_read_24h, info.rows_written_24h, info.database_size].every(amount)) {
            throw new Error("Account-wide D1 usage is unavailable.");
        }
        totals.reads += info.rows_read_24h;
        totals.writes += info.rows_written_24h;
        totals.bytes += info.database_size;
        if (database.uuid === target.database) {
            if (database.name !== expectedName) throw new Error("D1 database identity mismatch.");
            totals.databaseBytes = info.database_size;
        }
    }
    return totals;
}

export function remoteDatabase(target, configPath) {
    const config = resolve(configPath);
    const args = [join(workspace, "node_modules", "wrangler", "bin", "wrangler.js")];
    const command = async (arguments_, readResult = true) => {
        try {
            const { stdout } = await invoke(process.execPath, [...args, "d1", ...arguments_, "--config", config, "--json"], {
                cwd: workspace, timeout: 600_000, maxBuffer: 16 * 1024 * 1024,
                env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: target.account, WRANGLER_SEND_METRICS: "false" }
            });
            return readResult ? JSON.parse(stdout) : undefined;
        } catch {
            throw new Error("Wrangler did not return a confirmed result. Read back the batch before another write.");
        }
    };
    let binding;
    const lock = join(workspace, ".wrangler", `sde-${target.account}.lock`);
    const quotaPath = lock + ".quota.json";
    let window;
    return {
        lock,
        async openWindow(day) {
            try {
                const { state, checksum } = JSON.parse(await readFile(quotaPath, "utf8"));
                if (checksum !== sha(json(state)) || state.day > day) throw new Error("Remote quota journal is invalid.");
                window = state.day === day ? state : undefined;
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            window ??= { day, reads: 0, writes: 0, bytes: 0 };
            if (window.uncertain) {
                throw new Error("An earlier write outcome is uncertain. Verify it read-only and reconsider remaining writes in the next UTC window.");
            }
            return { reads: window.reads, writes: window.writes, bytes: window.bytes };
        },
        async chargeWindow(estimate) {
            for (const key of ["reads", "writes", "bytes"]) window[key] += estimate[key];
            window.uncertain = true;
            await save(quotaPath, window);
        },
        async confirmWindow() {
            window.uncertain = false;
            await save(quotaPath, window);
        },
        async initialize() {
            const settings = JSON.parse(await readFile(config, "utf8"));
            binding = settings.d1_databases?.find(item => item.binding === "DB");
            if (binding?.database_id !== target.database || (settings.vars?.WORKSPACE_ENV ?? "production") !== target.environment ||
                (settings.account_id && settings.account_id !== target.account)) throw new Error("Wrangler target does not match environment, account and database in the manifest.");
            await mkdir(join(workspace, ".wrangler"), { recursive: true });
        },
        usage: () => accountUsage(target, binding.database_name, command),
        async query(statement) {
            const result = await command(["execute", "DB", "--remote", "--command", statement]);
            if (result?.length !== 1 || !result[0]?.success || !Array.isArray(result[0].results) || result[0].meta?.changed_db) {
                throw new Error("D1 verification did not return a successful read.");
            }
            return result[0].results;
        },
        async integrity() {
            for (const table of Object.keys(tables)) {
                const result = await this.query(`PRAGMA quick_check(${table})`);
                if (result.length !== 1 || result[0].quick_check?.toLowerCase() !== "ok") {
                    throw new Error(`D1 integrity check failed for ${table}.`);
                }
            }
        },
        async write(statement) {
            const temporary = await mkdtemp(join(workspace, ".wrangler", "sde-write-"));
            try {
                const path = join(temporary, "batch.sql");
                await writeFile(path, statement, { flag: "wx" });
                await command(["execute", "DB", "--remote", "--file", path, "--yes"], false);
            } finally {
                await rm(temporary, { recursive: true, force: true });
            }
        }
    };
}

async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true, options: Object.fromEntries([
            ...["plan-dir", "environment", "database", "account", "release", "build", "types", "blueprints", "db-file",
                "config", "authorize", "expected-active", "margin"].map(key => [key, { type: "string" }]),
            ["remote", { type: "boolean" }]
        ])
    });
    const [operation] = positionals;
    const directory = values["plan-dir"];
    if (!directory || positionals.length !== 1) throw new Error("Specify one operation and --plan-dir. See docs/deployment.md.");
    if (operation === "plan") {
        if (values.remote) throw new Error("Planning has no remote mode.");
        const target = { environment: values.environment ?? "local", database: values.database, account: values.account };
        return planImport({ directory, target, release: values.release, build: Number(values.build),
            typeFile: values.types, blueprintFile: values.blueprints });
    }
    const plan = await loadPlan(directory);
    if (operation === "dry-run" || operation === "status") {
        const result = describePlan(plan.manifest, plan.checksum);
        if (operation === "status") {
            result.checkpoint = await readCheckpoint(directory, plan);
            result.pending = plan.manifest.batches.filter(batch => result.checkpoint.batches[batch.id]?.status !== "verified")
                .map(batch => ({ id: batch.id, table: batch.table, expected: batch.count }));
        } else {
            for (const batch of plan.manifest.batches) await batchRows(directory, batch);
            result.orderedBatches = plan.manifest.batches;
            result.minimumFreeWriteWindowsAtDefaultMargin = Math.ceil(result.estimate.writes / (limits.writes * 0.85));
        }
        return result;
    }
    const target = { environment: values.environment ?? "local", database: values.database, account: values.account };
    if (!sameTarget(validateTarget(target), plan.manifest.target)) throw new Error("Selected database or environment differs from the manifest.");
    let db;
    if (values.remote) {
        if (target.environment === "local" || !values.config || values["db-file"] ||
            values.authorize !== operation || process.env.CLOUDFLARE_ACCOUNT_ID !== target.account) {
            throw new Error("Remote operation requires matching account, config, environment and explicit authorization.");
        }
        db = remoteDatabase(target, values.config);
        await db.initialize();
    } else {
        if (target.environment !== "local" || !values["db-file"] || basename(await realpath(values["db-file"])) !== target.database) {
            throw new Error("Select the migrated local SQLite file named in the manifest.");
        }
        db = await localDatabase(values["db-file"]);
    }
    try {
        return await runImport({ operation, directory, db, target, authorization: values.authorize,
            expectedActive: values["expected-active"], margin: values.margin === undefined ? undefined : Number(values.margin) });
    } finally {
        db.close?.();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
