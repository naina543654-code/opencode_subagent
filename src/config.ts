import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { PERMISSION_MODES } from "./permissions.js";

const ConfigSchema = z.object({
  /** `provider/model`, used when neither the call nor the agent definition names one. */
  defaultModel: z.string().default("opencode-go/deepseek-v4.1-flash"),
  /** Claude Code does not expose the parent's permission mode to MCP servers, so pick one here. */
  defaultPermissionMode: z.enum(PERMISSION_MODES).default("auto"),
  /**
   * Ask opencode to run without external plugins. opencode v2 dropped the
   * `--pure` serve flag, so this is passed as `OPENCODE_PURE=1` (best effort:
   * ignored by builds that no longer read it).
   */
  pure: z.boolean().default(true),
  /** Path to the opencode binary. */
  opencodeBin: z.string().default("opencode"),
  maxConcurrent: z.number().int().positive().default(8),
  /** Result text above this many characters is truncated; the full text is written to a file. */
  maxResultChars: z.number().int().positive().default(80_000),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * Where the config file is looked for, in order. The primary path mirrors
 * opencode's own `~/.config/opencode` layout on every platform (on Windows
 * that is `%USERPROFILE%\.config\opencode-subagent-mcp\config.json`); on
 * Windows `%APPDATA%\opencode-subagent-mcp\config.json` is accepted too.
 */
export function configCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.OPENCODE_SUBAGENT_CONFIG) return [env.OPENCODE_SUBAGENT_CONFIG];
  const paths = [
    join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode-subagent-mcp", "config.json"),
  ];
  if (process.platform === "win32" && env.APPDATA) {
    paths.push(join(env.APPDATA, "opencode-subagent-mcp", "config.json"));
  }
  return paths;
}

export const CONFIG_PATH = configCandidates()[0]!;

/** Loads the optional config file; env vars OPENCODE_SUBAGENT_MODEL / _MODE override it. */
export async function loadConfig(path?: string): Promise<Config> {
  let raw: unknown = {};
  for (const candidate of path ? [path] : configCandidates()) {
    try {
      raw = JSON.parse(await readFile(candidate, "utf8"));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`invalid config ${candidate}: ${(err as Error).message}`, { cause: err });
      }
    }
  }
  const env = {
    ...(process.env.OPENCODE_SUBAGENT_MODEL && {
      defaultModel: process.env.OPENCODE_SUBAGENT_MODEL,
    }),
    ...(process.env.OPENCODE_SUBAGENT_MODE && {
      defaultPermissionMode: process.env.OPENCODE_SUBAGENT_MODE,
    }),
  };
  return ConfigSchema.parse({ ...(raw as object), ...env });
}

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** Parses `provider/model` and the v2 `provider/model#variant` form. */
export function parseModel(model: string): ModelRef {
  const hash = model.indexOf("#");
  const base = hash === -1 ? model : model.slice(0, hash);
  const variant = hash === -1 ? undefined : model.slice(hash + 1) || undefined;
  const slash = base.indexOf("/");
  if (slash <= 0 || slash === base.length - 1) {
    throw new Error(`model must be "provider/model", got "${model}"`);
  }
  return {
    providerID: base.slice(0, slash),
    id: base.slice(slash + 1),
    ...(variant && { variant }),
  };
}
