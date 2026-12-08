import { describe, expect, it } from "vitest";
import type { Config } from "./config.js";
import type { OpencodeClient, SessionInfo, SessionMessage } from "./opencode/client.js";
import { checkStructured, extractJson, Job, Runner, type Host } from "./runner.js";

const config: Config = {
  defaultModel: "test/model",
  defaultPermissionMode: "default",
  pure: true,
  opencodeBin: "opencode",
  maxConcurrent: 8,
  maxResultChars: 80_000,
};

const host: Host = { askPermission: async () => ({ reply: "reject" }) };

/** Minimal client standing in for a session opencode still has on disk. */
class FakeClient {
  session: SessionInfo | undefined = {
    id: "ses_1",
    title: "adopted",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/tmp/ocsa-adopt" },
  };
  messages: SessionMessage[] = [];

  async getSession(): Promise<SessionInfo> {
    if (!this.session) throw new Error("opencode GET /api/session/ses_1: 404 not found");
    return this.session;
  }

  async recentMessages(): Promise<SessionMessage[]> {
    return this.messages;
  }

  async activeSessions(): Promise<Set<string>> {
    return new Set();
  }
}

const assistant = (text: string, completed: boolean): SessionMessage => ({
  id: "m1",
  type: "assistant",
  time: { created: 1, ...(completed && { completed: 2 }) },
  agent: "general",
  model: { providerID: "test", id: "model" },
  content: [{ type: "text", text }],
});

const user = (): SessionMessage => ({
  id: "m0",
  type: "user",
  time: { created: 1 },
  text: "hi",
});

const idle = (outcome: "succeeded" | "failed" | "interrupted"): SessionMessage => ({
  id: "m2",
  type: "idle",
  time: { created: 3 },
  outcome,
});

const adopt = (client: FakeClient, id = "ses_1") =>
  new Runner(config, async () => client as unknown as OpencodeClient, host).adopt(id);

describe("Runner.adopt", () => {
  it("adopts a session whose last run succeeded", async () => {
    const client = new FakeClient();
    client.messages = [user(), assistant("all done", true), idle("succeeded")];
    const job = await adopt(client);
    expect(job.status).toBe("completed");
    expect(job.result?.status).toBe("completed");
    expect(job.result?.text).toBe("all done");
    expect(job.result?.error).toBeUndefined();
  });

  it("adopts an unfinished assistant message as stopped", async () => {
    const client = new FakeClient();
    client.messages = [user(), assistant("partial", false)];
    const job = await adopt(client);
    expect(job.status).toBe("stopped");
    expect(job.result?.status).toBe("stopped");
    expect(job.result?.text).toBe("partial");
    expect(job.result?.error).toMatch(/^interrupted:/);
  });

  it("adopts a user message with no reply as stopped", async () => {
    const client = new FakeClient();
    client.messages = [user()];
    const job = await adopt(client);
    expect(job.status).toBe("stopped");
    expect(job.result?.error).toMatch(/^interrupted:/);
  });

  it("throws unknown agent when opencode has no such session", async () => {
    const client = new FakeClient();
    client.session = undefined;
    await expect(adopt(client, "nope")).rejects.toThrow("unknown agent nope");
  });

  it("returns the existing job without reloading it", async () => {
    const client = new FakeClient();
    const runner = new Runner(config, async () => client as unknown as OpencodeClient, host);
    client.messages = [user(), assistant("all done", true), idle("succeeded")];
    const first = await runner.adopt("ses_1");
    client.session = undefined;
    expect(await runner.adopt("ses_1")).toBe(first);
  });
});

/** A running job as `start` leaves it, registered on a runner backed by `client`. */
const running = (client: FakeClient) => {
  const runner = new Runner(config, async () => client as unknown as OpencodeClient, host);
  const job = new Job("ses_1", "probe", "/tmp/ocsa", "opencode-go/x", "default", []);
  const maps = runner as unknown as { jobs: Map<string, Job>; owners: Map<string, Job> };
  maps.jobs.set(job.id, job);
  maps.owners.set(job.id, job);
  return { runner, job };
};

describe("Runner errors before the first reply", () => {
  it("fails the run when execution fails without an assistant message", async () => {
    const client = new FakeClient();
    client.messages = [
      user(),
      {
        ...idle("failed"),
        error: { type: "provider.no-route", message: "Model unavailable: opencode-go/x" },
      },
    ];
    const { runner, job } = running(client);
    runner.handleEvent({
      type: "session.execution.failed",
      data: {
        sessionID: "ses_1",
        error: { type: "provider.no-route", message: "Model unavailable: opencode-go/x" },
      },
    });
    const result = await job.done;
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/^Model unavailable: opencode-go\/x\. Check/);
    expect(result.error).toContain("opencode auth login");
  });
});

describe("structured output", () => {
  const schema = {
    type: "object",
    properties: { answer: { type: "number" } },
    required: ["answer"],
  };

  it("extracts JSON from fenced or prose-wrapped answers", () => {
    expect(extractJson('{"answer": 5}')).toEqual({ answer: 5 });
    expect(extractJson('```json\n{"answer": 5}\n```')).toEqual({ answer: 5 });
    expect(extractJson('The answer is {"answer": 5} exactly.')).toEqual({ answer: 5 });
    expect(extractJson("no json here")).toBeUndefined();
  });

  it("validates against the schema", () => {
    expect(checkStructured('{"answer": 5}', schema)).toEqual({
      ok: true,
      value: { answer: 5 },
    });
    const bad = checkStructured('{"answer": "five"}', schema);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("/answer");
    expect(checkStructured("five", schema).ok).toBe(false);
  });
});
