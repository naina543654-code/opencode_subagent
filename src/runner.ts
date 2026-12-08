import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AgentDefinition } from "./agents.js";
import { toOpencodeTools } from "./agents.js";
import { parseModel, type Config, type ModelRef } from "./config.js";
import type {
  OpencodeClient,
  OpencodeEvent,
  SessionInfo,
  SessionMessage,
  StructuredError,
} from "./opencode/client.js";
import { buildRuleset, loadClaudePermissions, type PermissionMode } from "./permissions.js";
import {
  createWorktree,
  finalizeWorktree,
  type Worktree,
  type WorktreeOutcome,
} from "./worktree.js";

/** Longest provider backoff to sit through before failing the run instead. */
const MAX_RETRY_BACKOFF_MS = 2 * 60_000;

export type JobStatus = "running" | "completed" | "failed" | "stopped" | "max_turns";

/** A pending opencode v2 permission request (`permission.asked` event data). */
export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  message?: string;
}

export type PermissionReply = { reply: "once" | "always" | "reject"; message?: string };

/** Bridges opencode to the MCP client: permission prompts and progress lines. */
export interface Host {
  askPermission(job: Job, request: PermissionRequest): Promise<PermissionReply>;
}

export interface Usage {
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  agentId: string;
  status: JobStatus;
  text: string;
  structured?: unknown;
  error?: string;
  turns: number;
  usage: Usage;
  model: string;
  durationMs: number;
  worktree?: WorktreeOutcome;
  fullOutputPath?: string;
}

export interface StartOptions {
  description: string;
  prompt: string;
  cwd: string;
  definition?: AgentDefinition;
  /** opencode agent (`general`, `explore`, `build`, `plan`, or a user-defined one). */
  opencodeAgent?: string;
  model?: string;
  permissionMode?: PermissionMode;
  isolation?: "worktree";
  tools?: string[];
  disallowedTools?: string[];
  maxTurns?: number;
  effort?: string;
  schema?: Record<string, unknown>;
}

/** Tools subagents never get, matching native behaviour (no nested agents, no user questions). */
const ALWAYS_DISABLED = ["subagent", "question"];

/**
 * Tool ids opencode v2 presents to the model, used to turn a Claude-style
 * allowlist into deny rules (v2 has no tool-list endpoint). `execute` is
 * opencode's code-mode tool; it is denied under an allowlist unless listed,
 * since code mode can call other tools.
 */
const KNOWN_TOOL_IDS = [
  "edit",
  "write",
  "shell",
  "read",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "skill",
  "subagent",
  "question",
  "execute",
  "browser",
];

/** Error for an agent adopted from disk whose last run never finished (the server restarted). */
const INTERRUPTED =
  'interrupted: the MCP server restarted while this agent was running. Continue it with send_message (e.g. "continue").';

/** Session metadata key under which this server records how to adopt the agent later. */
const METADATA_KEY = "opencode-subagent-mcp";

interface JobMetadata {
  description?: string;
  model?: string;
  permissionMode?: PermissionMode;
  repoCwd?: string;
  worktree?: Worktree;
}

export class Job {
  readonly id: string;
  status: JobStatus = "running";
  turns = 0;
  readonly startedAt = Date.now();
  finishedAt?: number;
  result?: RunResult;
  /** Progress sink of whichever MCP call is currently waiting on this job. */
  onProgress?: (message: string) => void;

  /** Server-side creation time floor for messages that belong to the current run. */
  promptedAt = 0;
  /** Session usage totals before the current run; usage is reported as the delta. */
  usageBase: Usage = emptyUsage();
  maxTurns?: number;
  hitMaxTurns = false;
  stopped = false;
  lastError?: string;
  schema?: Record<string, unknown>;
  schemaRetryUsed = false;
  readonly seenSteps = new Set<string>();
  readonly toolNames = new Map<string, string>();
  private settle!: (r: RunResult) => void;
  done!: Promise<RunResult>;

  constructor(
    id: string,
    readonly description: string,
    public directory: string,
    readonly model: string,
    readonly permissionMode: PermissionMode,
    readonly ruleset: ReturnType<typeof buildRuleset>,
    public worktree?: Worktree,
    readonly repoCwd?: string,
  ) {
    this.id = id;
    this.reset();
  }

