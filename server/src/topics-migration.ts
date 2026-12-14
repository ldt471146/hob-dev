import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { dirname, join } from "node:path";
import { enableAssistantTopics } from "./actions.ts";
import { systemDir } from "./config.ts";
import type { HobRuntime } from "./runtime.ts";

/** 一次性迁移做完后留下的记号：有了它就不再补，之后显式建的单会话助手也不会被改。 */
export const TOPICS_MIGRATION_FILE = "topics-migration.json";

export interface TopicsMigrationRecord {
  version: 1;
  at: string;
  /** 这次补开的助手 id */
  enabled: string[];
  /** 本来就有多话题的个数 */
  already: number;
  /** 主助手跳过的个数 */
  primary: number;
  failed: { id: string; error: string }[];
}

export interface TopicsMigrationSummary extends Omit<TopicsMigrationRecord, "version" | "at"> {
  /** null = 这次真的跑了；"disabled" = 开关关着；"done" = 以前跑过 */
  skipped: null | "disabled" | "done";
  /** 以前跑过时的记录（skipped === "done"） */
  previous?: TopicsMigrationRecord;
}

export function topicsMigrationFile(home: string): string {
  return join(systemDir(home), TOPICS_MIGRATION_FILE);
}

/** HOB_TOPICS_MIGRATION=0/false/off/no 时不补；不设或别的值都按默认开。 */
export function topicsMigrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.HOB_TOPICS_MIGRATION ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(value);
}

function readRecord(home: string): TopicsMigrationRecord | undefined {
  const file = topicsMigrationFile(home);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TopicsMigrationRecord> | null;
    if (!raw || raw.version !== 1 || typeof raw.at !== "string" || !Array.isArray(raw.enabled)) return undefined;
    return {
      version: 1,
      at: raw.at,
      enabled: raw.enabled.filter((id): id is string => typeof id === "string"),
      already: Number(raw.already) || 0,
      primary: Number(raw.primary) || 0,
      failed: Array.isArray(raw.failed)
        ? raw.failed.filter((item): item is { id: string; error: string } => Boolean(item) && typeof item.id === "string" && typeof item.error === "string")
        : [],
    };
  } catch {
    // 记号坏了当没做过：反正每个助手还会再看一遍 topics，已有话题的不会重复追加 note
    return undefined;
  }
}

function writeRecord(home: string, record: TopicsMigrationRecord): void {
  const file = topicsMigrationFile(home);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSyncWithRetry(tmp, file);
}

/**
 * 一次性迁移：把现有非主助手补成多话题（新建助手从这一版起默认就是多话题）。
 *
 * - 只补没有 topics 的助手，主助手跳过；补的时候走和「改成多话题」完全相同的
 *   enableAssistantTopics：写 profile.json、在主对话末尾追加分隔 note、释放会话句柄、推事件。
 * - 幂等：有 topics 的不动；做完写 system/topics-migration.json，之后启动直接跳过，
 *   所以迁移之后用户显式建的单会话助手不会在下次重启又被打开。
 * - 有失败时不写记号，下次启动只重试失败的那些（成功的已有 topics，不会重复追加 note）。
 * - 开关：HOB_TOPICS_MIGRATION=0（或 false/off/no）整段跳过，不写记号也不动任何档案。
 */
export async function migrateAssistantTopics(
  runtime: HobRuntime,
  options: { enabled?: boolean; log?: (line: string) => void } = {},
): Promise<TopicsMigrationSummary> {
  const log = options.log ?? ((line: string) => console.log(line));
  if (!(options.enabled ?? topicsMigrationEnabled())) {
    log("多话题迁移：HOB_TOPICS_MIGRATION 已关闭，跳过（现有助手保持原样）");
    return { skipped: "disabled", enabled: [], already: 0, primary: 0, failed: [] };
  }
  const previous = readRecord(runtime.home);
  if (previous) {
    log(`多话题迁移：${previous.at} 已经做过（补开 ${previous.enabled.length} 个），跳过`);
    return { skipped: "done", enabled: [], already: previous.already, primary: previous.primary, failed: [], previous };
  }

  const summary: TopicsMigrationSummary = { skipped: null, enabled: [], already: 0, primary: 0, failed: [] };
  for (const assistant of runtime.store.assistants()) {
    if (assistant.primary || assistant.id === "hob") {
      summary.primary += 1;
      continue;
    }
    if (assistant.topics) {
      summary.already += 1;
      continue;
    }
    try {
      const result = await enableAssistantTopics(runtime, assistant.id);
      if (result.status === 200) summary.enabled.push(assistant.id);
      else summary.failed.push({ id: assistant.id, error: (result.body as { error?: string }).error ?? `HTTP ${result.status}` });
    } catch (error) {
      summary.failed.push({ id: assistant.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (!summary.failed.length) {
    writeRecord(runtime.home, {
      version: 1,
      at: new Date().toISOString(),
      enabled: summary.enabled,
      already: summary.already,
      primary: summary.primary,
      failed: [],
    });
  }
  log(
    `多话题迁移：补开 ${summary.enabled.length} 个助手` +
      `（已有 ${summary.already} 个，主助手跳过 ${summary.primary} 个，失败 ${summary.failed.length} 个）` +
      (summary.failed.length ? "，失败的会在下次启动重试" : ""),
  );
  return summary;
}
