// 任务里「跑命令」用哪个 shell：Linux/macOS 用 bash；Windows 上依次找 Git Bash、WSL、PowerShell。
// 探测本身是纯函数（平台 + 候选路径 → 选中的 shell），真实环境的查找只做一次，之后复用。
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { win32 } from "node:path";
import { Type } from "typebox";
import type { BashOperations, BashSpawnHook, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createBashTool, createPowerShellTool } from "@earendil-works/pi-coding-agent";
import { t } from "../../shared/i18n.ts";
import type { ShellInfo, ShellKind } from "../../shared/types.ts";

export type WindowsShellKind = Exclude<ShellKind, "posix" | "none">;

export interface ShellCandidate {
  kind: WindowsShellKind;
  path: string;
}

/** 选中的 shell。path 是选中的可执行文件；posix 找不到 /bin/bash 时也可以为空（交给引擎按 PATH 找）。 */
export interface ShellChoice {
  kind: ShellKind;
  path?: string;
}

export interface ShellIo {
  /** 文件在不在。Windows 上要用 access(F_OK)：existsSync 会拒绝 Store 里的可执行别名。 */
  exists(path: string): boolean;
  /** where/which 找到的第一个可执行文件。 */
  which(name: string): string | undefined;
  /** WSL 能不能真的跑 bash（装了 wsl.exe 不等于装了发行版）。 */
  wslUsable(path: string): boolean;
}

/** 优先级：Git Bash 的 POSIX 语义最接近任务现在用的 bash；其次是 WSL；最后才是 PowerShell。 */
const SHELL_ORDER: WindowsShellKind[] = ["git-bash", "wsl", "powershell"];

/** 纯函数：Windows 上按优先级从候选里挑一个；其它平台一律用系统 bash。 */
export function chooseShell(platform: string, candidates: readonly ShellCandidate[]): ShellChoice {
  if (platform !== "win32") return { kind: "posix" };
  for (const kind of SHELL_ORDER) {
    const found = candidates.find((candidate) => candidate.kind === kind && candidate.path);
    if (found) return { kind, path: found.path };
  }
  return { kind: "none" };
}

