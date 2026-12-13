import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  chooseShell, createCommandTool, createWslOperations, detectShellFor, isWslBashPath,
  shellInfo, windowsShellCandidates, type ShellIo,
} from "../src/shell.ts";

const env = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  SystemRoot: "C:\\Windows",
  LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
};

function fakeIo(files: string[], where: Record<string, string> = {}, wslWorks = false): ShellIo {
  const set = new Set(files.map((path) => path.toLowerCase()));
  return {
    exists: (path) => set.has(path.toLowerCase()),
    which: (name) => where[name],
    wslUsable: () => wslWorks,
  };
}

const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const pwsh7 = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";

describe("shell selection", () => {
  it("keeps Linux and macOS on the system bash", () => {
    for (const platform of ["linux", "darwin", "freebsd"]) {
      expect(chooseShell(platform, [{ kind: "powershell", path: powershell }])).toEqual({ kind: "posix" });
      expect(detectShellFor(platform, {}, fakeIo(["/bin/bash"]))).toEqual({ kind: "posix", path: "/bin/bash" });
      expect(detectShellFor(platform, {}, fakeIo([]))).toEqual({ kind: "posix" });
    }
  });

  it("prefers Git Bash over WSL and PowerShell regardless of candidate order", () => {
    const candidates = [
      { kind: "powershell" as const, path: powershell },
      { kind: "wsl" as const, path: "C:\\Windows\\System32\\bash.exe" },
      { kind: "git-bash" as const, path: gitBash },
    ];
    expect(chooseShell("win32", candidates)).toEqual({ kind: "git-bash", path: gitBash });
    expect(chooseShell("win32", candidates.slice(0, 2))).toEqual({ kind: "wsl", path: "C:\\Windows\\System32\\bash.exe" });
    expect(chooseShell("win32", candidates.slice(0, 1))).toEqual({ kind: "powershell", path: powershell });
  });

  it("reports none on Windows when nothing usable is installed", () => {
    expect(chooseShell("win32", [])).toEqual({ kind: "none" });
    expect(detectShellFor("win32", env, fakeIo([]))).toEqual({ kind: "none" });
    expect(shellInfo({ kind: "none" }).hint).toContain("Git for Windows");
  });

  it("finds Git Bash in the usual install locations and on PATH", () => {
    const fromProgramFiles = windowsShellCandidates(env, fakeIo([gitBash, powershell]));
    expect(fromProgramFiles[0]).toEqual({ kind: "git-bash", path: gitBash });

    const onPath = "D:\\tools\\Git\\bin\\bash.exe";
    const candidates = windowsShellCandidates(env, fakeIo([onPath, powershell], { "bash.exe": onPath }));
    expect(candidates[0]).toEqual({ kind: "git-bash", path: onPath });
    expect(chooseShell("win32", candidates)).toEqual({ kind: "git-bash", path: onPath });
  });

  it("treats System32 bash.exe as WSL and falls back to PowerShell when WSL cannot run", () => {
    const legacy = "C:\\Windows\\System32\\bash.exe";
    expect(isWslBashPath(legacy, env)).toBe(true);
    expect(isWslBashPath(gitBash, env)).toBe(false);
    const wslCandidates = windowsShellCandidates(env, fakeIo([legacy, powershell], {}, true));
    expect(wslCandidates[0]).toEqual({ kind: "wsl", path: legacy });

    // 启用了 WSL 功能但没装发行版：bash.exe 跑不起来，不能选它。
    const noDistro = windowsShellCandidates(env, fakeIo([legacy, powershell]), false);
    expect(noDistro.some((candidate) => candidate.kind === "wsl")).toBe(false);
    expect(chooseShell("win32", noDistro)).toEqual({ kind: "powershell", path: powershell });

    const wslExe = "C:\\Windows\\System32\\wsl.exe";
    const broken = windowsShellCandidates(env, fakeIo([wslExe, powershell]), false);
    expect(broken.some((candidate) => candidate.kind === "wsl")).toBe(false);
    expect(chooseShell("win32", broken)).toEqual({ kind: "powershell", path: powershell });

    const working = windowsShellCandidates(env, fakeIo([wslExe, powershell], {}, true));
    expect(working[0]).toEqual({ kind: "wsl", path: wslExe });
  });

  it("uses PowerShell 7 when present and labels each shell for the About page", () => {
    const candidates = windowsShellCandidates(env, fakeIo([pwsh7, powershell]));
    expect(candidates[0]).toEqual({ kind: "powershell", path: pwsh7 });
    expect(shellInfo({ kind: "powershell", path: pwsh7 }).label).toBe("PowerShell 7");
    expect(shellInfo({ kind: "powershell", path: powershell }).label).toBe("Windows PowerShell");
    expect(shellInfo({ kind: "git-bash", path: gitBash })).toEqual({ kind: "git-bash", label: "Git Bash", path: gitBash });
    expect(shellInfo({ kind: "posix", path: "/bin/bash" })).toEqual({ kind: "posix", label: "Bash", path: "/bin/bash" });
  });
});

