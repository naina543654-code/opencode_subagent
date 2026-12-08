# Changelog

## [0.2.0] - 2026-12-08

- **opencode v2 required.** Ported from the v1 server API to the v2 API (`/api/...`,
  `OPENCODE_PASSWORD`, new event/permission/message shapes, `shell`/`subagent` tool names),
  verified against opencode 2.4.5. A v1 (`opencode-ai` 1.x) binary is now rejected at
  startup with upgrade instructions instead of failing obscurely. Install v2 with
  `npm install -g @opencode/cli`.
- **Native Windows support.** The plugin launches through a Node script instead of bare
  `npx` (a `.cmd` shim Claude Code cannot spawn); an npm-installed `opencode.cmd` is
  spawned via `cmd.exe`; shutdown kills the whole process tree with `taskkill /T`;
  orphan reaping verifies the pid via CIM instead of Linux `/proc`; worktree paths,
  git exclude patterns and the build script are Windows-safe; `Bash(...)` and
  `PowerShell(...)` permission rules both map to opencode's `shell`, Windows path
  patterns match with either separator, and auto mode asks before destructive
  PowerShell/cmd commands (`Remove-Item -Recurse`, `rmdir /s`, `... | iex`, ...).
  CI now runs on Windows and macOS as well as Ubuntu.
- Structured output is reimplemented for v2, which dropped the native `json_schema`
  format: the schema rides in the prompt, the answer is parsed and validated locally,
  and one automatic repair turn is sent on mismatch. Best-effort rather than
  provider-enforced.
- Agent definitions are attached as a session instruction entry (v2 prompts have no
  system field); model variants use `provider/model#variant`; unknown `subagent_type`
  names are rejected up front with the available list; worktree agents can now be
  resumed after an MCP restart (worktree details are stored in session metadata).
- `pure` now passes `OPENCODE_PURE=1` (v2 `serve` has no `--pure` flag), best effort.

## [0.1.4] - 2026-11-04

- Fail at once with a clear error when the model is unknown or its provider is not logged in, instead of hanging until the MCP client times out (10 minutes). The error points to `opencode models` and `opencode auth login`.
- The MCP handshake reports the real package version instead of 0.1.0.

## [0.1.3] - 2026-09-27

- Agent ids from before an MCP server or Claude Code restart now work with `wait`, `stop` and `send_message`: the session is adopted from opencode's local store, reported as completed or stopped (interrupted) from its messages, and can be continued.

## [0.1.2] - 2026-09-26

- Fail fast with the provider's message when opencode hits a usage limit or a long retry backoff, instead of hanging at 0 turns.
- Send a progress heartbeat every minute while waiting, so long runs are not cut off by the MCP client's idle timeout.
- Cancelling a `wait` call no longer stops the background agent.

## [0.1.1] - 2026-09-26

- Publish to the official MCP registry as `io.github.sebstaq/opencode-subagent-mcp`.
- Release from GitHub Actions with npm provenance.

## [0.1.0] - 2026-09-26

First public release.

- `agent`, `wait`, `send_message`, `list` and `stop` tools that run subagents on opencode models, defaulting to DeepSeek through opencode Go.
- Background runs with completion notifications, resume through `send_message`, and structured output.
- Uses the agent definitions in `.claude/agents` and the permission rules in Claude Code settings.
- Git worktree isolation under `.claude/worktrees/`.
- Permission modes. In auto mode only dangerous shell commands prompt, through MCP elicitation.
- Claude Code plugin with a skill that steers delegation.
