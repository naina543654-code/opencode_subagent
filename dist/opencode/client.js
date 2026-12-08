export class OpencodeClient {
    baseUrl;
    auth;
    constructor(baseUrl, password) {
        this.baseUrl = baseUrl;
        this.auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    }
    async request(method, path, opts = {}) {
        const url = new URL(path, this.baseUrl);
        for (const [k, v] of Object.entries(opts.query ?? {}))
            url.searchParams.set(k, v);
        const res = await fetch(url, {
            method,
            headers: {
                authorization: this.auth,
                ...(opts.body !== undefined && { "content-type": "application/json" }),
            },
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        });
        const text = await res.text();
        if (!res.ok)
            throw new Error(`opencode ${method} ${url.pathname}: ${res.status} ${text}`);
        return (text ? JSON.parse(text) : undefined);
    }
    /** Server version/pid. Unlike most v2 routes this one has no `data` envelope. */
    info() {
        return this.request("GET", "/api/info");
    }
    async createSession(body) {
        const res = await this.request("POST", "/api/session", { body });
        return res.data;
    }
    async getSession(sessionID) {
        const res = await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}`);
        return res.data;
    }
    /** Replaces the session's permission rules (used when resuming after a restart). */
    async setPermissions(sessionID, permissions) {
        await this.request("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, {
            body: { permissions },
        });
    }
    /**
     * Attaches a durable instruction entry (the Claude agent definition prompt).
     * v2 prompts have no `system` field; entries are announced to the model as
     * context at the next step boundary.
     */
    async setInstructions(sessionID, key, value) {
        await this.request("PUT", `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(key)}`, { body: { value } });
    }
    /** Queues a user message and starts the agent; returns once queued, not when done. */
    async prompt(sessionID, text) {
        await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
            body: { text },
        });
    }
    async interrupt(sessionID) {
        const res = await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`);
        return res.interrupted;
    }
    /** The newest messages, oldest first. */
    async recentMessages(sessionID, limit = 50) {
        const res = await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/message`, { query: { limit: String(limit), order: "desc" } });
        return res.data.toReversed();
    }
    /** Sessions whose agent is running right now in this server process. */
    async activeSessions() {
        const res = await this.request("GET", "/api/session/active");
        return new Set(Object.keys(res.data));
    }
    /**
     * Agents registered for a directory. A freshly started server answers with
     * an empty list until location services finish booting, so callers that
     * need the real list should retry while it is empty.
     */
    async agents(directory) {
        const res = await this.request("GET", "/api/agent", {
            query: { "location[directory]": directory },
        });
        return res.data;
    }
    async replyPermission(sessionID, requestID, decision, message) {
        await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, { body: { decision, ...(message && { message }) } });
    }
    /** Dismisses a pending form (e.g. a `question` tool call) so the session unblocks. */
    async cancelForm(sessionID, formID) {
        await this.request("DELETE", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`);
    }
    /**
     * Streams `/api/event` until `signal` aborts, reconnecting on failure.
     * `onConnect` fires after each (re)connect so callers can resync missed state.
     * The stream is volatile by contract: events during a disconnect are lost,
     * which is why the runner also polls `activeSessions`.
     */
    async streamEvents(onEvent, signal, onConnect) {
        while (!signal.aborted) {
            try {
                const res = await fetch(new URL("/api/event", this.baseUrl), {
                    headers: { authorization: this.auth, accept: "text/event-stream" },
                    signal,
                });
                if (!res.ok || !res.body)
                    throw new Error(`event stream: ${res.status}`);
                onConnect?.();
                const decoder = new TextDecoder();
                let buffer = "";
                for await (const chunk of res.body) {
                    buffer += decoder.decode(chunk, { stream: true });
                    // SSE frames are separated by a blank line; tolerate CRLF too.
                    let match;
                    while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
                        const frame = buffer.slice(0, match.index);
                        buffer = buffer.slice(match.index + match[0].length);
                        const data = frame
                            .split(/\r?\n/)
                            .filter((l) => l.startsWith("data:"))
                            .map((l) => l.slice(5).trimStart())
                            .join("\n");
                        if (!data)
                            continue;
                        const parsed = parseEvent(data);
                        if (parsed)
                            onEvent(parsed);
                    }
                }
            }
            catch {
                if (signal.aborted)
                    return;
            }
            await new Promise((r) => setTimeout(r, 500));
        }
    }
}
function parseEvent(data) {
    let raw;
    try {
        raw = JSON.parse(data);
    }
    catch {
        return undefined;
    }
    const obj = raw;
    if (typeof obj.type !== "string")
        return undefined;
    return { type: obj.type, data: obj.data ?? {}, location: obj.location };
}
//# sourceMappingURL=client.js.map