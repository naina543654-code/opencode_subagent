#!/usr/bin/env node
/**
 * Plugin launcher: starts the published MCP server via npx on every platform.
 *
 * The plugin manifest cannot name `npx` directly (on native Windows npx is a
 * .cmd shim, which Claude Code's spawn cannot execute: "spawn npx ENOENT")
 * and cannot name `cmd /c npx` either (that breaks macOS/Linux). So the
 * manifest runs `node scripts/launch.mjs` — node is a real executable
 * everywhere — and this script spawns npx the way the platform requires,
 * inheriting stdio so the MCP protocol passes through untouched.
 */
import { spawn } from "node:child_process";

const PACKAGE = "opencode-subagent-mcp@0.2.0";
const args = ["-y", PACKAGE, ...process.argv.slice(2)];

const child =
  process.platform === "win32"
    ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `npx ${args.join(" ")}`], {
        stdio: "inherit",
        windowsVerbatimArguments: true,
      })
    : spawn("npx", args, { stdio: "inherit" });

child.on("error", (err) => {
  console.error(`failed to start ${PACKAGE} via npx: ${err.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
