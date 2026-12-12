// 页面标题：浏览器标签页和安卓客户端顶栏都读 document.title。
// 规则（简洁为主，整行不超过 MAX_TITLE 个字，未读前缀也算在里面）：
//   首页 Hob / 助手对话 助手名 / 话题 话题名 · 助手名 / 设置 设置 · Hob /
//   知识库 · Hob / 插件 · Hob / 收藏 · Hob / 手机上打开任务详情 任务标题 · Hob /
//   手机上打开定时任务、技能、规则、群设置这些右栏页 页名 · Hob。
// 有未读时前面加 (n)，正文让出前缀的宽度。
import { t } from "../../shared/i18n.ts";
import type { PanelPage } from "./panel-stack.ts";
import type { State } from "./store.ts";

/** 算标题只用这几位：别让无关的状态变化把标题重算一遍。 */
export type TitleState = Pick<
  State,
  | "phase"
  | "page"
  | "pluginPage"
  | "sel"
  | "gsel"
  | "tsel"
  | "mobile"
  | "panelStack"
  | "jobs"
  | "routines"
  | "assistants"
  | "groups"
  | "assistantTopics"
> & {
  /** 只看有没有在新建话题页，标题里不带输入框里正在打的字 */
  newTopic: boolean;
};

/**
 * 标题上限，按字素簇（grapheme）算，不是 UTF-16 长度：一个 emoji 算一个字。
 * 未读前缀 `(n) ` 也占这里的宽度，所以整行不会超过 MAX_TITLE。
 */
export const MAX_TITLE = 22;

/** 模块顶层，引用稳定：useAppSelect 拿它当缓存的键。 */
export const pickTitle = (s: State): TitleState => ({
  phase: s.phase,
  page: s.page,
  pluginPage: s.pluginPage,
  sel: s.sel,
  gsel: s.gsel,
  tsel: s.tsel,
  newTopic: Boolean(s.newTopic),
  mobile: s.mobile,
  panelStack: s.panelStack,
  jobs: s.jobs,
  routines: s.routines,
  assistants: s.assistants,
  groups: s.groups,
  assistantTopics: s.assistantTopics,
});

/** 本仓 tsconfig 的 lib 里没有 Intl.Segmenter 的类型，这里按用到的部分声明一下。 */
type SegmenterLike = { segment(input: string): Iterable<{ segment: string }> };
const Segmenter = (
  Intl as unknown as {
    Segmenter?: new (locale?: string, options?: { granularity: "grapheme" }) => SegmenterLike;
  }
).Segmenter;
const segmenter = Segmenter ? new Segmenter("zh", { granularity: "grapheme" }) : null;

/** 切成字素簇：emoji、组合字符、ZWJ 连字都当成一个字，截断时不会切出半个。 */
function graphemes(text: string): string[] {
  if (!segmenter) return Array.from(text); // 兜底：按码点切，至少不会留下孤立代理项
  const out: string[] = [];
  for (const part of segmenter.segment(text)) out.push(part.segment);
  return out;
}

function titleLength(text: string): number {
  return graphemes(text).length;
}

/** 超长时截断并补「…」；空白串得到空串，由调用方回落到 Hob。 */
function clip(text: string, max: number): string {
  const value = text.trim();
  const units = graphemes(value);
  if (units.length <= max) return value;
  return `${units.slice(0, Math.max(1, max - 1)).join("")}…`;
}

/** 一段名字当整个标题：空白名不能把 document.title 变成空串。 */
function label(text: string, max = MAX_TITLE): string {
  return clip(text, max) || "Hob";
}

const SEP = " · ";

/**
 * 用「 · 」拼，整行不超过 max：超长时两段都压。
 * 后缀是「这是谁 / 在哪」的身份，先保它，但它最多占一半，剩下的都给第一段。
 */
function join(parts: string[], max = MAX_TITLE): string {
  const list = parts.map((part) => part.trim()).filter(Boolean);
  if (!list.length) return "Hob";
  const whole = list.join(SEP);
  if (list.length === 1 || titleLength(whole) <= max) return label(whole, max);
  // max 至少 5 时 room ≥ 2，两段各留得下 1 个字
  const room = Math.max(2, max - SEP.length);
  const tail = clip(list.slice(1).join(SEP), Math.max(1, Math.floor(room / 2)));
  const head = clip(list[0], Math.max(1, room - titleLength(tail)));
  return `${head}${SEP}${tail}`;
}

