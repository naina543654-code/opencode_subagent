import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, extname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Ports never to bind: opencode v1 defaults, and the v2 shared background
 * service defaults (49374 on macOS/Linux/WSL, 28894 on native Windows).
 */
const RESERVED_PORTS = new Set([4096, 4097, 28894, 44098, 44099, 49374]);

export interface OpencodeServer {
  url: string;
  password: string;
  version: string;
  process: ChildProcess;
  close(): void;
}

export interface StartOptions {
  bin: string;
  pure: boolean;
  timeoutMs?: number;
}

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        srv.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0));
      });
    });
    if (port && !RESERVED_PORTS.has(port)) return port;
  }
}

// ---------------------------------------------------------------------------
// Spawning opencode, including native Windows where npm installs it as a
// `opencode.cmd` shim. Node refuses to spawn `.cmd`/`.bat` files directly
// (EINVAL since the CVE-2024-27980 fix), so those go through `cmd.exe /c`.
// ---------------------------------------------------------------------------

export interface ResolvedCommand {
  command: string;
  args: string[];
  /** True when `command` is cmd.exe wrapping a .cmd/.bat shim. */
  viaCmd: boolean;
}

/** Finds `bin` on PATH, preferring a real executable over a batch shim on Windows. */
export function resolveOnPath(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (bin.includes("/") || bin.includes("\\") || extname(bin)) return bin;
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions =
    platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  // A native .exe can be spawned (and killed) directly; a .cmd shim cannot,
  // so look for executables across the whole PATH before settling for a shim.
  const ordered =
    platform === "win32"
      ? [...extensions.filter((e) => /^\.(exe|com)$/i.test(e)), ...extensions]
      : extensions;
  for (const ext of ordered) {
    for (const dir of dirs) {
      const candidate = join(dir, bin + ext.toLowerCase());
      if (existsSync(candidate)) return candidate;
      const upper = join(dir, bin + ext.toUpperCase());
      if (upper !== candidate && existsSync(upper)) return upper;
    }
  }
  return bin;
}

function quoteForCmd(value: string): string {
  return /[\s"&|<>^%]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function resolveCommand(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedCommand {
  const resolved = resolveOnPath(bin, env, platform);
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const line = [resolved, ...args].map(quoteForCmd).join(" ");
    return {
      command: env.ComSpec ?? "cmd.exe",
      // /d: no AutoRun, /s: strip the outer quotes we add around the line.
      args: ["/d", "/s", "/c", `"${line}"`],
      viaCmd: true,
    };
  }
  return { command: resolved, args, viaCmd: false };
}

function spawnOpencode(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { child: ChildProcess; viaCmd: boolean } {
  const resolved = resolveCommand(bin, args, env);
  const child = spawn(resolved.command, resolved.args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    // The cmd.exe line is already quoted as one argument; don't let Node re-quote it.
    windowsVerbatimArguments: resolved.viaCmd,
    // Own process group on POSIX so close() can signal the whole tree.
    detached: process.platform !== "win32",
  });
  return { child, viaCmd: resolved.viaCmd };
}

/** Kills a process and its children; `child.kill` alone leaves shim children behind. */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    // Claude Code gives stdio servers ~300ms after stdin closes before it
    // ends the tree itself; taskkill /T is the fast, reliable way to take
    // the cmd.exe shim and the real opencode process down together.
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
  }
  const pid = child.pid;
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, 3_000).unref();
}

const INSTALL_HINT =
  "Install opencode v2 (`npm install -g @opencode/cli` on Windows; see https://opencode.ai/docs) " +
  "and log in with `opencode auth login`. If the v1 package is installed, remove it first " +
  "(`npm uninstall -g opencode-ai`) — both ship an `opencode` command.";

/** Parses `opencode v2.4.5` / `2.4.5` style version output. */
export function parseVersion(output: string): { major: number; version: string } | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!match) return undefined;
  return { major: Number(match[1]), version: match[0] };
}

