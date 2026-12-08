import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * opencode v2 permission rule; later rules take precedence over earlier ones.
 * `action` is the tool/permission name (`shell`, `edit`, `read`, …) and
 * `resource` is the glob it applies to (a command, a path, a URL, …).
 */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

/** Mirrors Claude Code's permission modes. */
export type PermissionMode = "default" | "acceptEdits" | "auto" | "bypassPermissions" | "plan";

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "default",
  "acceptEdits",
  "auto",
  "bypassPermissions",
  "plan",
];

export interface ClaudePermissionLists {
  allow: string[];
  ask: string[];
  deny: string[];
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Translates one Claude Code permission entry (e.g. `Bash(git push:*)`, `Read(./.env)`)
 * into opencode v2 rules. Entries without an opencode equivalent (MCP tools etc.) yield [].
 */
export function translateClaudeRule(
  entry: string,
  effect: PermissionRule["effect"],
): PermissionRule[] {
  const match = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(entry.trim());
  if (!match) return [];
  const tool = match[1]!;
  const spec = match[2];

  // Claude Code's shell tool is Bash on POSIX and PowerShell on native Windows;
  // both run through opencode's single `shell` tool.
  if (tool === "Bash" || tool === "PowerShell") {
    return [{ action: "shell", resource: shellPattern(spec), effect }];
  }
  if (EDIT_TOOLS.has(tool)) {
    return pathRules("edit", spec, effect);
  }
  if (tool === "Read") {
    return pathRules("read", spec, effect);
  }
  if (tool === "Glob") {
    return pathRules("glob", spec, effect);
  }
  if (tool === "Grep") {
    return pathRules("grep", spec, effect);
  }
  if (tool === "WebFetch") {
    const domain = spec?.startsWith("domain:") ? spec.slice("domain:".length) : undefined;
    return [{ action: "webfetch", resource: domain ? `*${domain}*` : "*", effect }];
  }
  if (tool === "WebSearch") {
    return [{ action: "websearch", resource: "*", effect }];
  }
  if (tool === "Agent" || tool === "Task") {
    return [{ action: "subagent", resource: "*", effect }];
  }
  if (tool === "Skill") {
    return [{ action: "skill", resource: spec || "*", effect }];
  }
  if (tool === "AskUserQuestion") {
    return [{ action: "question", resource: "*", effect }];
  }
  return [];
}

function shellPattern(spec: string | undefined): string {
  if (!spec || spec === "*") return "*";
  // Claude's legacy prefix syntax `cmd:*` means "cmd followed by anything".
  if (spec.endsWith(":*")) return `${spec.slice(0, -2)} *`;
  return spec;
}

/**
 * Path rules are emitted with forward slashes, plus a backslash twin when the
 * pattern contains a separator: on Windows opencode may report resources with
 * either separator, and a glob written with one does not match the other.
 */
function pathRules(
  action: string,
  spec: string | undefined,
  effect: PermissionRule["effect"],
): PermissionRule[] {
  const pattern = pathPattern(spec);
  const rules: PermissionRule[] = [{ action, resource: pattern, effect }];
  if (pattern.includes("/")) {
    rules.push({ action, resource: pattern.replaceAll("/", "\\"), effect });
  }
  return rules;
}

function pathPattern(spec: string | undefined): string {
  if (!spec || spec === "*" || spec === "**") return "*";
  // Claude writes Windows paths with backslashes (`.\src\**`, `C:\work\**`);
  // normalize to forward slashes first (the backslash twin is added by pathRules).
  const normalized = spec.replaceAll("\\", "/");
  if (normalized.startsWith("//")) return normalized.slice(1);
  if (normalized.startsWith("~/")) {
    return join(homedir(), normalized.slice(2)).replaceAll("\\", "/");
  }
  if (normalized.startsWith("./")) return normalized.slice(2);
  return normalized;
}

/**
 * Destructive or hard-to-undo shell commands that must ask even in `auto` mode.
 *
 * opencode matches these glob-like patterns against the command string with
 * `*` = any characters and `?` = one character, anchored at both ends, and the
 * last matching rule wins. They are appended after the allow-all baseline but
 * before the user's Claude allow rules, so an explicit user allow (e.g.
 * `Bash(git push:*)`) still overrides them. Patterns are intentionally broader
 * than the exact invocations we care about; a false positive only prompts.
 *
 * The Windows section covers PowerShell and cmd.exe, which is what opencode's
 * shell tool runs on native Windows. PowerShell is case-insensitive, so the
 * common cmdlets appear in both cases.
 */
export const AUTO_MODE_DANGEROUS_SHELL_PATTERNS: readonly string[] = [
  // Recursive and/or forced deletes.
  "rm -rf*",
  "rm -fr*",
  "rm -r -f*",
  "rm -f -r*",
  "rm -Rf*",
  "rm -fR*",
  "rm --recursive*",
  "rm -r *",
  "rm -R *",
  "rm * -rf*",
  "rm * -fr*",
  "*&& rm -rf*",
  "*; rm -rf*",
  // Force pushes, including flags placed after the remote.
  "git push -f*",
  "git push *--force*",
  "git push * -f*",
  // Hard resets.
  "git reset --hard*",
  "git reset *--hard*",
  // Forced clean.
  "git clean -f*",
  "git clean * -f*",
  "git clean --force*",
  // Discarding worktree changes.
  "git checkout -- *",
  "git checkout -f*",
  "git restore *",
  // Piping downloads straight into a shell.
  "curl * | sh*",
  "curl * | bash*",
  "curl * | zsh*",
  "wget * | sh*",
  "wget * | bash*",
  "wget * | zsh*",
  // Privilege escalation and dangerous disk/permission commands.
  "sudo *",
  "chmod -R*",
  "chmod * -R*",
  "chmod --recursive*",
  "chown -R*",
  "chown * -R*",
  "chown --recursive*",
  "dd *",
  "mkfs*",
  // Publishing packages.
  "npm publish*",
  "pnpm publish*",
  // --- Windows: PowerShell recursive/forced deletes and disk commands. ---
  "Remove-Item*-Recurse*",
  "Remove-Item*-Force*",
  "remove-item*-recurse*",
  "remove-item*-force*",
  "*Remove-Item*-Recurse*",
  "*remove-item*-recurse*",
  "Clear-RecycleBin*",
  "Format-Volume*",
  "format-volume*",
  "Initialize-Disk*",
  "Clear-Disk*",
  "diskpart*",
  // Windows: cmd.exe recursive deletes and formatting.
  "rmdir /s*",
  "rd /s*",
  "del /s*",
  "del /q*",
  "erase /s*",
  "format *",
  // Windows: registry, execution policy, power, and download-and-run.
  "reg delete*",
  "Set-ExecutionPolicy*",
  "set-executionpolicy*",
  "Stop-Computer*",
  "Restart-Computer*",
  "shutdown*",
  "Invoke-Expression*",
  "invoke-expression*",
  "iex *",
  "*| iex*",
  "*|iex*",
  "curl * | powershell*",
  "curl * | pwsh*",
  "iwr * | iex*",
  "irm * | iex*",
];

/** Baseline rules for a mode, before the user's Claude allow/ask/deny lists are applied. */
export function modeBaseline(mode: PermissionMode): PermissionRule[] {
  const all = (effect: PermissionRule["effect"]): PermissionRule => ({
    action: "*",
    resource: "*",
    effect,
  });
  switch (mode) {
    case "bypassPermissions":
      return [all("allow")];
    case "auto":
      // No classifier exists on the opencode side; auto approximates to "allow unless a
      // Claude ask/deny rule says otherwise". Only destructive shell commands ask (paths
      // outside the project are allowed); user allow rules appended later override them.
      return [
        all("allow"),
        ...AUTO_MODE_DANGEROUS_SHELL_PATTERNS.map((resource): PermissionRule => ({
          action: "shell",
          resource,
          effect: "ask",
        })),
      ];
    case "acceptEdits":
      return [
        all("allow"),
        { action: "shell", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "default":
      return [
        all("allow"),
        { action: "edit", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "ask" },
      ];
    case "plan":
      return [
        all("allow"),
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "external_directory", resource: "*", effect: "deny" },
      ];
  }
}

export interface BuildRulesetOptions {
  mode: PermissionMode;
  claude: ClaudePermissionLists;
  /** Worktree isolation: anything outside the worktree is denied outright. */
  isolated: boolean;
  /** Tool names to disable entirely (Claude's `disallowedTools`, mapped to opencode names). */
  disallowedTools?: string[];
}

/**
 * Builds the session ruleset. Order encodes Claude's precedence (deny > ask > allow):
 * baseline, then allow, then ask, then deny, then isolation.
 */
export function buildRuleset(opts: BuildRulesetOptions): PermissionRule[] {
  const rules = [...modeBaseline(opts.mode)];
  if (opts.mode !== "bypassPermissions" && opts.mode !== "plan") {
    rules.push(...opts.claude.allow.flatMap((e) => translateClaudeRule(e, "allow")));
  }
  if (opts.mode !== "bypassPermissions") {
    rules.push(...opts.claude.ask.flatMap((e) => translateClaudeRule(e, "ask")));
  }
  rules.push(...opts.claude.deny.flatMap((e) => translateClaudeRule(e, "deny")));
  for (const tool of opts.disallowedTools ?? []) {
    rules.push({ action: tool, resource: "*", effect: "deny" });
  }
  if (opts.isolated) {
    rules.push({ action: "external_directory", resource: "*", effect: "deny" });
  }
  return rules;
}

/** Reads and merges permission lists from user, project and local Claude settings. */
export async function loadClaudePermissions(projectDir: string): Promise<ClaudePermissionLists> {
  const files = [
    join(homedir(), ".claude", "settings.json"),
    join(projectDir, ".claude", "settings.json"),
    join(projectDir, ".claude", "settings.local.json"),
  ];
  const merged: ClaudePermissionLists = { allow: [], ask: [], deny: [] };
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    const perms = (
      parsed as { permissions?: Partial<Record<keyof ClaudePermissionLists, unknown>> }
    ).permissions;
    if (!perms) continue;
    for (const key of ["allow", "ask", "deny"] as const) {
      const list = perms[key];
      if (Array.isArray(list)) merged[key].push(...list.filter((v) => typeof v === "string"));
    }
  }
  return merged;
}