/** 文件页标题用文件名，不带目录。 */
function fileName(path: string): string {
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
  return name || path;
}

/**
 * 右栏每一页在标题里叫什么，跟右栏头部的页名一致。
 * 返回 null 表示这页没有名字（比如还没标题的任务），标题退回到对话上。
 */
function panelLabel(page: PanelPage, s: TitleState): string | null {
  switch (page.kind) {
    case "job":
      return s.jobs?.[page.id]?.title ?? null;
    case "jobs":
      return t("任务记录");
    case "file":
      return fileName(page.path);
    case "routine":
      return s.routines?.find((r) => r.id === page.id)?.name ?? t("定时任务");
    case "newRoutine":
      return t("新建定时任务");
    case "routines":
      return t("定时任务");
    case "assistant":
      return t("编辑助手");
    case "artifact":
      return page.name ?? t("新建文档");
    case "groupSettings":
      return t("编辑群");
    case "member":
      return t("成员");
    case "skills":
      return t("技能");
    case "knowledge":
      return t("知识库");
    case "rules":
    case "topicRules":
      return t("规则");
    case "topicModels":
      return t("模型");
  }
}

function unreadCount(s: TitleState): number {
  // 三个列表在正常状态下都有；测试和首帧里可能还空着，缺了就当没有
  return (
    (s.assistants ?? []).reduce((sum, a) => sum + (a.unread ?? 0), 0) +
    (s.assistantTopics ?? []).reduce((sum, topic) => sum + (topic.unread ?? 0), 0) +
    (s.groups ?? []).reduce((sum, g) => sum + (g.unread ?? 0), 0)
  );
}

/** 不带未读数的标题；max 是留给正文的字数（加未读前缀时会被压小）。 */
export function pageTitleBase(s: TitleState, narrow: boolean, max = MAX_TITLE): string {
  if (s.phase !== "ready") return "Hob";
  // 手机上右栏是一整页：打开任务、文件、定时任务这些就是那一页
  const top = (s.panelStack ?? []).at(-1);
  if (top && (narrow || ("full" in top && top.full))) {
    const name = panelLabel(top, s);
    if (name) return join([name, "Hob"], max);
  }
  if (s.page === "settings") return join([t("设置"), "Hob"], max);
  if (s.page === "knowledge") return join([t("知识库"), "Hob"], max);
  if (s.page === "plugins") {
    const community = s.pluginPage === "community" || s.pluginPage === "communityInstalled" || s.pluginPage === "hobpack";
    return join([community ? t("助手与群") : t("插件"), "Hob"], max);
  }
  if (s.page === "stars") return join([t("收藏"), "Hob"], max);
  if (s.page === "assistants") return join([t("助手总览"), "Hob"], max);
  // 手机停在列表页：就算上次打开过对话，标题也回首页
  if (narrow && s.mobile === "list") return "Hob";
  if (s.gsel) {
    const g = (s.groups ?? []).find((x) => x.id === s.gsel);
    if (!g) return "Hob";
    const parent = g.parentId ? (s.groups ?? []).find((x) => x.id === g.parentId) : undefined;
    return parent ? join([g.name, parent.name], max) : label(g.name, max);
  }
  if (s.sel) {
    const a = (s.assistants ?? []).find((x) => x.id === s.sel);
    const topic = s.tsel ? (s.assistantTopics ?? []).find((x) => x.id === s.tsel) : undefined;
    if (topic) return a ? join([topic.name, a.name], max) : label(topic.name, max);
    if (a && s.newTopic) return join([t("新话题"), a.name], max);
    if (a) return label(a.name, max);
  }
  return "Hob";
}

/** 最终写进 document.title 的那一行。 */
export function pageTitle(s: TitleState, narrow: boolean): string {
  const unread = s.phase === "ready" ? unreadCount(s) : 0;
  const prefix = unread > 0 ? `(${unread}) ` : "";
  // 未读前缀算在总长里：正文让出前缀的宽度，整行不超过 MAX_TITLE
  const base = pageTitleBase(s, narrow, Math.max(4, MAX_TITLE - prefix.length));
  return `${prefix}${base}` || "Hob";
}
