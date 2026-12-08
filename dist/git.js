import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
/**
 * Runs git. On Windows `git` resolves to git.exe via PATH (Git for Windows),
 * which Node can spawn directly; no shell or .cmd shim is involved.
 */
export async function git(cwd, args) {
    // Long paths are common in deep Windows checkouts; don't let git refuse them.
    const count = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
    const env = {
        ...process.env,
        GIT_CONFIG_COUNT: String(count + 1),
        [`GIT_CONFIG_KEY_${count}`]: "core.longpaths",
        [`GIT_CONFIG_VALUE_${count}`]: "true",
    };
    const { stdout } = await execFileAsync("git", args, {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
        env,
    });
    return stdout.trim();
}
export async function tryGit(cwd, args) {
    try {
        return await git(cwd, args);
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=git.js.map