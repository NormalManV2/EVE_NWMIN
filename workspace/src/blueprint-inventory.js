import { blueprintActivity, blueprintNumber, blueprintPageSize, blueprintResults } from "./blueprints.js";
import { Problem } from "./http.js";

const statuses = ["available", "reserved", "in_use", "unavailable"];
const kinds = ["original", "copy"];
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fields = `id, blueprint_type_id AS typeId, kind, me, te, remaining_runs AS remainingRuns, quantity,
    location, custodian, status, notes, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt, revision`;

export async function listBlueprintInventory(db, member, { query = "", offset = 0, kind = "", status = "" } = {}) {
    if ((kind && !kinds.includes(kind)) || (status && !statuses.includes(status))) {
        throw new Problem(400, "Choose a valid blueprint kind and availability status.");
    }
    const { results } = await db.prepare(`SELECT ${fields}, t.name, remaining_runs AS recordedRuns, consumed_runs AS consumedRuns,
            reserved_capacity AS reservedCapacity, available_capacity AS availableCapacity
        FROM blueprint_capacity i LEFT JOIN sde_types t
            ON t.snapshot = (SELECT snapshot FROM sde_catalog WHERE id = 1) AND t.type_id = i.blueprint_type_id
        WHERE i.corporation = ? AND i.archived_at IS NULL AND (? = '' OR i.kind = ?) AND (? = '' OR i.status = ?)
        AND (? = '' OR instr(t.name_key, ?) > 0 OR instr(lower(i.location), ?) > 0 OR instr(lower(i.notes), ?) > 0
            OR CAST(i.blueprint_type_id AS TEXT) = ? OR CAST(i.custodian AS TEXT) = ?)
        ORDER BY t.name_key IS NULL, t.name_key, i.blueprint_type_id, i.id LIMIT ? OFFSET ?`)
        .bind(member.corporation, kind, kind, status, status, query, query, query, query, query, query,
            blueprintPageSize + 1, offset).all();
    return blueprintResults(results.map(row => ({ ...row, remainingRuns: row.kind === "copy" ? row.recordedRuns - row.consumedRuns : null })), offset);
}

export async function compareBlueprintRuns(db, member, typeId, requestedRuns, activity = "manufacturing") {
    blueprintActivity(activity);
    blueprintNumber(requestedRuns, "Requested runs");
    const { results } = await db.prepare(`SELECT i.id, i.kind, CASE WHEN i.kind='original' THEN i.available_capacity ELSE i.quantity END AS quantity,
            CASE WHEN i.kind='copy' THEN i.available_capacity END AS remainingRuns, i.me, i.te,
            i.location, i.custodian, a.activity AS supportedActivity
        FROM sde_catalog c JOIN sde_blueprints b ON b.snapshot = c.snapshot AND b.type_id = ?
        LEFT JOIN sde_blueprint_activities a ON a.snapshot = b.snapshot AND a.blueprint_type_id = b.type_id AND a.activity = ?
        LEFT JOIN blueprint_capacity i ON i.corporation = ? AND i.blueprint_type_id = b.type_id
            AND i.available_capacity>0 AND a.activity IS NOT NULL
            AND (a.activity = 'manufacturing' OR (a.activity = 'invention' AND i.kind = 'copy')
                OR (a.activity = 'reaction' AND i.kind = 'original'))
        WHERE c.id = 1 ORDER BY i.kind, i.id`).bind(typeId, activity, member.corporation).all();
    if (!results.length) throw new Problem(404, "Blueprint definition not found.");
    const records = results.filter(row => row.id !== null).map(({ supportedActivity, ...record }) => record);
    const availableCopies = records.filter(record => record.kind === "copy");
    const copyRuns = availableCopies.reduce((total, copy) => total + copy.remainingRuns, 0);
    const originalQuantity = records.filter(record => record.kind === "original").reduce((total, row) => total + row.quantity, 0);
    const unlimited = originalQuantity > 0;
    return { typeId, activity, supported: results[0].supportedActivity !== null, requestedRuns,
        originalQuantity, copyRuns, availableRuns: unlimited ? null : copyRuns, unlimited,
        missingRuns: unlimited ? 0 : Math.max(0, requestedRuns - copyRuns),
        enough: unlimited || copyRuns >= requestedRuns, records };
}

function text(value, label, limit, required = false) {
    if (typeof value !== "string" || value.trim().length > limit || (required && !value.trim())) {
        throw new Problem(400, `Enter ${label} of at most ${limit} characters.`);
    }
    return value.trim();
}

