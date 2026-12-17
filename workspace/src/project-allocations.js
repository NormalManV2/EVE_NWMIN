import { Problem } from "./http.js";
import { actualStatus, checkRevision, commit, editOnly, key, managerOnly, select, tasksFor, text, uuid, whole } from "./project-store.js";
import { readPlan } from "./projects.js";
import { industrialJobReferences } from "./industrial-eligibility.js";

const kinds = ["stock", "original", "copy"];
const fields = `id,project_id AS projectId,plan_revision AS planRevision,task_id AS taskId,job_id AS jobId,order_id AS orderId,
    kind,type_id AS typeId,stock_name AS stockName,blueprint_id AS blueprintId,quantity,status,purpose,
    created_by AS createdBy,actor,action,reason,created_at AS createdAt,updated_at AS updatedAt`;

const eligible = project => ["approved", "active"].includes(project.status) && project.approval && project.approval.planRevision === project.plan_revision;
const assertEligible = project => {
    if (!eligible(project)) throw new Problem(409, "Commit resources against an approved, active or awaiting-activation plan revision.");
};
const checkedArray = input => {
    if (!Array.isArray(input) || input.length < 1 || input.length > 30) throw new Problem(400, "Choose between 1 and 30 resource lines.");
    return input;
};

const safeQuantity = value => {
    const quantity = BigInt(value ?? 0);
    if (quantity < 0n || quantity > BigInt(Number.MAX_SAFE_INTEGER)) throw new Problem(422, "Allocation quantities exceed the safe integer range.");
    return Number(quantity);
};

