import { describe, expect, it } from "vitest";
import { parseVersion, resolveCommand } from "./server.js";

describe("parseVersion", () => {
  it("parses v2 and v1 version output", () => {
    expect(parseVersion("opencode v2.4.5\n")).toEqual({ major: 2, version: "2.4.5" });
    expect(parseVersion("1.19.6")).toEqual({ major: 1, version: "1.19.6" });
    expect(parseVersion("no version here")).toBeUndefined();
  });
});

describe("resolveCommand", () => {
  it("spawns a Windows .cmd shim through cmd.exe", () => {
    const resolved = resolveCommand(
      String.raw`C:\Users\dev\AppData\Roaming\npm\opencode.cmd`,
      ["serve", "--hostname", "127.0.0.1", "--port", "1234"],
      { ComSpec: String.raw`C:\Windows\System32\cmd.exe` },
      "win32",
    );
    expect(resolved.viaCmd).toBe(true);
    expect(resolved.command).toBe(String.raw`C:\Windows\System32\cmd.exe`);
    expect(resolved.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(resolved.args[3]).toContain("opencode.cmd");
    expect(resolved.args[3]).toContain("serve --hostname 127.0.0.1 --port 1234");
  });

  it("quotes shim paths containing spaces", () => {
    const resolved = resolveCommand(
      String.raw`C:\Program Files\nodejs\opencode.cmd`,
      ["--version"],
      {},
      "win32",
    );
    expect(resolved.args[3]).toBe(String.raw`""C:\Program Files\nodejs\opencode.cmd" --version"`);
  });

  it("spawns a Windows .exe directly", () => {
    const resolved = resolveCommand(String.raw`C:\tools\opencode.exe`, ["serve"], {}, "win32");
    expect(resolved).toEqual({
      command: String.raw`C:\tools\opencode.exe`,
      args: ["serve"],
      viaCmd: false,
    });
  });

  it("leaves POSIX commands alone", () => {
    const resolved = resolveCommand("opencode", ["serve"], { PATH: "/nonexistent" }, "linux");
    expect(resolved).toEqual({ command: "opencode", args: ["serve"], viaCmd: false });
  });
});