export async function saveBlueprint(db, member, input, recordId, checkMembership) {
    if (!member.manager) throw new Problem(403, "A workspace manager is required.");
    if (recordId && !uuidPattern.test(recordId)) throw new Problem(404, "Blueprint record not found.");
    const key = recordId && [member.corporation, recordId];
    const current = key && await db.prepare(`SELECT ${fields} FROM corporate_blueprints
        WHERE corporation = ? AND id = ? AND archived_at IS NULL`).bind(...key).first();
    const revision = recordId && blueprintNumber(input.revision, "Revision");
    if (recordId && !current) throw new Problem(404, "Blueprint record not found.");
    if (current && current.revision !== revision) throw new Problem(409, "Blueprint record changed. Refresh and try again.");
    const now = new Date().toISOString();
    if (input.operation === "archive" && key) {
        const archived = await db.prepare(`UPDATE corporate_blueprints SET archived_at = ?, updated_at = ?, revision = revision + 1
            WHERE corporation = ? AND id = ? AND revision = ? AND archived_at IS NULL RETURNING ${fields}`)
            .bind(now, now, ...key, revision).first();
        if (!archived) throw new Problem(409, "Blueprint record changed. Refresh and try again.");
        return archived;
    }
    if (input.operation !== undefined) throw new Problem(400, "Unknown blueprint operation.");

    const typeId = blueprintNumber(input.typeId, "Blueprint type ID");
    if (current && current.typeId !== typeId) throw new Problem(400, "Register a new record to change the blueprint type.");
    if (!kinds.includes(input.kind) || !statuses.includes(input.status)) throw new Problem(400, "Choose a blueprint kind and availability.");
    const quantity = blueprintNumber(input.quantity, "Quantity");
    const remainingRuns = input.kind === "copy" ? blueprintNumber(input.remainingRuns, "Remaining runs") : null;
    if ((input.kind === "copy" && quantity !== 1) || (input.kind === "original" && input.remainingRuns != null)) {
        throw new Problem(400, "Register copies individually with remaining runs. Originals have no remaining-run count.");
    }
    const me = blueprintNumber(input.me, "Material efficiency", 0, 10);
    const te = blueprintNumber(input.te, "Time efficiency", 0, 20);
    const location = text(input.location, "a location", 160, true);
    const notes = text(input.notes ?? "", "notes", 1500);
    const custodian = input.custodian == null ? null : blueprintNumber(input.custodian, "Custodian character ID", 1, Number.MAX_SAFE_INTEGER);
    if (custodian !== null && custodian !== current?.custodian && checkMembership && await checkMembership(custodian) !== member.corporation) {
        throw new Problem(400, "The custodian must belong to your corporation.");
    }
    const definition = await db.prepare(`SELECT c.snapshot, EXISTS (SELECT 1 FROM sde_blueprint_activities a
        WHERE a.snapshot = c.snapshot AND a.blueprint_type_id = b.type_id AND a.activity = 'reaction') AS reaction
        FROM sde_catalog c JOIN sde_blueprints b ON b.snapshot = c.snapshot AND b.type_id = ? WHERE c.id = 1`)
        .bind(typeId).first();
    if (!definition) throw new Problem(400, "Choose a blueprint from the static catalog.");
    if (definition.reaction && input.kind === "copy") throw new Problem(400, "Register reaction formulas as originals.");

    const values = [input.kind, me, te, remainingRuns, quantity, location, custodian, input.status, notes, now];
    const activeSnapshot = "(SELECT snapshot FROM sde_catalog WHERE id = 1) = ?";
    const id = recordId ?? input.id ?? crypto.randomUUID();
    if (typeof id !== "string" || !uuidPattern.test(id)) throw new Problem(400, "Invalid blueprint record ID.");
    const saved = key ? await db.prepare(`UPDATE corporate_blueprints SET kind = ?, me = ?, te = ?, remaining_runs = ?,
        quantity = ?, location = ?, custodian = ?, status = ?, notes = ?, updated_at = ?, revision = revision + 1
        WHERE corporation = ? AND id = ? AND revision = ? AND archived_at IS NULL AND ${activeSnapshot} RETURNING ${fields}`)
        .bind(...values, ...key, revision, definition.snapshot).first()
        : await db.prepare(`INSERT INTO corporate_blueprints (corporation, id, blueprint_type_id, kind, me, te, remaining_runs,
        quantity, location, custodian, status, notes, updated_at, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${activeSnapshot}
        ON CONFLICT(corporation, id) DO NOTHING RETURNING ${fields}`)
            .bind(member.corporation, id, typeId, ...values, now, definition.snapshot).first();
    if (!saved) throw new Problem(409, "Blueprint record or catalog changed. Refresh and try again.");
    return saved;
}
