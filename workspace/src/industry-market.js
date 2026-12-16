import { decimal, formatDecimal } from "./industrial-math.js";
import { priceText } from "./industry-cache.js";
import { whole } from "./production-facilities.js";
import { boundedText, Problem } from "./http.js";
import { esiHeaders } from "./esi-request.js";

const forge = 10000002;
const epoch = "1970-01-01T00:00:00.000Z";
const iso = (value, fallback) => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : fallback;

export function marketRegion(value) {
    return value == null ? null : whole(value, 1, 2147483647, "market region ID");
}

export async function marketQuotes(db, region, types, now) {
    if (region === null) return new Map();
    const { results } = await db.prepare(`SELECT q.type_id AS typeId,q.bid,q.ask,q.pages,q.source_at AS sourceAt,
        q.checked_at AS checkedAt,q.expires_at AS expiresAt FROM json_each(?) types
        CROSS JOIN industry_market_quotes q ON q.region=? AND q.type_id=types.value WHERE q.pages>0`)
        .bind(JSON.stringify(types), region).all();
    return new Map(results.map(row => [row.typeId, { ...row, region, stale: row.expiresAt <= now }]));
}

export async function refreshMarketQuote(db, region, typeId, fetcher = fetch, time = Date.now()) {
    region = whole(region, 1, 2147483647, "market region ID");
    typeId = whole(typeId, 1, 2147483647, "market item type ID");
    if (region !== forge) throw new Problem(400, "Live quote refresh supports The Forge (10000002).");
    if (!await db.prepare(`SELECT t.type_id FROM sde_catalog c JOIN sde_types t ON t.snapshot=c.snapshot AND t.type_id=?
        WHERE c.id=1 AND t.published=1`).bind(typeId).first()) {
        throw new Problem(400, "Choose a published item from the active SDE catalog.");
    }
    const now = new Date(time).toISOString();
    const lease = new Date(time + 120000).toISOString();
    const result = async outcome => ({ outcome, quote: (await marketQuotes(db, region, [typeId], now)).get(typeId) ?? null });
    const current = await db.prepare(`SELECT 1 FROM industry_market_quotes WHERE region=? AND type_id=? AND
        (expires_at>? OR retry_after>?)`).bind(region, typeId, now, now).first();
    if (current) return result("cached-or-refreshing");
    const window = Math.floor(time / 60000);
    const [budget, claimed] = await db.batch([
        db.prepare(`INSERT INTO workspace_request_limits VALUES ('market-refresh',?,1)
            ON CONFLICT(scope) DO UPDATE SET window=excluded.window,
                requests=CASE WHEN window<excluded.window THEN 1 ELSE requests+1 END
            WHERE window<excluded.window OR (window=excluded.window AND requests<6) RETURNING requests`).bind(window),
        db.prepare(`INSERT INTO industry_market_quotes (region,type_id,source_at,checked_at,expires_at,retry_after)
        SELECT ?,?,?,?,?,? WHERE changes()=1 ON CONFLICT(region,type_id) DO UPDATE SET retry_after=excluded.retry_after
        WHERE expires_at<=? AND (retry_after IS NULL OR retry_after<=?) RETURNING pages,etag`)
            .bind(region, typeId, epoch, epoch, epoch, lease, now, now)
    ]);
    if (!budget.results.length) return result("rate-limited");
    const existing = claimed.results[0];
    if (!existing) return result("cached-or-refreshing");
    const fallbackExpiry = new Date(time + 300000).toISOString();
    let expiresAt = fallbackExpiry;
    let sourceAt = now;
    let pageCount = 1;
    let etag = null;
    let bid = null;
    let ask = null;
    let count = 0;
    const timeout = AbortSignal.timeout(15000);
    try {
        for (let page = 1; page <= pageCount; page++) {
            const headers = { ...esiHeaders };
            if (page === 1 && existing.pages === 1 && existing.etag) headers["If-None-Match"] = existing.etag;
            const response = await fetcher(`https://esi.evetech.net/markets/${region}/orders/?order_type=all&type_id=${typeId}&page=${page}`,
                { headers, signal: timeout, redirect: "error" });
            const expires = iso(response.headers.get("Expires"), fallbackExpiry);
            expiresAt = page === 1 || expires < expiresAt ? expires : expiresAt;
            const modified = iso(response.headers.get("Last-Modified"), now);
            sourceAt = page === 1 || modified < sourceAt ? modified : sourceAt;
            if (response.status === 304 && headers["If-None-Match"]) {
                await db.prepare(`UPDATE industry_market_quotes SET checked_at=?,expires_at=?,retry_after=NULL
                    WHERE region=? AND type_id=? AND retry_after=?`).bind(now, expires > now ? expires : lease, region, typeId, lease).run();
                return result("unchanged");
            }
            if (!response.ok) {
                const retry = response.headers.get("Retry-After");
                const retryAt = /^\d+$/.test(retry ?? "") ? new Date(time + Math.min(Number(retry), 86400) * 1000).toISOString() : iso(retry, lease);
                if (retryAt > lease) await db.prepare("UPDATE industry_market_quotes SET retry_after=? WHERE region=? AND type_id=? AND retry_after=?")
                    .bind(retryAt, region, typeId, lease).run();
                return result("unavailable");
            }
            const pages = Number(response.headers.get("X-Pages") ?? 1);
            if (!Number.isInteger(pages) || pages < 1 || pages > 12 || (page > 1 && pages !== pageCount)) return result("book-incomplete");
            if (page === 1) {
                pageCount = pages;
                etag = pages === 1 ? response.headers.get("ETag") : null;
            }
            const rows = JSON.parse(await boundedText(response, 1000000), (key, value, context) =>
                key === "price" ? priceText(context?.source ?? String(value)) : value);
            if (!Array.isArray(rows) || (count += rows.length) > 20000) return result("book-incomplete");
            for (const row of rows) {
                if (row?.type_id !== typeId || typeof row.is_buy_order !== "boolean" || row.price == null ||
                    !Number.isSafeInteger(row.volume_remain) || row.volume_remain < 0) return result("book-incomplete");
                if (row.volume_remain === 0) continue;
                const price = decimal(row.price, "market order price");
                if (row.is_buy_order) bid = bid === null || price > bid ? price : bid;
                else ask = ask === null || price < ask ? price : ask;
            }
        }
        await db.prepare(`UPDATE industry_market_quotes SET bid=?,ask=?,pages=?,etag=?,source_at=?,checked_at=?,expires_at=?,retry_after=NULL
            WHERE region=? AND type_id=? AND retry_after=?`).bind(bid === null ? null : formatDecimal(bid), ask === null ? null : formatDecimal(ask),
            pageCount, etag, sourceAt, now, expiresAt > now ? expiresAt : lease, region, typeId, lease).run();
        return result("updated");
    } catch {
        return result("unavailable");
    }
}
