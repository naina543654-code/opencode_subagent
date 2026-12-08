/**
 * End-to-end smoke test: starts the MCP server over stdio and runs agents in a
 * temporary git repo (worktree isolation, default permission mode, permission
 * prompts auto-approved, resume, structured output, max_turns, background+stop).
 *
 * By default the model is a local mock OpenAI-compatible provider, so the
 * smoke test is deterministic, free, and needs no opencode login — only an
 * opencode v2 binary on PATH (or $OPENCODE_BIN). Pass a real provider/model
 * to run against it instead (uses your real opencode login):
 *
 *   pnpm smoke                 # mock model
 *   pnpm smoke opencode-go/deepseek-v4.1-flash
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const realModel = process.argv[2];
const repo = mkdtempSync(join(tmpdir(), "ocsa-smoke-"));
const sh = (...args: string[]) => execFileSync("git", args, { cwd: repo });
sh("init", "-q", "-b", "main");
writeFileSync(join(repo, "README.md"), "# smoke\n");
sh("add", ".");
sh("-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "commit", "-qm", "init");

// ---- mock model -------------------------------------------------------------
// Scripted by prompt markers. Each request is one model turn; tool results
// come back as role:"tool" messages, which is how the script advances.
let schemaAttempts = 0;
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
      return;
    }
    const parsed = JSON.parse(body || "{}") as {
      messages?: { role: string; content?: unknown }[];
    };
    const messages = parsed.messages ?? [];
    const userText = messages
      .filter((m) => m.role === "user")
      .map((m) => String(m.content))
      .join("\n");
    const toolResults = messages.filter((m) => m.role === "tool").length;
    const chunk = (delta: unknown, finish: string | null = null) => ({
      id: "chatcmpl-smoke",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-1",
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    const toolCall = (name: string, args: Record<string, unknown>) => [
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${toolResults + 1}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      }),
      chunk({}, "tool_calls"),
    ];
    const reply = (text: string) => [
      chunk({ role: "assistant", content: text }),
      chunk({}, "stop"),
    ];
    let chunks: unknown[];
    if (userText.includes("hello.txt") && toolResults === 0) {
      chunks = toolCall("write", { path: "hello.txt", content: "hi" });
    } else if (userText.includes("hello.txt") && toolResults === 1) {
      chunks = toolCall("shell", {
        command:
          "git add hello.txt && git -c user.name=smoke -c user.email=smoke@example.com commit -m hello",
      });
    } else if (userText.includes("JSON Schema")) {
      // First answer is invalid on purpose, to exercise the repair turn.
      chunks = reply(schemaAttempts++ === 0 ? '{"answer": "five"}' : '{"answer": 5}');
    } else if (userText.includes("separate shell calls")) {
      chunks = toolCall("shell", { command: `echo ${toolResults + 1}` });
    } else if (userText.includes("Slow task") && toolResults === 0) {
      chunks = toolCall("shell", {
        command: process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60",
      });
    } else {
      chunks = reply("DONE");
    }
    const usage = {
      id: "chatcmpl-smoke",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-1",
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      [...chunks, usage].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n",
    );
  });
});

const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  CLAUDE_PROJECT_DIR: repo,
};
if (!realModel) {
  await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const port = (mock.address() as { port: number }).port;
  writeFileSync(
    join(repo, "opencode.jsonc"),
    JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      providers: {
        mock: {
          name: "Mock",
          env: ["MOCK_KEY"],
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${port}/v1` },
          models: { "mock-1": { name: "Mock 1" } },
        },
      },
    }),
  );
  sh("add", ".");
  sh("-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "commit", "-qm", "mock");
  const home = mkdtempSync(join(tmpdir(), "ocsa-smoke-home-"));
  const configPath = join(home, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      defaultModel: "mock/mock-1",
      opencodeBin: process.env.OPENCODE_BIN ?? "opencode",
    }),
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    MOCK_KEY: "test",
    OPENCODE_SUBAGENT_CONFIG: configPath,
  });
}

// ---- MCP client -------------------------------------------------------------
const client = new Client(
  { name: "smoke", version: "0" },
  { capabilities: { elicitation: {}, roots: { listChanged: false } } },
);
client.setRequestHandler(ElicitRequestSchema, async (req) => {
  console.log("[elicitation]", req.params.message.split("\n").slice(0, 2).join(" | "));
  return { action: "accept", content: { decision: "once" } };
});
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, "..", "dist", "index.js")],
    cwd: join(import.meta.dirname, ".."),
    env,
    stderr: "inherit",
  }),
);

const out = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const call = (name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args }, undefined, {
    timeout: 600_000,
    onprogress: (p) => console.log("[progress]", p.message),
  });
const check = (label: string, condition: boolean) => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}`);
  if (!condition) process.exitCode = 1;
};

console.log(out(await call("list", {})));

const result = await call("agent", {
  description: "Write hello file",
  prompt:
    "Create a file hello.txt containing exactly 'hi', then run `git add hello.txt && git commit -m hello` " +
    "and answer with the word DONE.",
  isolation: "worktree",
  permission_mode: "default",
  ...(realModel && { model: realModel }),
});
console.log(out(result));
console.log("repo:", repo);
console.log(execFileSync("git", ["branch", "-a"], { cwd: repo }).toString());
check("worktree agent completed", out(result).includes("status: completed"));
check("worktree kept with commit", out(result).includes("worktree: kept"));

const agentId = /agent_id: (\S+)/.exec(out(result))![1]!;
console.log("\n== send_message ==");
const resumed = out(
  await call("send_message", {
    agent_id: agentId,
    message: "Which file did you create? Reply with the filename only.",
  }),
);
console.log(resumed);
check("send_message resumed", resumed.includes("status: completed"));

console.log("\n== output_schema ==");
const structured = await call("agent", {
  description: "Add numbers",
  prompt: "What is 2+3?",
  permission_mode: "auto",
  output_schema: {
    type: "object",
    properties: { answer: { type: "number" } },
    required: ["answer"],
  },
  ...(realModel && { model: realModel }),
});
console.log(out(structured), "\nstructuredContent:", JSON.stringify(structured.structuredContent));
check(
  "structured output",
  (structured.structuredContent as { answer?: number } | undefined)?.answer === 5,
);

console.log("\n== max_turns ==");
const maxTurns = out(
  await call("agent", {
    description: "Many steps",
    prompt:
      "Run `echo 1`, then `echo 2`, then `echo 3`, then `echo 4` as four separate shell calls, one at a time, then summarize.",
    permission_mode: "auto",
    max_turns: 2,
    ...(realModel && { model: realModel }),
  }),
);
console.log(maxTurns);
check("max_turns status", maxTurns.includes("status: max_turns"));

console.log("\n== background + stop ==");
const bg = out(
  await call("agent", {
    description: "Slow task",
    prompt:
      process.platform === "win32"
        ? "Slow task: run `Start-Sleep -Seconds 60` with the shell tool, then say finished."
        : "Slow task: run `sleep 60` with the shell tool, then say finished.",
    permission_mode: "auto",
    run_in_background: true,
    ...(realModel && { model: realModel }),
  }),
);
console.log(bg);
const bgId = /agent (ses_\S+)/.exec(bg)![1]!;
console.log(out(await call("wait", { agent_id: bgId, timeout_seconds: 5 })));
const stopped = out(await call("stop", { agent_id: bgId }));
console.log(stopped);
check("stop status", stopped.includes("status: stopped"));
console.log(out(await call("list", {})).split("\n\n")[0]);
await client.close();
mock.close();
