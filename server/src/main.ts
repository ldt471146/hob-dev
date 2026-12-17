import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { engineDir, loadConfig, resolveHome } from "./config.ts";
import { installRenameRetry } from "./fs-retry.ts";
import { oneDriveWarning } from "./home-warning.ts";
import { startCleanupSchedule } from "./cleanup.ts";
import { enforceCacheBudget } from "./cache-budget.ts";
import { cleanupRestoreLeftovers, clearPendingRestore, recoverInterruptedRestore, startBackupSchedule } from "./backups.ts";
import { pruneCommunitySnapshots } from "./community-snapshots.ts";
import { createApp } from "./http.ts";
import { prepareHome } from "./layout.ts";
import { createDesktopUpgrade } from "./desktop-control.ts";
import { createEventsUpgrade } from "./events-ws.ts";
import { PiHost } from "./pi.ts";
import { detectShell } from "./shell.ts";
import { createRuntime, type HobRuntime } from "./runtime.ts";
import { generalSkillsDir, syncGeneralIndex } from "./skills.ts";
import { ensurePlaywrightCli } from "./playwright-cli.ts";
import { readLegacyModels } from "./settings.ts";
import { releaseIdleTodosAtStartup } from "./todos.ts";
import { migrateAssistantTopics } from "./topics-migration.ts";
import { seedBuiltinVault, seedDefaultPlugins } from "./dev-team.ts";
import { retirePluginCards } from "./actions.ts";
import { t } from "../../shared/i18n.ts";

export interface StartOptions {
  home?: string;
  port?: number;
  webDir?: string;
  /** Used only when neither a stored password nor HOB_PASSWORD is configured. */
  initialPassword?: string;
  pi?: PiHost;
  restartMode?: boolean;
  restart?: () => void;
}

export interface HobServer {
  runtime: HobRuntime;
  port: number;
  close: () => Promise<void>;
}

/** 统一分发 WebSocket 升级：未知路径一律回 404 并销毁 socket，避免泄漏或客户端 RST 拖垮进程。 */
export function attachWebSockets(server: ReturnType<typeof serve>, runtime: HobRuntime): () => void {
  const desktop = createDesktopUpgrade(runtime);
  const events = createEventsUpgrade(runtime);
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = "";
    try { pathname = new URL(req.url ?? "/", "http://localhost").pathname; } catch { /* 非法 URL 当未匹配处理 */ }
    if (pathname === "/api/events/ws") { events.handle(req, socket, head); return; }
    if (pathname === "/api/desktop/vnc") { desktop.handle(req, socket, head); return; }
    socket.on("error", () => undefined);
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  };
  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    events.close();
    desktop.close();
  };
}

