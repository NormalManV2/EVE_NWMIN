import { formatDecimal, halfUp, SCALE } from "./industrial-math.js";
import { boundedText } from "./http.js";
import { esiHeaders } from "./esi-request.js";

const feeds = {
    prices: { path: "/markets/prices/", key: "type_id", fallbackMs: 3600000 },
    systems: { path: "/industry/systems/", key: "solar_system_id", fallbackMs: 3600000 }
};
const epoch = "1970-01-01T00:00:00.000Z";
const date = value => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export function priceText(input) {
    if (typeof input !== "string" || input.length > 130) return null;
    const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(input ?? "");
    if (!match) return null;
    const fraction = match[2] ?? "";
    const shift = 8 + Number(match[3] ?? 0) - fraction.length;
    if (Math.abs(shift) > 100) return null;
    const digits = BigInt(match[1] + fraction);
    const units = shift >= 0 ? digits * 10n ** BigInt(shift) : halfUp(digits, 10n ** BigInt(-shift));
    return units < SCALE * 10n ** 30n ? formatDecimal(units) : null;
}

function compact(feed, text) {
    const rows = JSON.parse(text, (key, value, context) => {
        if (!["adjusted_price", "average_price", "cost_index"].includes(key) || value === null) return value;
        const result = priceText(context?.source ?? String(value));
        if (result === null || typeof value !== "number") throw new Error("Invalid ESI reference value.");
        return result;
    });
    if (!Array.isArray(rows) || !rows.length) throw new Error("Invalid ESI reference data.");
    const result = {};
    for (const row of rows) {
        const id = row?.[feeds[feed].key];
        if (!Number.isSafeInteger(id) || id < 1 || Object.hasOwn(result, id)) throw new Error("Invalid ESI reference record.");
        result[id] = feed === "prices" ? [row.adjusted_price ?? null, row.average_price ?? null] :
            ["manufacturing", "reaction"].map(activity => row.cost_indices.find(index => index.activity === activity)?.cost_index ?? null);
    }
    const payload = JSON.stringify(result);
    if (payload.length > 1800000) throw new Error("ESI reference cache exceeds its storage limit.");
    return payload;
}

export async function referenceStatus(db, now = new Date().toISOString()) {
    const { results } = await db.prepare(`SELECT feed,source_at AS sourceAt,checked_at AS checkedAt,expires_at AS expiresAt,
        retry_after AS retryAfter FROM industry_reference_cache WHERE source_at<>? ORDER BY feed`).bind(epoch).all();
    return Object.fromEntries(Object.keys(feeds).map(feed => {
        const entry = results.find(row => row.feed === feed);
        return [feed, entry ? { ...entry, stale: entry.expiresAt <= now } : { missing: true }];
    }));
}

export async function refreshReference(db, fetcher = fetch, time = Date.now()) {
    const now = new Date(time).toISOString();
    const outcomes = await Promise.all(Object.entries(feeds).map(async ([feed, specification]) => {
        const lease = new Date(time + 120000).toISOString();
        const current = await db.prepare(`INSERT INTO industry_reference_cache VALUES (?,'{}',NULL,?,?,?,?)
            ON CONFLICT(feed) DO UPDATE SET retry_after=excluded.retry_after
            WHERE expires_at<=? AND (retry_after IS NULL OR retry_after<=?) RETURNING etag,source_at`)
            .bind(feed, epoch, epoch, epoch, lease, now, now).first();
        if (!current) return [feed, "cached-or-refreshing"];
        try {
            const headers = { "X-Compatibility-Date": "2026-06-01", "User-Agent": "WINTERCORE industry planner" };
            if (current.etag) headers["If-None-Match"] = current.etag;
            const response = await fetcher(`https://esi.evetech.net${specification.path}`, {
                headers: { ...headers, ...esiHeaders }, signal: AbortSignal.timeout(10000), redirect: "error" });
            const expires = date(response.headers.get("Expires")) ?? new Date(time + specification.fallbackMs).toISOString();
            const expiresAt = expires > now ? expires : lease;
            if (response.status === 304 && current.etag) {
                await db.prepare(`UPDATE industry_reference_cache SET checked_at=?,expires_at=?,retry_after=NULL
                    WHERE feed=? AND retry_after=?`).bind(now, expiresAt, feed, lease).run();
                return [feed, "unchanged"];
            }
            if (!response.ok || Number(response.headers.get("X-Pages") ?? 1) > 1) {
                const seconds = Number(response.headers.get("Retry-After"));
                const deadline = date(response.headers.get("Retry-After"));
                const retryAt = Number.isFinite(seconds) && seconds > 0 ? new Date(time + Math.min(seconds, 86400) * 1000).toISOString() : deadline;
                if (retryAt && retryAt > lease) await db.prepare("UPDATE industry_reference_cache SET retry_after=? WHERE feed=? AND retry_after=?")
                    .bind(retryAt, feed, lease).run();
                return [feed, "unavailable"];
            }
            const payload = compact(feed, await boundedText(response, 6000000));
            const sourceAt = date(response.headers.get("Last-Modified")) ?? now;
            await db.prepare(`UPDATE industry_reference_cache SET payload=?,etag=?,source_at=?,checked_at=?,expires_at=?,retry_after=NULL
                WHERE feed=? AND retry_after=?`).bind(payload, response.headers.get("ETag"), sourceAt, now, expiresAt, feed, lease).run();
            return [feed, "updated"];
        } catch {
            return [feed, "unavailable"];
        }
    }));
    return { feeds: await referenceStatus(db, now), outcomes: Object.fromEntries(outcomes) };
}

export async function industryReference(db, typeIds, systemIds, now) {
    // SQLite extracts only the IDs used by the current plan from the compact snapshots.
    const { results } = await db.prepare(`SELECT c.feed,c.expires_at AS expiresAt,c.source_at AS sourceAt,
        c.checked_at AS checkedAt,i.value AS id,json_extract(c.payload,'$."' || i.value || '"') AS value
        FROM industry_reference_cache c CROSS JOIN json_each(CASE WHEN c.feed='prices' THEN ? ELSE ? END) i
        WHERE c.source_at<>?`).bind(JSON.stringify(typeIds), JSON.stringify(systemIds), epoch).all();
    const data = { prices: new Map(), systems: new Map(), metadata: {} };
    for (const row of results) {
        const stale = row.expiresAt <= now;
        data.metadata[row.feed] = { stale, sourceAt: row.sourceAt, checkedAt: row.checkedAt, expiresAt: row.expiresAt };
        if (row.value != null) data[row.feed].set(row.id, { values: JSON.parse(row.value), stale });
    }
    return data;
}