  reset(): void {
    this.status = "running";
    this.turns = 0;
    this.hitMaxTurns = false;
    this.stopped = false;
    this.lastError = undefined;
    this.schemaRetryUsed = false;
    this.finishedAt = undefined;
    this.seenSteps.clear();
    this.done = new Promise((resolve) => (this.settle = resolve));
  }

  finish(result: RunResult): void {
    this.status = result.status;
    this.result = result;
    this.finishedAt = Date.now();
    this.settle(result);
  }
}

export class Runner {
  private readonly jobs = new Map<string, Job>();
  /** Session id (including opencode child sessions) → owning job. */
  private readonly owners = new Map<string, Job>();
  private readonly handledPermissions = new Set<string>();
  private readonly handledForms = new Set<string>();
  private readonly finalizing = new Set<string>();
  private poller?: NodeJS.Timeout;

  constructor(
    private readonly config: Config,
    private readonly client: () => Promise<OpencodeClient>,
    private readonly host: Host,
  ) {}

  list(): Job[] {
    return [...this.jobs.values()];
  }

  private running(): number {
    return this.list().filter((j) => j.status === "running").length;
  }

  async start(opts: StartOptions): Promise<Job> {
    if (this.running() >= this.config.maxConcurrent) {
      throw new Error(`too many running agents (maxConcurrent=${this.config.maxConcurrent})`);
    }
    const oc = await this.client();
    const def = opts.definition;
    const isolation = opts.isolation ?? def?.isolation;
    const mode = opts.permissionMode ?? def?.permissionMode ?? this.config.defaultPermissionMode;
    const model = opts.model ?? def?.model ?? this.config.defaultModel;
    const modelRef = parseModel(model);
    const effort = opts.effort ?? def?.effort;
    if (effort) modelRef.variant = effort;
    const agent = opts.opencodeAgent ?? "general";

    const worktree = isolation
      ? await createWorktree(opts.cwd, `agent-${randomBytes(4).toString("hex")}`)
      : undefined;
    const directory = worktree?.cwd ?? opts.cwd;

    await this.assertAgentExists(oc, directory, agent);

    const ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(worktree?.repoRoot ?? opts.cwd),
      isolated: Boolean(worktree),
      disallowedTools: this.deniedPermissions({
        allow: opts.tools ?? def?.tools,
        deny: [...(def?.disallowedTools ?? []), ...(opts.disallowedTools ?? [])],
      }),
    });

    const system = [
      def?.prompt,
      worktree &&
        `You are working in an isolated git worktree at ${worktree.path} (branch ${worktree.branch}, ` +
          `based on ${worktree.baseRef}). Stay inside it. Commit your work there when it is complete.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const metadata: JobMetadata = {
      description: opts.description,
      model,
      permissionMode: mode,
      repoCwd: opts.cwd,
      ...(worktree && { worktree }),
    };
    const session = await oc.createSession({
      title: opts.description,
      agent,
      model: modelRef,
      location: { directory },
      permissions: ruleset,
      metadata: { [METADATA_KEY]: metadata },
    });
    if (system) {
      // v2 prompts have no system field; a durable instruction entry is the
      // supported way to attach the agent definition to the session.
      await oc.setInstructions(session.id, "claude-agent", system).catch(() => undefined);
    }
    const job = new Job(
      session.id,
      opts.description,
      directory,
      model,
      mode,
      ruleset,
      worktree,
      opts.cwd,
    );
    job.maxTurns = opts.maxTurns ?? def?.maxTurns;
    job.schema = opts.schema;
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    await this.send(job, opts.prompt);
    return job;
  }

  /**
   * opencode v2 accepts an unknown agent name at session creation and only
   * fails when the model is called, so check up front when the agent list is
   * available. A fresh server briefly reports no agents while it boots.
   */
  private async assertAgentExists(
    oc: OpencodeClient,
    directory: string,
    agent: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const agents = await oc.agents(directory).catch(() => []);
      if (agents.length > 0) {
        if (!agents.some((a) => a.id === agent)) {
          const names = agents
            .filter((a) => !a.hidden)
            .map((a) => a.id)
            .join(", ");
          throw new Error(`unknown opencode agent "${agent}" (available: ${names})`);
        }
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /**
   * Returns the job for an agent id, loading it from its opencode session when it belongs to an
   * earlier MCP process. Adopted sessions are not running here, so their state is derived from
   * their stored messages. Throws when opencode has no such session.
   */
  async adopt(agentId: string): Promise<Job> {
    const known = this.jobs.get(agentId);
    if (known) return known;
    const oc = await this.client();
    let session: SessionInfo;
    try {
      session = await oc.getSession(agentId);
    } catch {
      throw new Error(`unknown agent ${agentId}`);
    }
    const meta = (session.metadata?.[METADATA_KEY] ?? {}) as JobMetadata;
    const mode = meta.permissionMode ?? this.config.defaultPermissionMode;
    const directory = session.location.directory;
    const ruleset = buildRuleset({
      mode,
      claude: await loadClaudePermissions(meta.worktree?.repoRoot ?? directory),
      isolated: Boolean(meta.worktree),
      disallowedTools: ALWAYS_DISABLED,
    });
    const job = new Job(
      session.id,
      meta.description ?? session.title ?? "adopted agent",
      directory,
      meta.model ?? formatModel(session.model) ?? this.config.defaultModel,
      mode,
      ruleset,
      meta.worktree,
      meta.repoCwd,
    );
    this.jobs.set(job.id, job);
    this.owners.set(job.id, job);
    await this.settleAdopted(oc, job, session);
    return job;
  }

  /**
   * Finishes an adopted job from its stored messages: a run that ended
   * normally goes through the normal completion path, anything else
   * (unfinished or unanswered) finishes as stopped with an interruption
   * error, since the server that was running it is gone.
   */
  private async settleAdopted(oc: OpencodeClient, job: Job, session: SessionInfo): Promise<void> {
    const messages = await oc.recentMessages(job.id).catch(() => []);
    job.turns = messages.filter((m) => m.type === "assistant").length;
    const last = messages.at(-1);
    const settled =
      last?.type === "idle" ||
      (last?.type === "assistant" && Boolean(last.time.completed || last.error));
    if (!settled) job.stopped = true;
    await this.complete(job, settled ? undefined : INTERRUPTED, messages, session);
  }

  /** Resumes an agent with a new message, keeping its full history (SendMessage parity). */
  async resume(agentId: string, message: string, maxTurns?: number): Promise<Job> {
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      throw new Error(`agent ${agentId} is still running; wait for it or stop it first`);
    }
    if (job.worktree && !job.result?.worktree?.kept) {
      // The worktree was cleaned up because it had no changes; give the agent a fresh one.
      // basename(), not split("/"): Windows paths use backslashes.
      job.worktree = await createWorktree(
        job.repoCwd ?? job.worktree.repoRoot,
        basename(job.worktree.path),
      );
      job.directory = job.worktree.cwd;
    }
    job.reset();
    job.maxTurns = maxTurns ?? job.maxTurns;
    // Re-apply the ruleset: an adopted session may carry rules from an older
    // MCP process (or an older opencode) that no longer match this mode.
    const oc = await this.client();
    await oc.setPermissions(job.id, job.ruleset).catch(() => undefined);
    await this.send(job, message);
    return job;
  }

  private async send(job: Job, text: string): Promise<void> {
    const oc = await this.client();
    job.usageBase = sessionUsage(await oc.getSession(job.id));
    job.promptedAt = Date.now() - 1_000;
    this.ensurePoller();
    try {
      await oc.prompt(job.id, job.schema ? withSchemaInstruction(text, job.schema) : text);
    } catch (err) {
      await this.complete(job, (err as Error).message);
    }
  }

  async stop(agentId: string): Promise<Job> {
    const job = await this.adopt(agentId);
    if (job.status === "running") {
      job.stopped = true;
      await (await this.client()).interrupt(job.id).catch(() => undefined);
      await this.complete(job);
    }
    return job;
  }

  /**
   * Turns Claude-style tool allow/deny lists into opencode permissions to deny outright.
   * opencode hides a tool whose permission is denied for every resource.
   */
  private deniedPermissions(lists: { allow?: string[]; deny: string[] }): string[] {
    const denied = new Set([...toOpencodeTools(lists.deny), ...ALWAYS_DISABLED].map(permissionOf));
    if (lists.allow?.length) {
      const allowed = new Set(toOpencodeTools(lists.allow).map(permissionOf));
      for (const id of KNOWN_TOOL_IDS) {
        const perm = permissionOf(id);
        if (!allowed.has(perm)) denied.add(perm);
      }
    }
    return [...denied];
  }

  // ---- event handling -------------------------------------------------------------------

  handleEvent(event: OpencodeEvent): void {
    const data = event.data;
    switch (event.type) {
      case "session.created": {
        const parentID = data.parentID as string | undefined;
        const sessionID = data.sessionID as string | undefined;
        const parent = parentID && this.owners.get(parentID);
        if (sessionID && parent) this.owners.set(sessionID, parent);
        return;
      }
      case "permission.asked":
        void this.handlePermission(data as unknown as PermissionRequest);
        return;
      case "form.created": {
        // A `question` tool call (or any form) blocks the session until it is
        // answered or dismissed. Subagents cannot ask the user, and the
        // question tool is denied by default; if a form still appears,
        // dismiss it so the run cannot hang forever.
        const form = data.form as { id?: string; sessionID?: string } | undefined;
        const job = form?.sessionID && this.owners.get(form.sessionID);
        if (form?.id && form.sessionID && job && !this.handledForms.has(form.id)) {
          this.handledForms.add(form.id);
          job.onProgress?.("dismissed a question from the agent (subagents cannot ask the user)");
          void this.client()
            .then((oc) => oc.cancelForm(form.sessionID!, form.id!))
            .catch(() => undefined);
        }
        return;
      }
      case "session.tool.input.started": {
        const job = this.owners.get(data.sessionID as string);
        if (job && typeof data.id === "string" && typeof data.name === "string") {
          job.toolNames.set(data.id, data.name);
        }
        return;
      }
      case "session.tool.called": {
        const job = this.owners.get(data.sessionID as string);
        if (!job || job.status !== "running") return;
        const name = job.toolNames.get(data.id as string) ?? "tool";
        const detail = summarizeInput(data.input as Record<string, unknown> | undefined);
        job.onProgress?.(`${name}${detail ? `: ${detail}` : ""}`);
        return;
      }
      case "session.tool.failed": {
        const job = this.owners.get(data.sessionID as string);
        if (!job || job.status !== "running") return;
        const name = job.toolNames.get(data.id as string) ?? "tool";
        job.onProgress?.(`${name} (failed)`);
        return;
      }
      case "session.step.ended":
      case "session.step.failed": {
        const job = this.jobs.get(data.sessionID as string);
        if (!job || job.status !== "running") return;
        const key = `${data.assistantMessageID as string}:${event.type}`;
        if (job.seenSteps.has(key)) return;
        job.seenSteps.add(key);
        if (event.type === "session.step.ended") {
          job.turns++;
          if (job.maxTurns && job.turns >= job.maxTurns && !job.hitMaxTurns) {
            job.hitMaxTurns = true;
            void this.client()
              .then((oc) => oc.interrupt(job.id))
              .catch(() => undefined);
          }
        }
        return;
      }
      case "session.retry.scheduled": {
        const error = data.error as StructuredError | undefined;
        this.handleRetry(data.sessionID as string, {
          attempt: data.attempt as number | undefined,
          at: data.at as number | undefined,
          message: error?.message ?? "provider error",
        });
        return;
      }
      case "session.execution.failed": {
        const job = this.jobs.get(data.sessionID as string);
        const error = data.error as StructuredError | undefined;
        if (job && error) job.lastError = describeError(error);
        this.maybeComplete(data.sessionID as string);
        return;
      }
      case "session.execution.succeeded":
      case "session.execution.interrupted":
        this.maybeComplete(data.sessionID as string);
        return;
    }
  }

  /** Called after the event stream (re)connects: pick up completions we missed. */
  async resync(): Promise<void> {
    for (const job of this.list()) {
      if (job.status === "running") this.maybeComplete(job.id);
    }
  }

  private async handlePermission(req: PermissionRequest): Promise<void> {
    const job = this.owners.get(req.sessionID);
    if (!job || this.handledPermissions.has(req.id)) return;
    this.handledPermissions.add(req.id);
    let reply: PermissionReply;
    try {
      reply = await this.host.askPermission(job, req);
    } catch (err) {
      reply = {
        reply: "reject",
        message: `Permission prompt unavailable: ${(err as Error).message}`,
      };
    }
    try {
      await (
        await this.client()
      ).replyPermission(req.sessionID, req.id, reply.reply, reply.message);
    } catch {
      // The request may already be gone (session interrupted); nothing to do.
    }
  }

  private ensurePoller(): void {
    if (this.poller) return;
    // Safety net for missed execution events: the v2 event stream is volatile
    // and drops events while disconnected.
    this.poller = setInterval(() => {
      const running = this.list().filter((j) => j.status === "running");
      if (!running.length) {
        clearInterval(this.poller);
        this.poller = undefined;
        return;
      }
      for (const job of running) this.maybeComplete(job.id);
    }, 15_000);
    this.poller.unref();
  }

  private maybeComplete(sessionID: string): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || this.finalizing.has(job.id)) return;
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        if ((await oc.activeSessions()).has(job.id)) return;
        const messages = await this.runMessages(oc, job);
        const last = messages.at(-1);
        const settled =
          last?.type === "idle" ||
          (last?.type === "assistant" && Boolean(last.time.completed || last.error));
        // Errors raised before the model answers (unknown model, provider not
        // logged in) end the run with an idle marker and no assistant message;
        // job.lastError carries them from the execution.failed event.
        if (!settled && !job.stopped && !job.lastError) return;
        await this.complete(job, undefined, messages);
      } catch {
        // Retry on the next execution event or poll.
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  /**
   * opencode retries provider errors on its own, silently and for as long as the provider
   * asks. Short backoffs are reported as progress; errors that need the user (an exhausted
   * subscription limit) or a long backoff fail the run so the caller can fall back.
   */
  private handleRetry(
    sessionID: string,
    retry: { attempt?: number; at?: number; message: string },
  ): void {
    const job = this.jobs.get(sessionID);
    if (!job || job.status !== "running" || job.stopped || this.finalizing.has(job.id)) return;
    const backoff = (retry.at ?? 0) - Date.now();
    const needsUser = /limit|quota|usage|billing|subscription/i.test(retry.message);
    if (!needsUser && backoff <= MAX_RETRY_BACKOFF_MS) {
      job.onProgress?.(
        `retrying after a provider error (attempt ${retry.attempt ?? 1}): ${retry.message}`,
      );
      return;
    }
    this.finalizing.add(job.id);
    void (async () => {
      try {
        const oc = await this.client();
        await oc.interrupt(job.id).catch(() => undefined);
        await this.complete(
          job,
          `The model provider is unavailable: ${retry.message}. Retry later or use a native subagent.`,
        );
      } finally {
        this.finalizing.delete(job.id);
      }
    })();
  }

  private async runMessages(oc: OpencodeClient, job: Job): Promise<SessionMessage[]> {
    const recent = await oc.recentMessages(job.id);
    return recent.filter((m) => m.time.created >= job.promptedAt);
  }

  private async complete(
    job: Job,
    failure?: string,
    messages?: SessionMessage[],
    session?: SessionInfo,
  ): Promise<void> {
    if (job.status !== "running") return;
    const oc = await this.client();
    messages ??= await this.runMessages(oc, job).catch(() => []);
    const assistant = messages.filter((m) => m.type === "assistant");
    const total = session
      ? sessionUsage(session)
      : await oc
          .getSession(job.id)
          .then(sessionUsage)
          .catch(() => job.usageBase);
    const usage = Object.fromEntries(
      Object.entries(total).map(([k, v]) => [k, v - job.usageBase[k as keyof Usage]]),
    ) as unknown as Usage;
    let text = "";
    for (const m of assistant.toReversed()) {
      text = (m.content ?? [])
        .filter((c) => c.type === "text" && c.text)
        .map((c) => (c as { text: string }).text)
        .join("\n")
        .trim();
      if (text) break;
    }
    const lastAssistant = assistant.at(-1);
    const idle = messages.filter((m) => m.type === "idle").at(-1);
    const aborted = idle?.outcome === "interrupted" || lastAssistant?.error?.type === "aborted";
    const errorText =
      failure ??
      (aborted
        ? undefined
        : (idle?.error && describeError(idle.error)) ||
          (lastAssistant?.error && describeError(lastAssistant.error)) ||
          job.lastError);

    // Structured output: opencode v2 dropped the native json_schema format,
    // so the schema rides in the prompt and the answer is parsed/validated
    // here, with one repair turn when it does not match.
    let structured: unknown;
    let schemaError: string | undefined;
    if (job.schema && text && !job.stopped && !job.hitMaxTurns) {
      const checked = checkStructured(text, job.schema);
      if (checked.ok) {
        structured = checked.value;
      } else if (!job.schemaRetryUsed && !errorText) {
        job.schemaRetryUsed = true;
        job.onProgress?.("answer did not match the output schema; asking for a correction");
        try {
          await oc.prompt(
            job.id,
            `Your previous answer did not satisfy the required JSON Schema (${checked.error}). ` +
              "Reply with ONLY a JSON value that satisfies this schema, with no other text:\n" +
              JSON.stringify(job.schema),
          );
          this.ensurePoller();
          return; // The repair turn completes through the normal event/poll path.
        } catch {
          schemaError = checked.error;
        }
      } else {
        structured = checked.value;
        schemaError = checked.error;
      }
    }

    const status: JobStatus = job.stopped
      ? "stopped"
      : job.hitMaxTurns
        ? "max_turns"
        : errorText && !text
          ? "failed"
          : "completed";

    let worktree: WorktreeOutcome | undefined;
    if (job.worktree) {
      worktree = await finalizeWorktree(job.worktree).catch(() => undefined);
    }

    let fullOutputPath: string | undefined;
    if (text.length > this.config.maxResultChars) {
      const dir = join(tmpdir(), "opencode-subagent-mcp");
      await mkdir(dir, { recursive: true });
      fullOutputPath = join(dir, `${job.id}-${Date.now()}.md`);
      await writeFile(fullOutputPath, text);
      text = `${text.slice(0, this.config.maxResultChars)}\n\n[truncated; full output: ${fullOutputPath}]`;
    }

    job.finish({
      agentId: job.id,
      status,
      text,
      ...(structured !== undefined && { structured }),
      ...((errorText ?? schemaError) && { error: errorText ?? schemaError }),
      turns: job.turns,
      usage,
      model: formatModel(lastAssistant?.model) ?? job.model,
      durationMs: Date.now() - job.startedAt,
      ...(worktree && { worktree }),
      ...(fullOutputPath && { fullOutputPath }),
    });
  }
}

function emptyUsage(): Usage {
  return { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
}

function sessionUsage(s: SessionInfo): Usage {
  return {
    cost: s.cost ?? 0,
    input: s.tokens?.input ?? 0,
    output: s.tokens?.output ?? 0,
    reasoning: s.tokens?.reasoning ?? 0,
    cacheRead: s.tokens?.cache.read ?? 0,
    cacheWrite: s.tokens?.cache.write ?? 0,
  };
}

function formatModel(model: ModelRef | undefined): string | undefined {
  if (!model) return undefined;
  return `${model.providerID}/${model.id}${model.variant && model.variant !== "default" ? `#${model.variant}` : ""}`;
}

/** Adds a model/provider hint to errors that usually mean a bad model name or missing login. */
export function describeError(error: StructuredError): string {
  const message = error.message.split("\n")[0]!;
  if (
    /model unavailable|model not found|no-route|provider|credential|auth|login/i.test(
      `${error.type} ${message}`,
    )
  ) {
    return `${message}. Check the model name (\`opencode models\` lists them) and that its provider is logged in (\`opencode auth login\`).`;
  }
  return message;
}