/** System32/Sysnative 下的 bash.exe 是 WSL 的启动器（按 -s 从 stdin 读脚本），不是 Git Bash。 */
export function isWslBashPath(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalized = win32.normalize(path).toLowerCase();
  const systemRoot = env.SystemRoot ?? env.windir;
  if (systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)) {
    return ["System32", "Sysnative"].some((directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase());
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

/** 纯函数：按环境变量和 io 列出这台 Windows 上能用的 shell，顺序就是优先级。 */
export function windowsShellCandidates(env: NodeJS.ProcessEnv, io: ShellIo): ShellCandidate[] {
  const candidates: ShellCandidate[] = [];
  const seen = new Set<string>();
  const add = (kind: WindowsShellKind, path: string | undefined) => {
    if (!path || !io.exists(path)) return;
    const key = win32.normalize(path).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ kind, path });
  };

  const programFiles = env.ProgramFiles ?? "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const systemRoot = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  const localAppData = env.LOCALAPPDATA;

  // 1. Git for Windows 的常见安装位置
  add("git-bash", win32.join(programFiles, "Git", "bin", "bash.exe"));
  add("git-bash", win32.join(programFilesX86, "Git", "bin", "bash.exe"));
  if (localAppData) add("git-bash", win32.join(localAppData, "Programs", "Git", "bin", "bash.exe"));
  // 2. PATH 上的 bash.exe（Cygwin、MSYS2、Git Bash）；System32 的那个算 WSL
  const onPath = io.which("bash.exe") ?? io.which("bash");
  if (onPath) {
    if (isWslBashPath(onPath, env)) {
      if (io.wslUsable(onPath)) add("wsl", onPath);
    } else {
      add("git-bash", onPath);
    }
  }
  // 3. WSL：System32 的 bash.exe 启动器，或确认能跑的 wsl.exe
  const legacy = win32.join(systemRoot, "System32", "bash.exe");
  if (io.exists(legacy) && io.wslUsable(legacy)) add("wsl", legacy);
  const wsl = io.which("wsl.exe") ?? win32.join(systemRoot, "System32", "wsl.exe");
  if (io.exists(wsl) && io.wslUsable(wsl)) add("wsl", wsl);
  // 4. PowerShell 7（pwsh）优先，然后 Windows PowerShell 5.1
  add("powershell", io.which("pwsh.exe") ?? io.which("pwsh"));
  add("powershell", win32.join(programFiles, "PowerShell", "7", "pwsh.exe"));
  add("powershell", io.which("powershell.exe") ?? io.which("powershell"));
  add("powershell", win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  return candidates;
}

const realShellIo: ShellIo = {
  exists(path) {
    try {
      accessSync(path, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  },
  which(name) {
    try {
      const result = spawnSync("where", [name], { encoding: "utf8", timeout: 5000, windowsHide: true });
      if (result.status !== 0 || !result.stdout) return undefined;
      const found = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && realShellIo.exists(line));
      // PATH 里同时有 Git Bash 和 WSL 的 bash.exe 时先用 Git Bash。
      return found.find((path) => !isWslBashPath(path)) ?? found[0];
    } catch {
      return undefined;
    }
  },
  wslUsable(path) {
    try {
      // 装了 wsl.exe / 启用了 WSL 都不代表装了发行版；真正跑一次 bash 才算能用。
      // System32\bash.exe 是 WSL 启动器，直接收 -c；wsl.exe 要把命令交给发行版里的 bash。
      const args = win32.basename(path).toLowerCase() === "bash.exe" ? ["-c", "exit 0"] : ["-e", "bash", "-c", "exit 0"];
      return spawnSync(path, args, { timeout: 6000, windowsHide: true, stdio: "ignore" }).status === 0;
    } catch {
      return false;
    }
  },
};

/** 按平台挑 shell；测试可以传入假的环境和 io。 */
export function detectShellFor(platform: string, env: NodeJS.ProcessEnv, io: ShellIo): ShellChoice {
  if (platform !== "win32") return { kind: "posix", ...(io.exists("/bin/bash") ? { path: "/bin/bash" } : {}) };
  return chooseShell(platform, windowsShellCandidates(env, io));
}

let cachedShell: ShellChoice | undefined;

/** 这台机器的命令环境（进程内只探测一次）。 */
export function detectShell(): ShellChoice {
  if (cachedShell) return cachedShell;
  cachedShell = detectShellFor(process.platform, process.env, realShellIo);
  const info = shellInfo(cachedShell);
  console.log(`命令环境：${info.label}${info.path ? `（${info.path}）` : ""}`);
  return cachedShell;
}

/** 给设置 → 关于 用的展示信息；文案按当前界面语言。 */
export function shellInfo(choice: ShellChoice = detectShell()): ShellInfo {
  const label = choice.kind === "git-bash" ? "Git Bash"
    : choice.kind === "wsl" ? "WSL Bash"
    : choice.kind === "powershell" ? (choice.path && /(?:^|[\\/])pwsh\.exe$/i.test(choice.path) ? "PowerShell 7" : "Windows PowerShell")
    : choice.kind === "posix" ? "Bash"
    : t("未找到");
  return {
    kind: choice.kind,
    label,
    ...(choice.path ? { path: choice.path } : {}),
    ...(choice.kind === "none" ? { hint: t("没有找到可用的 shell。装 Git for Windows（自带 Git Bash）后重启 Hob：https://git-scm.com/download/win") } : {}),
  };
}

function powerShellDescription(choice: ShellChoice): string {
  const name = choice.path && /(?:^|[\\/])pwsh\.exe$/i.test(choice.path) ? "PowerShell 7" : "Windows PowerShell 5.1";
  return [
    `在这台 Windows 机器的 ${name} 里执行一条命令，返回 stdout 和 stderr（太长只留最后一段）。`,
    `注意：这台机器没有可用的 bash，当前 shell 是 ${name}，命令要按 PowerShell 写。Windows PowerShell 5.1 不支持 &&、||（PowerShell 7 才支持），几条命令分几次调用，或者用分号 ; 连起来；没有 export，环境变量写成 $env:NAME = "..."。`,
    "路径用 Windows 写法（C:\\Users\\...）；列目录用 Get-ChildItem（dir、ls 也能用），读文件用 Get-Content，删除用 Remove-Item；node、npm、git 这类程序照常直接写名字。",
    "可选 timeout（秒）。跑得久的放后台，把输出写进文件，之后再读。",
  ].join("\n");
}

const WSL_DESCRIPTION = [
  "在 WSL 的 bash 里执行一条命令，返回 stdout 和 stderr（太长只留最后一段）。",
  "这是 Windows 里的 Linux 环境：Windows 磁盘在 /mnt/c/...，cwd 会由 WSL 自动换算；node、npm 用的是 WSL 里装的那一套，不是 Windows 上的。",
  "可选 timeout（秒）。",
].join("\n");

const MISSING_SHELL_MESSAGE = "这台 Windows 机器上没有找到可用的 shell：Git Bash、WSL 和 PowerShell 都没有，现在执行不了命令。请用户装 Git for Windows（https://git-scm.com/download/win，自带 Git Bash），装好后重启 Hob。";

/** 一条命令都跑不了时的占位工具：把可操作的提示直接交给模型，别再回答「没有 shell、什么也做不了」。 */
function missingShellTool(): ToolDefinition<any, any> {
  return {
    name: "bash",
    label: "bash",
    description: `执行命令（当前不可用：这台 Windows 机器上没有找到 Git Bash、WSL 或 PowerShell。调用会返回怎么装上 Git for Windows。）`,
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to execute" }),
      timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
    }),
    execute: async () => ({ content: [{ type: "text", text: MISSING_SHELL_MESSAGE }], details: undefined, isError: true }),
  };
}

