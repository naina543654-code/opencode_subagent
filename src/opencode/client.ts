import type { ModelRef } from "../config.js";
import type { PermissionRule } from "../permissions.js";

/**
 * Minimal typed client for the opencode v2 HTTP API (`/api/...`), verified
 * against opencode 2.4.5. v1 (`opencode-ai`) speaks a different API and is
 * rejected at server start; see `startOpencodeServer`.
 */

export interface OpencodeEvent {
  type: string;
  /** Event payload; v2 calls this `data` (v1 used `properties`). */
  data: Record<string, unknown>;
  location?: { directory?: string };
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface StructuredError {
  type: string;
  message: string;
  status?: number;
  retryAfterMs?: number;
}

export type MessageContent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text?: string }
  | {
      type: "tool";
      id: string;
      name: string;
      state: {
        status: string;
        input?: Record<string, unknown>;
        error?: StructuredError;
        metadata?: Record<string, unknown>;
      };
    };

export interface SessionMessage {
  id: string;
  type: string;
  time: { created: number; completed?: number };
  /** User/synthetic messages. */
  text?: string;
  /** Assistant messages. */
  agent?: string;
  model?: ModelRef;
  content?: MessageContent[];
  finish?: string;
  cost?: number;
  tokens?: TokenUsage;
  error?: StructuredError;
  /** Idle marker messages: how the last run ended. */
  outcome?: "succeeded" | "failed" | "interrupted";
  metadata?: Record<string, unknown>;
}

export interface SessionInfo {
  id: string;
  parentID?: string;
  agent?: string;
  model?: ModelRef;
  cost: number;
  tokens: TokenUsage;
  outcome?: "succeeded" | "failed" | "interrupted";
  time: { created: number; updated: number; busy?: number; idle?: number };
  title?: string;
  metadata?: Record<string, unknown>;
  permissions?: PermissionRule[];
  location: { directory: string };
}

export interface AgentInfo {
  id: string;
  name: string;
  mode: "subagent" | "primary" | "all";
  description?: string;
  hidden: boolean;
  permissions: PermissionRule[];
}

export interface CreateSessionBody {
  title?: string;
  agent?: string;
  model?: ModelRef;
  location: { directory: string };
  permissions?: PermissionRule[];
  metadata?: Record<string, unknown>;
  parentID?: string;
}

export class OpencodeClient {
  private readonly auth: string;

  constructor(
    readonly baseUrl: string,
    password: string,
  ) {
    this.auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(path, this.baseUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: {
        authorization: this.auth,
        ...(opts.body !== undefined && { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`opencode ${method} ${url.pathname}: ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Server version/pid. Unlike most v2 routes this one has no `data` envelope. */
  info(): Promise<{ version: string; pid: number }> {
    return this.request("GET", "/api/info");
  }

  async createSession(body: CreateSessionBody): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>("POST", "/api/session", { body });
    return res.data;
  }

  async getSession(sessionID: string): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionID)}`,
    );
    return res.data;
  }

  /** Replaces the session's permission rules (used when resuming after a restart). */
  async setPermissions(sessionID: string, permissions: PermissionRule[]): Promise<void> {
    await this.request("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, {
      body: { permissions },
    });
  }

  /**
   * Attaches a durable instruction entry (the Claude agent definition prompt).
   * v2 prompts have no `system` field; entries are announced to the model as
   * context at the next step boundary.
   */
  async setInstructions(sessionID: string, key: string, value: string): Promise<void> {
    await this.request(
      "PUT",
      `/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${encodeURIComponent(key)}`,
      { body: { value } },
    );
  }

  /** Queues a user message and starts the agent; returns once queued, not when done. */
  async prompt(sessionID: string, text: string): Promise<void> {
    await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      body: { text },
    });
  }

  async interrupt(sessionID: string): Promise<boolean> {
    const res = await this.request<{ interrupted: boolean }>(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/interrupt`,
    );
    return res.interrupted;
  }

  /** The newest messages, oldest first. */
  async recentMessages(sessionID: string, limit = 50): Promise<SessionMessage[]> {
    const res = await this.request<{ data: SessionMessage[] }>(
      "GET",
      `/api/session/${encodeURIComponent(sessionID)}/message`,
      { query: { limit: String(limit), order: "desc" } },
    );
    return res.data.toReversed();
  }

  /** Sessions whose agent is running right now in this server process. */
  async activeSessions(): Promise<Set<string>> {
    const res = await this.request<{ data: Record<string, { type: string }> }>(
      "GET",
      "/api/session/active",
    );
    return new Set(Object.keys(res.data));
  }

  /**
   * Agents registered for a directory. A freshly started server answers with
   * an empty list until location services finish booting, so callers that
   * need the real list should retry while it is empty.
   */
  async agents(directory: string): Promise<AgentInfo[]> {
    const res = await this.request<{ data: AgentInfo[] }>("GET", "/api/agent", {
      query: { "location[directory]": directory },
    });
    return res.data;
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { body: { decision, ...(message && { message }) } },
    );
  }

  /** Dismisses a pending form (e.g. a `question` tool call) so the session unblocks. */
  async cancelForm(sessionID: string, formID: string): Promise<void> {
    await this.request(
      "DELETE",
      `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`,
    );
  }

  /**
   * Streams `/api/event` until `signal` aborts, reconnecting on failure.
   * `onConnect` fires after each (re)connect so callers can resync missed state.
   * The stream is volatile by contract: events during a disconnect are lost,
   * which is why the runner also polls `activeSessions`.
   */
  async streamEvents(
    onEvent: (event: OpencodeEvent) => void,
    signal: AbortSignal,
    onConnect?: () => void,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        const res = await fetch(new URL("/api/event", this.baseUrl), {
          headers: { authorization: this.auth, accept: "text/event-stream" },
          signal,
        });
        if (!res.ok || !res.body) throw new Error(`event stream: ${res.status}`);
        onConnect?.();
        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk as Uint8Array, { stream: true });
          // SSE frames are separated by a blank line; tolerate CRLF too.
          let match: RegExpExecArray | null;
          while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
            const frame = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            const data = frame
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const parsed = parseEvent(data);
            if (parsed) onEvent(parsed);
          }
        }
      } catch {
        if (signal.aborted) return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function parseEvent(data: string): OpencodeEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return undefined;
  }
  const obj = raw as {
    type?: string;
    data?: Record<string, unknown>;
    location?: { directory?: string };
  };
  if (typeof obj.type !== "string") return undefined;
  return { type: obj.type, data: obj.data ?? {}, location: obj.location };
}
