import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { app } from "electron";
import { DEFAULT_CONFIG, resolveHome } from "../../server/src/config.ts";
import { openBackendLog, type BackendLog } from "./backend-log.ts";

const execute = promisify(execFile);
export const home = resolve(resolveHome());
const originFor = (port: number) => `http://127.0.0.1:${port}`;

export function backendArgs(root: string, nodeOptions = "") {
  const dist = join(root, "electron", "dist");
  const args = /(?:^|\s)"?--max[-_]old[-_]space[-_]size(?=[=\s"]|$)/.test(nodeOptions) ? [] : ["--max-old-space-size=384"];
  // Older hot runtimes have a backend.mjs that still imports server/src/*.ts.
  if (!existsSync(join(dist, "server-main.mjs"))) args.push("--import", "tsx");
  return [...args, join(dist, "backend.mjs")];
}

async function readConfig(path: string): Promise<{ port?: number; host?: string; cookieSecret?: string }> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function currentConfig() {
  return readConfig(join(home, "system", "config.json"));
}

async function loginPath() {
  if (process.platform === "win32") return process.env.Path ?? process.env.PATH ?? "";
  const fallback = [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  let path = "";
  try {
    const { stdout } = await execute(process.env.SHELL || "/bin/zsh", ["-lc", 'printf %s "$PATH"'], {
      encoding: "utf8", signal: AbortSignal.timeout(2000), killSignal: "SIGKILL",
    });
    path = stdout.trim().split("\n").at(-1) ?? "";
  } catch { /* A GUI launch must also work with an unavailable login shell. */ }
  return [...new Set([path, ...fallback].join(delimiter).split(delimiter).filter(isAbsolute))].join(delimiter);
}

async function probe(port: number, host = "127.0.0.1") {
  try {
    const response = await fetch(`http://${host}:${port}/api/me`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    await response.body?.cancel();
    return response.status === 200 || response.status === 401 ? "hob" : "occupied";
  } catch (error) {
    if (((error as Error).cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED") return "free";
    throw error;
  }
}

// An HTTP status alone does not establish who owns a loopback port on a shared Mac.
// Only hand a reusable Hob cookie to a listener that can already read this user's config.
async function verifyListenerOwner(port: number) {
  if (process.platform === "win32") return;
  const { stdout } = await execute("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fu"], { timeout: 3000 });
  const owners = stdout.split("\n").filter(line => line.startsWith("u")).map(line => Number(line.slice(1)));
  if (!owners.length || owners.some(uid => uid !== process.getuid?.() && uid !== 0)) {
    throw new Error(`无法确认端口 ${port} 由当前用户的 Hob 服务监听。`);
  }
}

export class ServerRunner {
  private child?: ChildProcess;
  private restartRequested = false;
  managed = false;

  constructor(private root: string, private packaged: boolean, private onExit: (restartAfterBackup: boolean) => void) {}

  get currentRoot() { return this.root; }

  setRoot(nextRoot: string) { this.root = nextRoot; }

  get managedExited() { return this.managed && !this.child; }

  async start(signal: AbortSignal): Promise<string> {
    let config = await currentConfig();
    if (!config.port) config = { ...await readConfig(join(home, "config.json")), ...config };
    const port = Number(process.env.HOB_PORT ?? config.port ?? DEFAULT_CONFIG.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Hob 端口无效");
    // A CLI may already own this home on the saved port even if this launch requests another.
    let listenPort = port;
    const host = process.env.HOB_HOST || config.host || DEFAULT_CONFIG.host;
    const candidates = new Set([port, Number(config.port ?? port)]);
    for (const candidate of candidates) {
      if (!candidate) continue;
      const status = await probe(candidate);
      if (status === "hob") {
        await verifyListenerOwner(candidate);
        this.managed = false;
        return originFor(candidate);
      }
      if (["localhost", "::", "::1"].includes(host) && await probe(candidate, "[::1]") === "hob") {
        throw new Error(`已有 Hob 服务仅在 IPv6 端口 ${candidate} 监听。请让该服务监听 127.0.0.1 后再打开桌面端。`);
      }
      if (status === "occupied" && candidate === port) listenPort = 0;
    }
    // A service bound only to a LAN address cannot safely be probed through 127.0.0.1.
    if (!["127.0.0.1", "localhost", "0.0.0.0", "::", "::1"].includes(host)) {
      throw new Error(`Hob 的监听地址 ${host} 无法通过 127.0.0.1 连接。请在 system/config.json 中配置本地监听地址。`);
    }
    // 后端子进程的 stdout/stderr 落盘：桌面版没有终端，出问题时只能查这里
    let log: BackendLog | undefined;
    try {
      log = openBackendLog(join(app.getPath("userData"), "logs"));
      log.write(`[${new Date().toISOString()}] Hob ${app.getVersion()} backend starting · port ${listenPort || "auto"} · ${process.platform} ${process.arch} · node ${process.versions.node}\n`);
    } catch (error) {
      process.stderr.write(`无法写入后端日志：${error instanceof Error ? error.message : String(error)}\n`);
    }
    const writeLog = (text: string) => {
      try { log?.write(text); } catch { /* 日志写失败不能影响服务本身 */ }
    };
    const path = await loginPath();
    const env = { ...process.env };
    if (process.platform === "win32") {
      for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
    }
    // Resolve the hot runtime's bin link so the shim can locate the bundled executable.
    env.PATH = this.packaged ? [path, await realpath(join(this.root, "bin"))].filter(Boolean).join(delimiter) : path;
    signal.throwIfAborted();
    const child = spawn(process.execPath, backendArgs(this.root, process.env.NODE_OPTIONS), {
      cwd: this.root,
      env: {
        ...env, ELECTRON_RUN_AS_NODE: "1", HOB_HOME: home, HOB_PORT: String(listenPort),
        // 运行时解压在 userData 里，bin/node(.cmd) 靠这个环境变量找回 Hob 可执行文件。
        HOB_DESKTOP_EXE: process.execPath,
        ...(host === "localhost" || host === "::1" ? { HOB_HOST: "127.0.0.1" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child = child;
    this.managed = true;
    child.on("message", (message: unknown) => {
      // 备份恢复后后端要求重启：记下来，等子进程退出后由 onExit 触发重新拉起
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "hob:restart-after-backup") {
        this.restartRequested = true;
        child.kill("SIGTERM");
      }
    });
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      writeLog(chunk.toString());
      process.stdout.write(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-3000);
      writeLog(chunk.toString());
      process.stderr.write(chunk);
    });
    child.once("exit", (code, signal) => {
      writeLog(`[${new Date().toISOString()}] backend exited · code ${code ?? "-"} · signal ${signal ?? "-"}\n`);
      if (this.child !== child) return;
      this.child = undefined;
      const restart = this.restartRequested;
      this.restartRequested = false;
      this.onExit(restart);
    });
    const startup = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const ready = once(child, "message", { signal: startup });
    const exited = once(child, "exit", { signal: startup }).then(([code, reason]) => {
      throw new Error(`Hob 服务已退出 (${reason ?? code})\n${stderr.trim()}`);
    });
    try {
      const [message] = await Promise.race([ready, exited]);
      if (!Number.isInteger(message?.port) || message.port <= 0 || await probe(message.port) !== "hob") {
        throw new Error("Hob 服务启动后未通过健康检查");
      }
      writeLog(`[${new Date().toISOString()}] backend ready · port ${message.port}\n`);
      return originFor(message.port);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop() {
    const child = this.child;
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      child.kill("SIGTERM");
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
}
