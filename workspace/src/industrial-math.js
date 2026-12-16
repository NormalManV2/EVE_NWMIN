import { Problem } from "./http.js";

export const SCALE = 100000000n;
const CENT = SCALE / 100n;
export const ceil = (n, d) => (n + d - 1n) / d;
export const halfUp = (n, d) => (n * 2n + d) / (d * 2n);

export function decimal(value, label, max = null) {
    if (typeof value !== "string" || !/^\d{1,30}(?:\.\d{1,8})?$/.test(value)) {
        throw new Problem(400, `Enter ${label} as a decimal with up to eight fractional digits.`);
    }
    const [whole, fraction = ""] = value.split(".");
    const units = BigInt(whole) * SCALE + BigInt(fraction.padEnd(8, "0"));
    if (max !== null && units > max) throw new Problem(400, `${label} exceeds its permitted range.`);
    return units;
}

export function formatDecimal(amount) {
    const sign = amount < 0n ? "-" : "";
    const abs = amount < 0n ? -amount : amount;
    const fraction = String(abs % SCALE).padStart(8, "0").replace(/0+$/, "").padEnd(2, "0");
    return `${sign}${abs / SCALE}.${fraction}`;
}

export const roundISK = amount => halfUp(amount, CENT) * CENT;
export const percent = value => decimal(value, "percentage", 100n * SCALE);
const ratio = (n, d) => ({ n, d });
const product = factors => factors.reduce((result, factor) => ratio(result.n * factor.n, result.d * factor.d), ratio(1n, 1n));
const reduction = value => ratio(100n * SCALE - value, 100n * SCALE);

export function modifiers(activity, batch, facility, rig, skills) {
    const manufacturing = activity === "manufacturing";
    const me = manufacturing ? batch.me : null;
    const te = manufacturing ? (batch.te ?? 0) : null;
    const rigReduction = value => ratio(100n * SCALE * SCALE - percent(value ?? "0") *
        decimal(rig?.securityMultiplier ?? "1", "rig security multiplier"), 100n * SCALE * SCALE);
    const material = product([reduction(BigInt(me ?? 0) * SCALE), reduction(percent(facility?.materialReduction ?? "0")),
        rigReduction(rig?.materialReduction)]);
    const skillFactors = manufacturing ? [4 * skills.industry, 3 * skills.advancedIndustry] : [4 * skills.reactions];
    const time = product([reduction(BigInt(te ?? 0) * SCALE), reduction(percent(facility?.timeReduction ?? "0")),
        rigReduction(rig?.timeReduction), ...skillFactors.map(value => reduction(BigInt(value) * SCALE))]);
    return { material, time, me, te };
}

export function materialForJob(unitsPerRun, runs, modifier) {
    const twoDecimals = halfUp(BigInt(unitsPerRun) * BigInt(runs) * modifier.n * 100n, modifier.d);
    const units = ceil(twoDecimals, 100n);
    return units < BigInt(runs) ? BigInt(runs) : units;
}

export const durationForJob = (seconds, runs, modifier) => ceil(BigInt(seconds) * BigInt(runs) * modifier.n, modifier.d);

export function jobRunLimit(seconds, modifier, configured) {
    const perRunNumerator = BigInt(seconds) * modifier.n;
    if (!perRunNumerator) return configured;
    const thirtyDays = 2592000n * modifier.d / perRunNumerator;
    return Math.min(configured, Number(thirtyDays > 0n ? thirtyDays : 1n));
}
