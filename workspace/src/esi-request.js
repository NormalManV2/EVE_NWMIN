import { boundedText, Problem } from "./http.js";

export const esiHeaders = { "X-Compatibility-Date": "2026-06-01", "User-Agent": "WINTERCORE/2.0 (EVE_NWMIN)" };

export async function identityJson(url, options, message, failedStatus = 503) {
    try {
        const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
        if (!response.ok) {
            const unavailable = response.status >= 500 || response.status === 429;
            throw new Problem(unavailable ? 503 : failedStatus, message);
        }
        return JSON.parse(await boundedText(response, 1000000));
    } catch (error) {
        if (error instanceof Problem && [401, 503].includes(error.status)) throw error;
        throw new Problem(503, message);
    }
}
