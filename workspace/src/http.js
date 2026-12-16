export class Problem extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function json(value, status = 200, headers = {}) {
    return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function body(request, maxLength = 4096) {
    if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
        throw new Problem(415, "Send a JSON request.");
    }
    const text = await request.text();
    if (text.length > maxLength) throw new Problem(413, "Request too large.");
    try {
        const data = JSON.parse(text);
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch {
        // All malformed payloads use the same response.
    }
    throw new Problem(400, "Invalid request.");
}
