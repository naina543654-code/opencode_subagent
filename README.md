# opencode-subagent-mcp

Run Claude Code subagents on cheaper [opencode](https://opencode.ai) models — for example
`opencode-go/deepseek-v4.1-flash` (DeepSeek) from an opencode Go subscription — while Claude
Code itself keeps talking to Anthropic directly. Delegate searches, refactors, bug fixes, tests
and research to a model that costs a fraction of Opus or Sonnet, and keep the tools you already
use: background agents, resume via `send_message`, worktree isolation, `.claude/agents`
definitions, permission prompts and structured output.

It is a stdio MCP server. Your main Claude Code session is **not** proxied or routed
anywhere; the server only runs the subagents you delegate to it, on a private
`opencode serve` instance it starts itself.

## Install

Requires Node 22+, git, and **opencode v2** (the `@opencode/cli` package; tested with
2.4.5) logged in to the providers you want (`opencode auth login`, or `/connect` inside
opencode for opencode Go). The v1 line (`opencode-ai`, 1.x) speaks a different server API
and is rejected with an upgrade message.

```sh
npm install -g @opencode/cli
opencode --version   # opencode v2.x
```

On native Windows that npm install is the supported route (the package-manager installs
cover macOS/Linux/WSL). If you previously installed v1, remove it first — both packages
ship an `opencode` command, and whichever wins on PATH is the one that runs:

```powershell
npm uninstall -g opencode-ai
npm install -g @opencode/cli
opencode --version
```

As a Claude Code plugin (also adds a skill that tells Claude when to delegate to opencode).
The plugin launches the server through a small Node script, so this works the same on
Windows, macOS and Linux:

```sh
claude plugin marketplace add sebstaq/opencode-subagent-mcp
claude plugin install opencode-subagent-mcp@sebstaq-opencode
```

Or as a plain MCP server. On macOS/Linux/WSL:

```sh
claude mcp add -s user opencode -- npx -y opencode-subagent-mcp@0.2.0
```

On native Windows, `npx` is a `.cmd` shim that Claude Code cannot spawn directly
(`spawn npx ENOENT`), so route it through `cmd /c`:

```powershell
claude mcp add -s user opencode -- cmd /c npx -y opencode-subagent-mcp@0.2.0
```

Until 0.2.0 is published to npm, install from the GitHub archive instead (note:
`npm install -g github:...` mangles this repo — only `video/` survives — use the
archive tarball URL):

```powershell
npm install -g https://github.com/naina543654-code/opencode_subagent/archive/refs/heads/main.tar.gz
Copy-Item -Recurse -Force $env:APPDATA\npm\node_modules\opencode-subagent-mcp\skills\delegate-to-opencode $env:USERPROFILE\.claude\skills\
claude mcp add -s user opencode -- node $env:APPDATA\npm\node_modules\opencode-subagent-mcp\dist\index.js
```

Check it connected with `claude mcp list` (or `/mcp` in a session). User-scope servers are
stored in `~/.claude.json` (`%USERPROFILE%\.claude.json` on Windows).

## What it runs and sends

- It starts a private `opencode serve` process on a random localhost port with a random
  password, and stops it when Claude Code exits. The password is generated for each run and
  only used between this server and that local process. The process inherits your environment
  so opencode can use the provider logins and API keys you already configured for it; this
  server never reads, stores or sends those credentials itself.
- The prompts you delegate, and the files and command output the subagent reads, go to the
  model provider you choose through opencode (by default opencode Go), under that provider's
  data retention terms. opencode keeps session history in its local database on your machine. Nothing else is sent
  anywhere; the server has no telemetry and makes no other network calls.
- It reads `~/.claude/settings.json`, the project's `.claude/settings.json` and
  `.claude/settings.local.json`, and `.claude/agents/*.md` (user and project) to mirror your
  permission rules and agent definitions, and
  `~/.config/opencode-subagent-mcp/config.json` if present.
- With `isolation: "worktree"` it creates git worktrees under the project's
  `.claude/worktrees/` and removes them when they have no changes.

This is an independent project, not affiliated with Anthropic or the opencode team.

## Tools

| Tool           | Native equivalent                  | What it does                                                          |
| -------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `agent`        | Agent tool                         | Run a subagent; returns its final report, usage and worktree outcome  |
| `send_message` | SendMessage                        | Continue a finished agent with its full history; also after a restart |
| `wait`         | background completion notification | Collect a `run_in_background` agent (optionally with a timeout)       |
| `stop`         | TaskStop                           | Abort a running agent and return what it produced                     |
| `list`         | /agents                            | This session's agents, Claude agent definitions and opencode agents   |

An `agent_id` keeps working after the MCP server or Claude Code restarts: `wait` and `stop`
return what happened to it, and `send_message` continues it. Agents from before a restart do not
appear in `list` until their id is used again, but they still exist in opencode's local session
store.

`agent` parameters: `description`, `prompt`, `subagent_type`, `model`, `isolation: "worktree"`,
`permission_mode`, `tools`, `disallowed_tools`, `max_turns`, `effort`, `output_schema`,
`run_in_background`, `cwd`.

## Parity with native subagents

| Native behaviour                                           | Here                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh context, only the final message comes back           | Same. Long output is truncated (`maxResultChars`) with the full text written to a file                                                                                                                                                                  |
| Runs in the project directory                              | Same (cwd from MCP roots, then `CLAUDE_PROJECT_DIR`, then the server's cwd)                                                                                                                                                                             |
| `isolation: worktree`                                      | Same layout (`.claude/worktrees/<name>`, branch `worktree-<name>`, based on the default branch). Removed when unchanged, kept with commit/file summary otherwise. Outside paths are denied                                                              |
| Permission prompts surface in the main session             | opencode `ask` rules are shown as MCP elicitation dialogs (allow once / always / deny, with optional feedback)                                                                                                                                          |
| Permission modes                                           | `default`, `acceptEdits`, `auto`, `bypassPermissions`, `plan` mapped to opencode rules; your Claude `permissions.allow/ask/deny` from user, project and local settings apply                                                                            |
| Background agents with completion notification             | Claude Code moves long MCP calls to the background automatically and notifies when they finish; `run_in_background` + `wait` for explicit control                                                                                                       |
| Resume with full history                                   | `send_message` (also works for agents from earlier sessions or after a restart, since opencode persists them)                                                                                                                                           |
| `.claude/agents/*.md` definitions                          | Used via `subagent_type`: prompt, `tools`, `disallowedTools`, `permissionMode`, `maxTurns`, `effort`, `isolation`. `model` applies only when it is an opencode `provider/model`                                                                         |
| `maxTurns` returns partial output                          | Same; status `max_turns`, resumable                                                                                                                                                                                                                     |
| Progress in the UI                                         | Tool calls are sent as MCP progress notifications                                                                                                                                                                                                       |
| Subagents cannot spawn subagents or ask the user questions | opencode's `subagent` and `question` tools are disabled                                                                                                                                                                                                 |
| Structured output                                          | `output_schema` (JSON Schema) → schema in the prompt, answer parsed and validated, one automatic repair turn on mismatch, returned as `structuredContent` (opencode v2 dropped native structured output, so this is best-effort, not provider-enforced) |

Known gaps: agents do not appear in Claude Code's `/tasks` agent view; there is no
fork-with-parent-context; the Workflow tool's `agent()` cannot target them; `auto` mode has no
safety classifier (it allows everything, including paths outside the project, except rules
you configured and a fixed list of destructive commands that ask: `rm -r`/`-rf`, `git push
--force`, `git reset --hard`, `git clean -f`, `git restore`/`git checkout --`, `curl | sh`,
`sudo`, `chmod -R`/`chown -R`, `dd`, `mkfs`, `npm`/`pnpm publish`, and the Windows
equivalents (`Remove-Item -Recurse`/`-Force`, `rmdir /s`, `del /s`, `format`, `reg delete`,
`... | iex`, `diskpart`, `shutdown`); opencode matches each
command in a chain separately); the parent's permission mode is not visible to MCP servers, so
the default comes from config; hooks, skills preloading, `memory` and per-agent MCP servers are not mapped.

## Steering Claude

Claude Code picks between its native Agent tool and this one on its own, so routing is
unpredictable. To make opencode the default for delegated work that is cheap to verify, paste the snippet from [`docs/claude-md-snippet.md`](docs/claude-md-snippet.md) into
your global `~/.claude/CLAUDE.md`.

## Configuration

Optional `~/.config/opencode-subagent-mcp/config.json` (on Windows:
`%USERPROFILE%\.config\opencode-subagent-mcp\config.json`, or
`%APPDATA%\opencode-subagent-mcp\config.json`; or `$OPENCODE_SUBAGENT_CONFIG` anywhere):

```json
{
  "defaultModel": "opencode-go/deepseek-v4.1-flash",
  "defaultPermissionMode": "auto",
  "pure": true,
  "opencodeBin": "opencode",
  "maxConcurrent": 8,
  "maxResultChars": 80000
}
```

`OPENCODE_SUBAGENT_MODEL` and `OPENCODE_SUBAGENT_MODE` override the first two. Model names
are `provider/model`, optionally with a variant: `provider/model#variant` (`effort` sets the
variant per call). `pure` asks opencode to run without external plugins (opencode v2 has no
`--pure` serve flag, so this is passed as `OPENCODE_PURE=1`, best effort). `opencodeBin` can
be an absolute path if `opencode` is not on the PATH Claude Code sees — on Windows the
`.cmd` shim from an npm install is handled automatically.

## How it works

On first use the server checks `opencode --version` (v2 required), starts a private
`opencode serve` on a random loopback port with a random password, subscribes to its event
stream, and drives one opencode session per agent (agent id = session id). Permission
requests from opencode are answered through MCP elicitation. The opencode process tree is
stopped with the MCP server (on Windows via `taskkill /T`, fast enough for Claude Code's
stdin-close shutdown); leftovers from crashed servers are reaped on the next start, after
verifying the recorded pid is still an `opencode serve` on the recorded port.

## Troubleshooting

- **`spawn npx ENOENT` / server fails to connect on Windows** — you registered the plain
  MCP server with bare `npx`. Re-add it with `cmd /c npx ...` (see Install), or use the
  plugin, which handles this itself.
- **`opencode 1.x is the v1 line`** — a v1 `opencode-ai` install is winning on PATH.
  `npm uninstall -g opencode-ai`, then `npm install -g @opencode/cli`, and check
  `opencode --version` in a fresh terminal.
- **`opencode binary "opencode" not found on PATH`** — Claude Code was started from an
  environment without your npm global bin on PATH. Restart it from a terminal where
  `opencode --version` works, or set `opencodeBin` in the config to the absolute path.
- **Model unavailable / provider errors** — the model name is wrong or its provider is not
  logged in. `opencode models` lists what your logins can use; `opencode auth login` adds
  one (opencode Go connects via `/connect` inside opencode).

## Development

```sh
pnpm check   # typecheck, lint, format check, unit tests
pnpm smoke   # end-to-end run against a local mock model in a temp repo (needs opencode v2)
pnpm smoke opencode-go/deepseek-v4.1-flash   # same, against a real model/login
```

CI runs the checks on Ubuntu, Windows and macOS.

## License

MIT