describe("command tool", () => {
  it("keeps the bash tool on Linux and macOS", () => {
    const tool = createCommandTool("/tmp", {}, { kind: "posix" });
    expect(tool.name).toBe("bash");
    expect(tool.description).toContain("bash");
  });

  it("uses the detected Git Bash path", () => {
    const tool = createCommandTool("/tmp", {}, { kind: "git-bash", path: gitBash });
    expect(tool.name).toBe("bash");
    expect(tool.description).toContain("Git Bash");
  });

  it("keeps the bash name for WSL but explains the Linux environment", () => {
    const viaLauncher = createCommandTool("/tmp", {}, { kind: "wsl", path: "C:\\Windows\\System32\\bash.exe" });
    expect(viaLauncher.name).toBe("bash");
    const viaWsl = createCommandTool("/tmp", {}, { kind: "wsl", path: "C:\\Windows\\System32\\wsl.exe" });
    expect(viaWsl.name).toBe("bash");
    expect(viaWsl.description).toContain("WSL");
    expect(viaWsl.description).toContain("/mnt/c");
  });

  it("tells the model it is PowerShell, not bash", () => {
    const tool = createCommandTool("/tmp", {}, { kind: "powershell", path: powershell });
    expect(tool.name).toBe("bash");
    expect(tool.description).toContain("PowerShell");
    expect(tool.description).toContain("没有可用的 bash");
    expect(tool.description).toContain("&&");
    expect(tool.description).toContain("Get-ChildItem");
  });

  it("returns the install hint when no shell exists instead of failing with 'no bash'", async () => {
    const tool = createCommandTool("/tmp", {}, { kind: "none" });
    expect(tool.description).toContain("Git for Windows");
    const result = await (tool.execute as unknown as (id: string, params: { command: string }) => Promise<{ isError?: boolean; content: { text: string }[] }>)("call-1", { command: "ls" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Git for Windows");
    expect(result.content[0].text).toContain("https://git-scm.com/download/win");
  });
});

describe.skipIf(process.platform === "win32")("WSL command transport", () => {
  it("runs the command through the wsl launcher and streams stdout and stderr", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-wsl-"));
    const fake = join(dir, "wsl.exe");
    // 模拟 wsl.exe -e bash -c <command>：参数依次是 -e、bash、-c、命令
    writeFileSync(fake, "#!/bin/sh\nexec sh -c \"$4\"\n");
    chmodSync(fake, 0o755);
    try {
      const chunks: Buffer[] = [];
      const result = await createWslOperations(fake).exec("printf 'hi'; printf 'err' >&2; exit 3", dir, { onData: (data) => chunks.push(data) });
      expect(result.exitCode).toBe(3);
      const output = Buffer.concat(chunks).toString();
      expect(output).toContain("hi");
      expect(output).toContain("err");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a timeout instead of hanging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-wsl-"));
    const fake = join(dir, "wsl.exe");
    writeFileSync(fake, "#!/bin/sh\nexec sh -c \"$4\"\n");
    chmodSync(fake, 0o755);
    try {
      await expect(createWslOperations(fake).exec("sleep 5", dir, { onData: () => {}, timeout: 0.2 }))
        .rejects.toThrow("timeout:0.2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
