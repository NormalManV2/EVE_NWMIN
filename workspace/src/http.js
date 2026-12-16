export class Problem extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function json(value, status = 200, headers = {}) {
    return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export async function boundedText(message, maxBytes) {
    const length = message.headers.get("Content-Length");
    if (/^\d+$/.test(length ?? "") && Number(length) > maxBytes) throw new Problem(413, "Request too large.");
    if (!message.body) return "";
    const reader = message.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return text + decoder.decode();
            size += value.byteLength;
            if (size > maxBytes) throw new Problem(413, "Request too large.");
            text += decoder.decode(value, { stream: true });
        }
    } catch (error) {
        // Stop the source even when it has no declared length or sends invalid UTF-8.
        void reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
}

export async function body(request, maxBytes = 4096) {
    if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        throw new Problem(415, "Send a JSON request.");
    }
    try {
        const data = JSON.parse(await boundedText(request, maxBytes));
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
    } catch (error) {
        if (error instanceof Problem) throw error;
    }
    throw new Problem(400, "Invalid request.");
}
