// 页面标题：浏览器标签页和安卓客户端顶栏都读 document.title。
// 规则（简洁为主，超过 MAX_TITLE 个字先压前一段）：
//   首页 Hob / 助手对话 助手名 / 话题 话题名 · 助手名 / 设置 设置 · Hob /
//   知识库 · Hob / 插件 · Hob / 收藏 · Hob / 手机上打开任务详情 任务标题 · Hob。
// 有未读时前面加 (n)，和原来一样。
import { t } from "../../shared/i18n.ts";
import type { State } from "./store.ts";

/** 算标题只用这几位：别让无关的状态变化把标题重算一遍。 */
export type TitleState = Pick<
  State,
  "phase" | "page" | "sel" | "gsel" | "tsel" | "mobile" | "panelStack" | "jobs" | "assistants" | "groups" | "assistantTopics"
> & {
  /** 只看有没有在新建话题页，标题里不带输入框里正在打的字 */
  newTopic: boolean;
};

/** 标题上限：安卓顶栏和标签页都放得下。 */
export const MAX_TITLE = 22;

/** 模块顶层，引用稳定：useAppSelect 拿它当缓存的键。 */
export const pickTitle = (s: State): TitleState => ({
  phase: s.phase,
  page: s.page,
  sel: s.sel,
  gsel: s.gsel,
  tsel: s.tsel,
  newTopic: Boolean(s.newTopic),
  mobile: s.mobile,
  panelStack: s.panelStack,
  jobs: s.jobs,
  assistants: s.assistants,
  groups: s.groups,
  assistantTopics: s.assistantTopics,
});

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
}

/** 用「 · 」拼；超长时只压第一段，后面的后缀留完整。 */
function join(parts: string[]): string {
  const list = parts.map((part) => part.trim()).filter(Boolean);
  if (!list.length) return "Hob";
  const whole = list.join(" · ");
  if (whole.length <= MAX_TITLE || list.length === 1) return clip(whole, MAX_TITLE);
  const rest = list.slice(1).join(" · ");
  return `${clip(list[0], Math.max(4, MAX_TITLE - rest.length - 3))} · ${rest}`;
}

/** 文件页标题用文件名，不带目录。 */
function fileName(path: string): string {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  return name || path;
}

function unreadCount(s: TitleState): number {
  // 三个列表在正常状态下都有；测试和首帧里可能还空着，缺了就当没有
  return (
    (s.assistants ?? []).reduce((sum, a) => sum + (a.unread ?? 0), 0) +
    (s.assistantTopics ?? []).reduce((sum, topic) => sum + (topic.unread ?? 0), 0) +
    (s.groups ?? []).reduce((sum, g) => sum + (g.unread ?? 0), 0)
  );
}

/** 不带未读数的标题。 */
export function pageTitleBase(s: TitleState, narrow: boolean): string {
  if (s.phase !== "ready") return "Hob";
  // 手机上右栏是一整页：打开任务、文件就是那一页
  const top = (s.panelStack ?? []).at(-1);
  if (top && (narrow || ("full" in top && top.full))) {
    if (top.kind === "job") {
      const job = s.jobs?.[top.id];
      if (job?.title) return join([job.title, "Hob"]);
    }
    if (top.kind === "jobs") return join([t("任务记录"), "Hob"]);
    if (top.kind === "file") return join([fileName(top.path), "Hob"]);
  }
  if (s.page === "settings") return join([t("设置"), "Hob"]);
  if (s.page === "knowledge") return join([t("知识库"), "Hob"]);
  if (s.page === "plugins") return join([t("插件"), "Hob"]);
  if (s.page === "stars") return join([t("收藏"), "Hob"]);
  // 手机停在列表页：就算上次打开过对话，标题也回首页
  if (narrow && s.mobile === "list") return "Hob";
  if (s.gsel) {
    const g = (s.groups ?? []).find((x) => x.id === s.gsel);
    if (!g) return "Hob";
    const parent = g.parentId ? (s.groups ?? []).find((x) => x.id === g.parentId) : undefined;
    return parent ? join([g.name, parent.name]) : clip(g.name, MAX_TITLE);
  }
  if (s.sel) {
    const a = (s.assistants ?? []).find((x) => x.id === s.sel);
    const topic = s.tsel ? (s.assistantTopics ?? []).find((x) => x.id === s.tsel) : undefined;
    if (topic) return a ? join([topic.name, a.name]) : clip(topic.name, MAX_TITLE);
    if (a && s.newTopic) return join([t("新话题"), a.name]);
    if (a) return clip(a.name, MAX_TITLE);
  }
  return "Hob";
}

/** 最终写进 document.title 的那一行。 */
export function pageTitle(s: TitleState, narrow: boolean): string {
  const base = pageTitleBase(s, narrow);
  const unread = s.phase === "ready" ? unreadCount(s) : 0;
  return unread > 0 ? `(${unread}) ${base}` : base;
}
