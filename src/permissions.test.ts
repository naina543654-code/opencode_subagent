import { describe, expect, it } from "vitest";
import {
  AUTO_MODE_DANGEROUS_SHELL_PATTERNS,
  buildRuleset,
  modeBaseline,
  translateClaudeRule,
} from "./permissions.js";

describe("translateClaudeRule", () => {
  it("maps Bash prefix syntax to the v2 shell action", () => {
    expect(translateClaudeRule("Bash(git push:*)", "deny")).toEqual([
      { action: "shell", resource: "git push *", effect: "deny" },
    ]);
  });

  it("maps PowerShell rules (Claude Code on Windows) to shell", () => {
    expect(translateClaudeRule("PowerShell(Get-ChildItem:*)", "allow")).toEqual([
      { action: "shell", resource: "Get-ChildItem *", effect: "allow" },
    ]);
  });

  it("maps edit-like tools to the edit permission, with a Windows path twin", () => {
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) {
      expect(translateClaudeRule(`${tool}(./src/**)`, "ask")).toEqual([
        { action: "edit", resource: "src/**", effect: "ask" },
        { action: "edit", resource: "src\\**", effect: "ask" },
      ]);
    }
  });

  it("normalizes Windows backslash paths", () => {
    expect(translateClaudeRule(String.raw`Read(.\.env)`, "deny")).toEqual([
      { action: "read", resource: ".env", effect: "deny" },
    ]);
    expect(translateClaudeRule(String.raw`Edit(C:\work\src\**)`, "ask")).toEqual([
      { action: "edit", resource: "C:/work/src/**", effect: "ask" },
      { action: "edit", resource: String.raw`C:\work\src\**`, effect: "ask" },
    ]);
  });

  it("maps WebFetch domains", () => {
    expect(translateClaudeRule("WebFetch(domain:example.com)", "allow")).toEqual([
      { action: "webfetch", resource: "*example.com*", effect: "allow" },
    ]);
  });

  it("maps Agent/Task to subagent", () => {
    expect(translateClaudeRule("Agent", "deny")).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
    ]);
  });

  it("ignores entries without an opencode equivalent", () => {
    expect(translateClaudeRule("mcp__github__create_issue", "allow")).toEqual([]);
  });
});

describe("buildRuleset", () => {
  const claude = { allow: ["Bash(npm test)"], ask: ["Read(./.env)"], deny: ["Bash(rm:*)"] };

  it("orders baseline < allow < ask < deny < isolation", () => {
    const rules = buildRuleset({ mode: "default", claude, isolated: true });
    const tail = rules.slice(modeBaseline("default").length);
    expect(tail.map((r) => r.effect)).toEqual(["allow", "ask", "deny", "deny"]);
    expect(tail.at(-1)).toEqual({
      action: "external_directory",
      resource: "*",
      effect: "deny",
    });
  });

  it("bypassPermissions keeps only deny rules on top of allow-all", () => {
    const rules = buildRuleset({ mode: "bypassPermissions", claude, isolated: false });
    expect(rules.map((r) => r.effect)).toEqual(["allow", "deny"]);
  });

  it("asks for every dangerous shell pattern in auto mode", () => {
    const rules = modeBaseline("auto");
    for (const resource of AUTO_MODE_DANGEROUS_SHELL_PATTERNS) {
      expect(rules).toContainEqual({ action: "shell", resource, effect: "ask" });
    }
    expect(AUTO_MODE_DANGEROUS_SHELL_PATTERNS.length).toBeGreaterThan(0);
  });

  it("covers Windows destructive commands in auto mode", () => {
    for (const resource of [
      "Remove-Item*-Recurse*",
      "remove-item*-force*",
      "rmdir /s*",
      "del /s*",
      "format *",
      "reg delete*",
      "*| iex*",
    ]) {
      expect(AUTO_MODE_DANGEROUS_SHELL_PATTERNS).toContain(resource);
    }
  });

  it("only asks for shell in auto mode, never for paths outside the project", () => {
    const asks = modeBaseline("auto").filter((r) => r.effect === "ask");
    expect(asks.every((r) => r.action === "shell")).toBe(true);
  });

  it("does not add ask rules in bypassPermissions", () => {
    const rules = buildRuleset({
      mode: "bypassPermissions",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
    });
    expect(rules.some((r) => r.effect === "ask")).toBe(false);
  });

  it("keeps a user Claude allow rule after the auto ask rules", () => {
    const rules = buildRuleset({
      mode: "auto",
      claude: { allow: ["Bash(git push:*)"], ask: [], deny: [] },
      isolated: false,
    });
    const lastAsk = rules.reduce((last, r, i) => (r.effect === "ask" ? i : last), -1);
    const allow = rules.findIndex(
      (r) => r.action === "shell" && r.resource === "git push *" && r.effect === "allow",
    );
    expect(lastAsk).toBeGreaterThanOrEqual(0);
    expect(allow).toBeGreaterThan(lastAsk);
  });

  it("plan mode denies edits and shell", () => {
    const rules = buildRuleset({
      mode: "plan",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
    });
    expect(rules).toContainEqual({ action: "edit", resource: "*", effect: "deny" });
    expect(rules).toContainEqual({ action: "shell", resource: "*", effect: "deny" });
  });

  it("appends disallowed tools as deny rules", () => {
    const rules = buildRuleset({
      mode: "auto",
      claude: { allow: [], ask: [], deny: [] },
      isolated: false,
      disallowedTools: ["subagent"],
    });
    expect(rules.at(-1)).toEqual({ action: "subagent", resource: "*", effect: "deny" });
  });
});