/** 通过 wsl.exe 跑一条命令；wsl.exe 没有 bash.exe 启动器那种 stdin 约定，只能显式传 -c。 */
export function createWslOperations(wslPath: string): BashOperations {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const child = spawn(wslPath, ["-e", "bash", "-c", command], {
        cwd, env: env ?? process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (done: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        done();
      };
      // 超时/取消时连同管道一起关掉：只 kill 的话，后台子进程还握着 stdout，close 要等到它退出。
      const abort = () => { child.stdout?.destroy(); child.stderr?.destroy(); child.kill(); };
      if (timeout) timer = setTimeout(() => { timedOut = true; abort(); }, timeout * 1000);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.once("error", (error) => finish(() => reject(error)));
      child.once("close", (code) => finish(() => {
        if (signal?.aborted) reject(new Error("aborted"));
        else if (timedOut) reject(new Error(`timeout:${timeout}`));
        else resolve({ exitCode: code });
      }));
    }),
  };
}

export interface CommandToolOptions {
  spawnHook?: BashSpawnHook;
}

/** 造「跑命令」工具。名字始终是 bash（任务、权限、界面都按这个名字认），实际用哪个 shell 由探测结果决定。 */
export function createCommandTool(cwd: string, options: CommandToolOptions = {}, choice: ShellChoice = detectShell()): ToolDefinition<any, any> {
  if (choice.kind === "posix") return createBashTool(cwd, options);
  if (choice.kind === "git-bash") {
    const tool = createBashTool(cwd, { ...options, ...(choice.path ? { shellPath: choice.path } : {}) });
    return { ...tool, description: `${tool.description}\n（这台 Windows 机器用的是 Git Bash：命令按 bash 写，路径用 /c/... 或 C:\\... 都行。）` };
  }
  if (choice.kind === "wsl") {
    // System32\bash.exe 是 WSL 的启动器，引擎知道按 -s 从 stdin 喂脚本；wsl.exe 要自己传 -c。
    if (choice.path && win32.basename(choice.path).toLowerCase() === "bash.exe") return createBashTool(cwd, { ...options, shellPath: choice.path });
    const tool = createBashTool(cwd, { ...options, operations: createWslOperations(choice.path ?? "wsl.exe") });
    return { ...tool, description: WSL_DESCRIPTION };
  }
  if (choice.kind === "powershell") {
    const tool = createPowerShellTool(cwd, options);
    return {
      ...tool, name: "bash", label: "bash", description: powerShellDescription(choice),
      promptSnippet: "执行命令（当前是 Windows PowerShell，不是 bash）",
    };
  }
  return missingShellTool();
}