/** 起一个 Hob 进程内全部服务（HTTP + Router + 任务 + 定时）。试跑和测试都走这里。 */
export async function startHob(options: StartOptions = {}): Promise<HobServer> {
  installRenameRetry();
  const home = options.home ?? resolveHome();
  const homeWarning = oneDriveWarning(home);
  if (homeWarning) console.warn(homeWarning);
  // 从 boot.ts 进来时已经迁过（幂等）；直接从 main 起的路径也补上
  prepareHome(home);
  try { await recoverInterruptedRestore(home); } catch (error) { console.error("恢复中断状态处理失败：", error); }
  await clearPendingRestore(home);
  await cleanupRestoreLeftovers(home);
  ensurePlaywrightCli(engineDir(home));
  const env = process.env;
  const pi = options.pi ?? new PiHost({ engineDir: engineDir(home) });
  // config.json 里的旧模型字段在 loadConfig 里被清掉，所以先读出来搬进设置
  const legacyModels = readLegacyModels(home);
  const config = loadConfig(home, options.initialPassword && !env.HOB_PASSWORD?.trim()
    ? { ...env, HOB_PASSWORD: options.initialPassword }
    : env);
  const runtime = createRuntime({
    home,
    config,
    pi,
    ...(legacyModels ? { legacyModels } : {}),
  });

  seedBuiltinVault(runtime.plugins.store, id => retirePluginCards(runtime, id));
  seedDefaultPlugins(runtime.plugins.store);
  runtime.delegations.recovering = true;
  // 通用技能目录里可能放着从别处来的技能：启动时给没登记的补上索引，之后改、删、回退都按索引走
  syncGeneralIndex(generalSkillsDir(home));
  await runtime.jobs.recover();
  runtime.delegations.recover();
  // 重启后插件那边挂着的请求没了：开着的表单卡作废（回调卡不靠它，照常能点）
  const restarted = t("服务已重启，这项确认已失效，请让助手重新发起。");
  for (const plugin of runtime.plugins.store.list()) retirePluginCards(runtime, plugin.id, restarted);
  runtime.groups.recoverHandovers();
  await runtime.router.recover();
  // 一次性给现有非主助手补上多话题（幂等；HOB_TOPICS_MIGRATION=0 可关，做完写 system/topics-migration.json）。
  // 迁移失败不能拦住启动：没写记号，下次启动会再试。
  try {
    await migrateAssistantTopics(runtime);
  } catch (error) {
    console.error("多话题迁移失败，下次启动再试：", error instanceof Error ? error.message : String(error));
  }
  // 队列、转交和待续跑的会话已恢复，这时才收起手上没活的待办。
  releaseIdleTodosAtStartup(runtime);
  void runtime.plugins.start().catch(error => console.error("插件连接启动失败：", error));
  runtime.routines.start();
  runtime.jobs.startWatchdog();
  runtime.jobs.pump();
  runtime.desktopEvents.restart();
  // 消耗统计第一次要扫一遍会话文件（几百 MB）：先异步跑起来，服务不等它
  runtime.usage.warmup();
  // 版本检查只在真正启动服务时跑（启动查一次，之后每 6 小时查一次）
  runtime.update.start();
  runtime.pluginUpdates.start();
  // 数据目录清理：启动 3 分钟后跑一次，之后每 24 小时一次（策略在 system/cleanup.json，可关）
  const stopCleanup = startCleanupSchedule(home, (line) => console.log(line));
  // Enforce on startup and daily; writes and limit changes also trigger an immediate sweep.
  const enforceCache = () => {
    try { enforceCacheBudget(home, runtime.settings.settings.general.cacheMaxSizeMiB); }
    catch (error) { console.error("缓存配额清理失败：", error); }
  };
  enforceCache();
  const cacheBudgetTimer = setInterval(enforceCache, 24 * 60 * 60 * 1000);
  cacheBudgetTimer.unref?.();
  const stopBackups = startBackupSchedule(home, runtime, (line) => console.log(line));
  // 社区快照按保留策略清一次（独立于 cleanup 的边界，见 community-snapshots.ts）
  void Promise.resolve().then(() => pruneCommunitySnapshots(home)).catch((error) => console.error("社区快照启动清理失败：", error));

  const app = createApp(runtime, { webDir: options.webDir ?? fileURLToPath(new URL("../../dist/web", import.meta.url)), home, restartMode: options.restartMode, restart: options.restart });
  const port = options.port ?? Number(env.HOB_PORT ?? config.port);
  const server = serve({ fetch: app.fetch, port, hostname: config.host });
  const detachWebSockets = attachWebSockets(server, runtime);
  // 监听之后探一次命令环境（Windows 上没有 bash 会退到 PowerShell），日志和「关于」里都能看到。
  // 放到监听之后：WSL 冷启动的探测不拖慢打开窗口。
  setTimeout(() => detectShell(), 0).unref();

  const close = async () => {
    detachWebSockets();
    runtime.update.stop();
    runtime.pluginUpdates.stop();
    stopCleanup();
    clearInterval(cacheBudgetTimer);
    stopBackups();
    runtime.desktopEvents.stop();
    runtime.desktopControl.dispose();
    runtime.routines.stop();
    runtime.scriptTools.close();
    // 统计是攒着写的：关机前把最后一批落盘
    runtime.stats.dispose();
    runtime.jobs.disposeAll();
    runtime.router.recordShutdownTurns();
    runtime.router.disposeAll();
    await runtime.providerPlugins.close();
    await runtime.plugins.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    await once(server, "listening");
    const address = server.address() as AddressInfo;
    return { runtime, port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** 收到退出信号时执行优雅关机，记录仍在运行的对话回合并退出。 */
export function attachShutdownSignals(server: HobServer): () => void {
  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

const isMain = process.argv[1]?.endsWith("main.ts") || process.argv[1]?.endsWith("main.js");
if (isMain) {
  startHob()
    .then((server) => {
      console.log(`Hob 在 http://${server.runtime.config.host}:${server.port}（数据目录 ${server.runtime.home}）`);
      attachShutdownSignals(server);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
}