/** opencode checks file-mutating tools against the single `edit` permission. */
const EDIT_TOOL_IDS = new Set(["edit", "write"]);

function permissionOf(toolId: string): string {
  return EDIT_TOOL_IDS.has(toolId) ? "edit" : toolId;
}

function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["command", "path", "filePath", "pattern", "url", "query", "description"]) {
    const v = input[key];
    if (typeof v === "string" && v) return v.length > 120 ? `${v.slice(0, 117)}...` : v;
  }
  return "";
}

function withSchemaInstruction(text: string, schema: Record<string, unknown>): string {
  return (
    `${text}\n\nWhen you are done, your final answer must be ONLY a JSON value ` +
    `satisfying this JSON Schema, with no other text:\n${JSON.stringify(schema)}`
  );
}

const ajv = new Ajv2020({ strict: false, allErrors: true });

/** Extracts a JSON value from the answer text and validates it against the schema. */
export function checkStructured(
  text: string,
  schema: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false; value?: unknown; error: string } {
  const value = extractJson(text);
  if (value === undefined) return { ok: false, error: "no JSON value found in the answer" };
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch {
    // An uncompilable schema is the caller's bug; return the parsed value as-is.
    return { ok: true, value };
  }
  if (validate(value)) return { ok: true, value };
  const errors = (validate.errors ?? [])
    .slice(0, 5)
    .map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`)
    .join("; ");
  return { ok: false, value, error: errors || "schema validation failed" };
}

/** Finds the first balanced JSON object/array in the text (fences and prose tolerated). */
export function extractJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to scanning.
  }
  for (let i = 0; i < trimmed.length; i++) {
    const open = trimmed[i];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < trimmed.length; j++) {
      const ch = trimmed[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) {
        try {
          return JSON.parse(trimmed.slice(i, j + 1));
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}