async function requirements(db, project, inputs = null) {
    const scope = await db.prepare(`SELECT r.type_id AS typeId,r.required,t.name,t.name_key AS nameKey,
            (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key) AS matches
            FROM project_resource_scope r LEFT JOIN sde_catalog c ON c.id=1
            LEFT JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=r.type_id WHERE r.corporation=? AND r.project_id=?
            AND (? IS NULL OR r.type_id IN (SELECT value FROM json_each(?)))`)
        .bind(...key(project), inputs === null ? null : 1, JSON.stringify(inputs?.filter(line => line?.kind === "stock").map(line => Number(line.typeId)) ?? [])).all();
    const names = scope.results.filter(row => row.matches === 1).map(row => row.nameKey);
    const exactNames = inputs?.filter(line => line?.kind === "stock" && typeof line.stockName === "string").map(line => line.stockName) ?? [];
    const [balances, plan, tasks] = await Promise.all([
        db.prepare(`SELECT item,quantity,available,order_reserved,project_reserved FROM stock_balance WHERE corporation=?
            AND (lower(trim(item)) IN (SELECT value FROM json_each(?)) OR item IN (SELECT value FROM json_each(?))
                OR (? AND length(CAST(item AS BLOB))>length(item)))
            ORDER BY item LIMIT 1001`)
            .bind(project.corporation, JSON.stringify(names), JSON.stringify(exactNames),
                Number(inputs === null || inputs.some(line => line?.kind === "stock" && line.stockName == null))).all(),
        project.plan_revision === null ? null : readPlan(db, project, project.plan_revision),
        tasksFor(db, project.corporation, [project.id], { reservations: false })
    ]);
    if (balances.results.length > 1000) throw new Problem(422, "This material lookup exceeds the stock name resolution limit.");
    const blueprintNeeds = new Map();
    for (const recipe of plan?.snapshot.production ?? []) {
        const row = blueprintNeeds.get(recipe.blueprintTypeId) ?? { typeId: recipe.blueprintTypeId, name: recipe.blueprintName, runs: 0, originals: 0, copyRuns: 0 };
        row.runs += recipe.runs;
        row.originals += recipe.jobIds?.length || 1;
        if (recipe.activity === "manufacturing") row.copyRuns += recipe.runs;
        blueprintNeeds.set(row.typeId, row);
    }
    const normalized = name => name.trim().toLowerCase();
    const stock = scope.results.map(row => ({ ...row, entries: row.matches === 1 ? balances.results.filter(s => normalized(s.item) === row.nameKey) : [] }));
    const blueprints = inputs === null ? [] : (await db.prepare(`SELECT id,blueprint_type_id AS typeId,kind FROM corporate_blueprints
        WHERE corporation=? AND archived_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
        .bind(project.corporation, JSON.stringify(inputs.map(line => line?.blueprintId).filter(Boolean))).all()).results;
    return { stock, blueprints, blueprintNeeds, plan: plan?.snapshot, tasks: new Map(tasks.map(task => [task.id, task])) };
}

export async function coordinationAllocations(db, project, explicit) {
    return allocationOverview(db, project, { explicit, coordination: true });
}

export async function previewAllocations(db, project, after = "") {
    return allocationOverview(db, project, { after });
}

export async function activeAllocationPage(db, project, after) {
    const { results } = await db.prepare(`SELECT ${fields} FROM resource_allocations WHERE corporation=? AND project_id=?
        AND status IN ('reserved','proposed') AND id>? ORDER BY id LIMIT 101`).bind(...key(project), after).all();
    return { allocations: results.slice(0, 100), nextAllocation: results.length > 100 ? results[99].id : null };
}

async function allocationOverview(db, project, { after, explicit, coordination = false }) {
    const [data, references, totals, legacy, page] = await Promise.all([
        requirements(db, project), industrialJobReferences(db, ...key(project)),
        db.prepare(`SELECT type_id AS typeId,kind,status,order_id IS NULL AS projectHold,
            CASE WHEN plan_revision IS ? AND kind<>'stock' THEN job_id END AS jobId,
            plan_revision IS ? AS currentRevision, CAST(sum(quantity) AS TEXT) AS quantity
            FROM resource_allocations WHERE corporation=? AND project_id=?
            AND (status IN ('reserved','consumed','proposed') OR (kind='original' AND status='released'
                AND action IN ('consume','order_blueprint_fulfilled')))
            GROUP BY type_id,kind,status,projectHold,jobId,currentRevision`).bind(project.plan_revision, project.plan_revision, ...key(project)).all(),
        db.prepare(`SELECT type_id AS typeId,
            CAST(sum(CASE WHEN status IN ('COMPLETE','CANCELLED') THEN quantity ELSE 0 END) AS TEXT) AS consumed,
            CAST(sum(CASE WHEN status NOT IN ('COMPLETE','CANCELLED') THEN quantity ELSE 0 END) AS TEXT) AS reserved
            FROM project_legacy_commitments WHERE corporation=? AND project_id=? GROUP BY type_id`).bind(...key(project)).all(),
        coordination ? db.prepare(`SELECT ${fields} FROM resource_allocations WHERE corporation=? AND project_id=?
            AND status='reserved' AND kind='stock' AND order_id IS NULL AND plan_revision IS ?
            AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 2001`)
            .bind(...key(project), project.plan_revision, explicit ? 1 : null, JSON.stringify(explicit ?? [])).all() :
            activeAllocationPage(db, project, after)
    ]);
    const [inventory, capacity] = await db.batch([
        db.prepare(`SELECT id,blueprint_type_id AS typeId,kind,remaining_capacity AS remainingCapacity,reserved_capacity AS reservedCapacity,
            available_capacity AS availableCapacity,consumed_runs AS consumedRuns,location,status,me,te FROM blueprint_capacity
            WHERE corporation=? AND archived_at IS NULL AND blueprint_type_id IN (SELECT value FROM json_each(?))
            ORDER BY blueprint_type_id,id LIMIT 201`).bind(project.corporation, JSON.stringify([...data.blueprintNeeds.keys()])),
        db.prepare(`SELECT blueprint_type_id AS typeId,kind,CAST(sum(available_capacity) AS TEXT) AS quantity FROM blueprint_capacity
            WHERE corporation=? AND archived_at IS NULL AND blueprint_type_id IN (SELECT value FROM json_each(?))
            GROUP BY blueprint_type_id,kind`).bind(project.corporation, JSON.stringify([...data.blueprintNeeds.keys()]))
    ]);
    const totalsByType = new Map();
    for (const row of totals.results) {
        if (!totalsByType.has(row.typeId)) totalsByType.set(row.typeId, []);
        totalsByType.get(row.typeId).push(row);
    }
    const sum = (rows, predicate, base = 0) =>
        safeQuantity(rows.filter(predicate).reduce((total, row) => total + BigInt(row.quantity), BigInt(base)));
    const legacyByType = new Map(legacy.results.map(row => [row.typeId, row]));
    const stock = data.stock.map(row => {
        const rows = (totalsByType.get(row.typeId) ?? []).filter(a => a.kind === "stock");
        const legacy = legacyByType.get(row.typeId);
        const projectReserved = sum(rows, a => a.status === "reserved" && a.projectHold);
        const orderReserved = sum(rows, a => a.status === "reserved" && !a.projectHold, legacy?.reserved);
        const consumed = sum(rows, a => a.status === "consumed", legacy?.consumed);
        return { ...row, projectReserved, orderReserved, consumed, proposed: sum(rows, a => a.status === "proposed"),
            unfulfilled: Math.max(0, row.required - projectReserved - orderReserved - consumed),
            available: safeQuantity(row.entries.reduce((total, entry) => total + BigInt(entry.available), 0n)),
            issue: row.matches !== 1 ? "Ambiguous or unresolved catalog name" : !row.entries.length ? "No matching stock entry" : null };
    });
    const blueprints = [...data.blueprintNeeds.values()].map(need => {
        const entries = inventory.results.slice(0, 200).filter(b => b.typeId === need.typeId);
        const rows = totalsByType.get(need.typeId) ?? [];
        const reservedOriginals = sum(rows, row => row.kind === "original" && row.status === "reserved");
        const reservedRuns = sum(rows, row => row.kind === "copy" && row.status === "reserved");
        const consumedRuns = sum(rows, row => row.kind === "copy" && row.status === "consumed");
        const relevant = rows.filter(row => row.kind !== "stock" && row.currentRevision);
        const jobs = (data.plan?.jobs ?? []).filter(job => job.blueprintTypeId === need.typeId);
        const projectOriginal = relevant.some(row => row.kind === "original" && row.status === "reserved" && !row.jobId);
        const unconstrainedRuns = sum(relevant, row => row.kind === "copy" && !row.jobId && ["reserved", "consumed"].includes(row.status));
        const uncoveredRuns = jobs.reduce((total, job) => {
            const matching = relevant.filter(row => row.jobId === job.id);
            if (matching.some(row => row.kind === "original" &&
                ["reserved", "released"].includes(row.status))) return total;
            const copies = sum(matching, row => row.kind === "copy" && ["reserved", "consumed"].includes(row.status));
            return total + Math.max(0, job.runs - copies);
        }, 0);
        const available = kind => safeQuantity(capacity.results.find(row => row.typeId === need.typeId && row.kind === kind)?.quantity);
        return { ...need, entries, availableOriginals: available("original"), availableRuns: available("copy"),
            reservedOriginals, reservedRuns, consumedRuns,
            unfulfilled: jobs.length ? projectOriginal ? 0 : Math.max(0, uncoveredRuns - unconstrainedRuns) :
                reservedOriginals ? 0 : Math.max(0, need.runs - reservedRuns - consumedRuns) };
    });
    const jobs = (data.plan?.jobs ?? []).map(job => {
        const task = [...data.tasks.values()].find(task => task.sourceJob === job.id && task.planRevision === project.plan_revision);
        const completed = task && actualStatus(task) === "completed";
        const compatibleHolds = references.holds.filter(hold => hold.jobId === job.id && hold.taskId === (task?.id ?? null));
        return { id: job.id, blueprintTypeId: job.blueprintTypeId, runs: job.runs, compatibleHolds,
            blueprintReady: Boolean(completed || compatibleHolds.length),
            facilityIds: references.facilities.filter(f => f.jobId === job.id).map(f => f.facilityId) };
    });
    const allocations = coordination ? { allocations: page.results.slice(0, 2000), candidatesTruncated: page.results.length > 2000 } : page;
    return { eligible: Boolean(eligible(project)), planRevision: project.plan_revision, ...allocations,
        blueprintEntriesLimited: inventory.results.length > 200,
        stock, blueprints, ready: stock.every(row => !row.unfulfilled) &&
            (jobs.length ? jobs.every(job => job.blueprintReady) : blueprints.every(row => !row.unfulfilled)),
        tasks: [...data.tasks.values()].map(task => ({ id: task.id, title: task.title, orderId: task.order?.id ?? null, sourceJob: task.sourceJob })),
        jobs };
}

function prepareLine(data, input) {
    const kind = select(input?.kind, kinds, "resource kind");
    const quantity = whole(input.quantity, "allocation quantity");
    const taskId = input.taskId == null ? null : uuid(input.taskId, "task ID");
    const task = data.tasks.get(taskId);
    if (taskId && (!task || ["completed", "cancelled"].includes(actualStatus(task)))) throw new Problem(400, "Choose an unfinished task in this project.");
    const jobId = input.jobId == null ? (kind === "stock" ? null : task?.sourceJob ?? null) : text(input.jobId, "a job ID", 100, true);
    const job = jobId && data.plan?.jobs.find(job => job.id === jobId);
    if (jobId && (!job || (task?.sourceJob && task.sourceJob !== jobId))) throw new Problem(400, "Choose a job in the selected plan that matches the task.");
    const purpose = text(input.purpose ?? "", "a purpose", 240, true);
    if (kind === "stock") {
        if (jobId) throw new Problem(400, "Associate stock with a project task instead of a blueprint job.");
        const typeId = whole(input.typeId, "type ID", 1, 2147483647);
        const scope = data.stock.find(row => row.typeId === typeId);
        if (!scope || scope.matches !== 1) throw new Problem(409, "This material is outside scope or its catalog name is ambiguous.");
        const stockName = input.stockName == null && scope.entries.length === 1 ? scope.entries[0].item :
            scope.entries.find(entry => entry.item === input.stockName)?.item;
        if (!stockName) throw new Problem(409, "Select a matching physical stock entry for this material.");
        if (task?.sourceJob) {
            const material = data.plan?.jobs.find(job => job.id === task.sourceJob)?.materials.find(row => row.typeId === typeId);
            if (!material || quantity > material.quantity) throw new Problem(409, "The selected quantity exceeds the imported task's material requirement.");
        }
        return { kind, typeId, stockName, blueprintId: null, taskId, jobId, quantity, purpose, limit: scope.required,
            nameKey: scope.nameKey };
    }
    const blueprintId = uuid(input.blueprintId, "blueprint record ID");
    const record = data.blueprints.find(row => row.id === blueprintId);
    const need = record && data.blueprintNeeds.get(record.typeId);
    if (!need || record.kind !== kind || (job && (job.blueprintTypeId !== record.typeId || kind === "copy" && job.activity !== "manufacturing")) ||
        (task?.blueprintTypeId != null && task.blueprintTypeId !== record.typeId)) throw new Problem(400, "Choose an eligible blueprint record from the approved plan.");
    const limit = kind === "copy" ? need.copyRuns : need.originals;
    const jobLimit = job ? (kind === "copy" ? job.runs : 1) : limit;
    if (!limit || quantity > jobLimit) throw new Problem(409, "Requested capacity exceeds the blueprint or job requirement.");
    return { kind, typeId: record.typeId, stockName: null, blueprintId, taskId, jobId, quantity, limit, purpose, nameKey: null };
}

const TOKEN = "EXISTS (SELECT 1 FROM corporate_projects WHERE corporation=? AND id=? AND mutation=?)";

function insert(db, project, member, line, tokenScope, now, input, reason) {
    const proposed = input.operation === "propose";
    // Both availability and the remaining approved scope are read in the same SQLite write transaction.
    const available = line.kind === "stock" ? `SELECT s.available FROM stock_balance s WHERE s.corporation=? AND s.item=?` :
        `SELECT b.available_capacity FROM blueprint_capacity b WHERE b.corporation=? AND b.id=?`;
    const verifyStock = line.kind === "stock" ? `AND EXISTS (SELECT 1 FROM sde_catalog c JOIN sde_types t
        ON t.snapshot=c.snapshot AND t.name_key=? WHERE c.id=1 AND t.type_id=? AND
        (SELECT count(*) FROM sde_types other WHERE other.snapshot=c.snapshot AND other.name_key=t.name_key)=1)` : "";
    const legacy = line.kind === "stock" ? `-(SELECT coalesce(sum(quantity),0) FROM project_legacy_commitments WHERE corporation=? AND project_id=? AND type_id=?)` : "";
    return db.prepare(`WITH requested AS (SELECT CASE WHEN ? THEN min(?,coalesce((${available}),0),?
        -(SELECT coalesce(sum(quantity),0) FROM resource_allocations WHERE corporation=? AND project_id=? AND kind=? AND type_id=?
          AND (status='reserved' OR (kind<>'original' AND status='consumed'))) ${legacy}) ELSE ? END AS amount)
        INSERT INTO resource_allocations (corporation,id,project_id,plan_revision,task_id,job_id,kind,type_id,stock_name,blueprint_id,
        quantity,approved_limit,status,purpose,created_by,actor,actor_name,action,reason,created_at,updated_at,request_id)
        SELECT ?,?,?,?,?,?,?,?,?,?,amount,?,?,?,?,?,?,?,?,?,?,? FROM requested WHERE amount>0 AND ${TOKEN} ${verifyStock}`)
        .bind(Number(input.partial === true && !proposed), line.quantity, project.corporation, line.stockName ?? line.blueprintId, line.limit,
            ...key(project), line.kind, line.typeId, ...(legacy ? [...key(project), line.typeId] : []), line.quantity,
            project.corporation, crypto.randomUUID(), project.id, project.plan_revision, line.taskId, line.jobId, line.kind, line.typeId, line.stockName,
            line.blueprintId, line.limit, proposed ? "proposed" : "reserved", line.purpose, member.pilot, member.pilot, member.name,
            proposed ? "proposed" : "reserved", reason, now, now, input.requestId, ...tokenScope, ...(verifyStock ? [line.nameKey, line.typeId] : []));
}

// Full requests must affect every line even if the active catalog changed after preparation.
function verifyCount(db, project, scope, request, count) {
    return db.prepare(`UPDATE corporate_projects SET mutation=NULL WHERE corporation=? AND id=? AND mutation=? AND
        (SELECT count(*) FROM resource_allocations WHERE corporation=? AND project_id=? AND request_id=?)<>?`)
        .bind(...scope, ...key(project), request, count);
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    return value;
}

async function fingerprint(input) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(input))));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

async function replay(db, project, id, digest) {
    const row = await db.prepare("SELECT fingerprint,revision,result FROM allocation_requests WHERE corporation=? AND project_id=? AND id=?")
        .bind(...key(project), id).first();
    if (!row) return null;
    if (row.fingerprint !== digest) throw new Problem(409, "This request ID already belongs to different allocation inputs.");
    return { id: project.id, revision: row.revision, allocations: JSON.parse(row.result) };
}

export async function changeAllocations(db, project, member, input) {
    editOnly(project, member);
    const operation = select(input.operation, ["reserve", "propose", "resize", "release", "transfer", "consume"], "allocation operation");
    if (operation === "transfer" || operation === "consume") managerOnly(member);
    const request = uuid(input.requestId, "idempotency request ID");
    const digest = await fingerprint(input);
    const prior = await replay(db, project, request, digest);
    if (prior) return prior;
    checkRevision(project, input.revision);
    if (input.planRevision !== project.plan_revision) throw new Problem(409, "Refresh the selected plan revision.");
    const reason = text(input.reason, "an allocation reason", 600, true);
    if (input.partial !== undefined && (operation !== "reserve" || typeof input.partial !== "boolean")) throw new Problem(400, "Partial allocation is available for reserve requests.");
    let commands;
    let extra = "";
    let args = [];
    if (operation === "reserve" || operation === "propose") {
        assertEligible(project);
        const inputs = checkedArray(input.items);
        const data = await requirements(db, project, inputs);
        const lines = inputs.map(line => prepareLine(data, line));
        const identities = lines.map(line => line.stockName === null ? `blueprint/${line.blueprintId}` : `stock/${line.typeId}`);
        if (new Set(identities).size !== identities.length) throw new Problem(400, "Use one line per stock type or physical blueprint in a bulk request.");
        if (operation === "propose" && lines.some(line => line.quantity > line.limit)) throw new Problem(409, "The proposed quantity exceeds the requirement.");
        commands = (scope, now) => [...lines.map(line => insert(db, project, member, line, scope, now, input, reason)),
            ...(input.partial !== true ? [verifyCount(db, project, scope, request, lines.length)] : [])];
    } else {
        const id = uuid(input.allocationId, "allocation ID");
        const current = await db.prepare(`SELECT ${fields} FROM resource_allocations WHERE corporation=? AND project_id=? AND id=?`)
            .bind(...key(project), id).first();
        if (!current || !["reserved", "proposed"].includes(current.status)) throw new Problem(409, "Choose an open allocation.");
        if (current.orderId) throw new Problem(409, "Settle transferred resources through the linked work order.");
        let { quantity, taskId } = current;
        let status = current.status;
        let orderId = null;
        if (operation === "release") status = "released";
        if (operation === "resize") {
            quantity = whole(input.quantity, "allocation quantity");
            if (status === "proposed" || quantity > current.quantity) {
                assertEligible(project);
                if (current.planRevision !== project.plan_revision) throw new Problem(409, "Release this historical allocation before increasing it.");
            }
            const resizing = { ...current, quantity };
            if ((status === "proposed" || quantity > current.quantity) && current.kind !== "stock" && current.jobId) {
                const line = prepareLine(await requirements(db, project, [resizing]), resizing);
                if (quantity > line.limit) throw new Problem(409, "Capacity exceeds the approved requirement.");
            }
            status = "reserved";
            if ((current.status === "proposed" || quantity > current.quantity) && current.kind === "stock") {
                const line = prepareLine(await requirements(db, project, [resizing]), resizing);
                extra = `AND EXISTS (SELECT 1 FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=? AND t.name_key=?
                    WHERE c.id=1 AND (SELECT count(*) FROM sde_types n WHERE n.snapshot=c.snapshot AND n.name_key=t.name_key)=1)`;
                args = [line.typeId, line.nameKey];
            }
        }
        if (operation === "transfer") {
            assertEligible(project);
            if (current.kind !== "stock" || status !== "reserved" || current.planRevision !== project.plan_revision) {
                throw new Problem(409, "Transfer a reserved stock allocation from the approved revision.");
            }
            orderId = uuid(input.orderId, "order ID");
            const target = await db.prepare(`SELECT id FROM project_tasks WHERE corporation=? AND project_id=? AND order_id=?`)
                .bind(...key(project), orderId).first();
            taskId = target?.id;
            if (!taskId || (current.taskId && current.taskId !== taskId)) throw new Problem(409, "Choose a compatible work order linked to this project task.");
        }
        if (operation === "consume") {
            const [task] = taskId ? await tasksFor(db, project.corporation, [project.id], { reservations: false, taskId }) : [];
            if (status !== "reserved" || !task || actualStatus(task) !== "completed" || (current.kind === "stock" && task.order)) {
                throw new Problem(409, "Confirm fulfillment on the associated task before settling this allocation.");
            }
            status = current.kind === "original" ? "released" : "consumed";
        }
        extra += ` AND EXISTS (SELECT 1 FROM resource_allocations WHERE corporation=? AND id=? AND status=? AND quantity=? AND order_id IS NULL)`;
        args.push(project.corporation, id, current.status, current.quantity);
        commands = (scope, now) => [db.prepare(`UPDATE resource_allocations SET status=?,quantity=?,task_id=?,order_id=?,actor=?,actor_name=?,
            action=?,reason=?,updated_at=?,request_id=? WHERE corporation=? AND id=? AND ${TOKEN}`).bind(status, quantity, taskId, orderId,
            member.pilot, member.name, operation, reason, now, request, project.corporation, id, ...scope)];
    }
    try {
        await commit(db, project, member, `allocation_${operation}`, { requestId: request, reason }, {}, (scope, now) => [
            ...commands(scope, now), db.prepare(`INSERT INTO allocation_requests SELECT corporation,id,?,?,revision,
                (SELECT json_group_array(json_object('id',a.id,'kind',a.kind,'typeId',a.type_id,'quantity',a.quantity,'status',a.status,'orderId',a.order_id))
                    FROM resource_allocations a WHERE a.corporation=p.corporation AND a.project_id=p.id AND a.request_id=?)
                FROM corporate_projects p WHERE corporation=? AND id=? AND mutation=?`).bind(request, digest, request, ...scope)
        ], extra, args);
    } catch (error) {
        const result = await replay(db, project, request, digest);
        if (result) return result;
        if (/allocation conflict|UNIQUE constraint failed|NOT NULL constraint failed: corporate_projects\.mutation/i.test(error.message)) {
            throw new Problem(409, "Allocation conflicts with available stock, blueprint capacity, or the approved requirement. Refresh availability.");
        }
        throw error;
    }
    return replay(db, project, request, digest);
}

export async function allocationHistory(db, project, before) {
    const { results } = await db.prepare(`SELECT sequence,allocation_id AS allocationId,actor,actor_name AS actorName,action,reason,at,previous,resulting
        FROM allocation_history WHERE corporation=? AND project_id=? AND sequence<? ORDER BY sequence DESC LIMIT 51`).bind(...key(project), before).all();
    return { items: results.slice(0, 50).map(row => ({ ...row, previous: JSON.parse(row.previous), resulting: JSON.parse(row.resulting) })),
        nextBefore: results.length > 50 ? results[49].sequence : null };
}