async function checkVersion(bin: string): Promise<string> {
  const resolved = resolveCommand(bin, ["--version"]);
  let output: string;
  try {
    const { stdout, stderr } = await execFileAsync(resolved.command, resolved.args, {
      timeout: 15_000,
      windowsVerbatimArguments: resolved.viaCmd,
    });
    output = `${stdout}\n${stderr}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`opencode binary "${bin}" not found on PATH. ${INSTALL_HINT}`, {
        cause: err,
      });
    }
    throw new Error(
      `could not run "${bin} --version": ${(err as Error).message}. ${INSTALL_HINT}`,
      {
        cause: err,
      },
    );
  }
  const parsed = parseVersion(output);
  if (!parsed) {
    throw new Error(`could not parse opencode version from "${output.trim()}". ${INSTALL_HINT}`);
  }
  if (parsed.major < 2) {
    throw new Error(
      `opencode ${parsed.version} is the v1 line, whose server API this MCP server no longer ` +
        `speaks. ${INSTALL_HINT}`,
    );
  }
  return parsed.version;
}

// ---------------------------------------------------------------------------
// Orphan reaping: a previous MCP process may have died (SIGKILL, crash)
// without stopping its private opencode server. Each server is recorded as
// `<mcp pid>.json` while it runs; on startup, servers whose owner is gone
// are killed — but only after verifying the recorded pid still belongs to
// an `opencode serve` on the recorded port, so a reused pid is never killed.
// ---------------------------------------------------------------------------

const PID_DIR = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "opencode-subagent-mcp");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function commandLine(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { timeout: 10_000 },
      );
      return stdout.trim() || undefined;
    }
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
      timeout: 10_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function reapOrphans(): Promise<void> {
  let files: string[];
  try {
    files = readdirSync(PID_DIR);
  } catch {
    return;
  }
  for (const file of files) {
    const owner = Number(file.replace(/\.json$/, ""));
    if (!owner || alive(owner)) continue;
    const path = join(PID_DIR, file);
    try {
      const { pid, port } = JSON.parse(readFileSync(path, "utf8")) as {
        pid: number;
        port?: number;
      };
      if (pid && alive(pid)) {
        const cmdline = await commandLine(pid);
        const looksLikeOurs =
          cmdline !== undefined &&
          /opencode/i.test(cmdline) &&
          cmdline.includes("serve") &&
          (port === undefined || cmdline.includes(String(port)));
        if (looksLikeOurs) {
          if (process.platform === "win32") {
            await execFileAsync("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(
              () => undefined,
            );
          } else {
            process.kill(pid, "SIGTERM");
          }
        }
      }
    } catch {
      // Already gone; nothing to reap.
    }
    rmSync(path, { force: true });
  }
}

/** Spawns a private, password-protected `opencode serve` (v2) on a random loopback port. */
export async function startOpencodeServer(opts: StartOptions): Promise<OpencodeServer> {
  const version = await checkVersion(opts.bin);
  const port = await freePort();
  const password = randomBytes(24).toString("base64url");
  const args = ["serve", "--hostname", "127.0.0.1", "--port", String(port)];

  const { child } = spawnOpencode(opts.bin, args, {
    ...process.env,
    // v2 reads OPENCODE_PASSWORD (v1 used OPENCODE_SERVER_PASSWORD). Setting
    // it also keeps the password out of the server's startup output.
    OPENCODE_PASSWORD: password,
    ...(opts.pure && { OPENCODE_PURE: "1" }),
  });

  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      killTree(child);
      reject(
        new Error(`opencode serve did not start within ${opts.timeoutMs ?? 20_000}ms\n${output}`),
      );
    }, opts.timeoutMs ?? 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      // v2 prints `server listening on http://127.0.0.1:<port>`.
      const match = /server listening on (https?:\/\/\S+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`opencode binary "${opts.bin}" not found on PATH. ${INSTALL_HINT}`)
          : err,
      );
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`opencode serve exited with code ${code}\n${output}`));
    });
  });

  // Keep draining output so the child never blocks on a full pipe.
  child.stdout?.resume();
  child.stderr?.resume();

  const pidFile = join(PID_DIR, `${process.pid}.json`);
  try {
    mkdirSync(PID_DIR, { recursive: true });
    writeFileSync(pidFile, JSON.stringify({ pid: child.pid, port, url }));
  } catch {
    // Orphan reaping is best effort.
  }
  child.once("exit", () => rmSync(pidFile, { force: true }));

  return {
    url,
    password,
    version,
    process: child,
    close() {
      killTree(child);
      rmSync(pidFile, { force: true });
    },
  };
}
