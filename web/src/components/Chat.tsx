import { DirectoryField } from "./DirectoryField.tsx";
// 中间一栏：头部 + 消息区 + 输入框。
import { currentLocale, t } from "../../../shared/i18n.ts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { positionPopup, revealOption, watchPopup } from "./popup-position.ts";
import { createPortal } from "react-dom";
import type { AssistantSummary, AssistantTopicSummary, ConversationRef, GroupItem, GroupSummary, Item, RouterActivity, TodoItem } from "../../../shared/types.ts";
import { artifactNameKey, normalizeArtifactName } from "../../../shared/group-artifact.ts";
import { suggestArtifactTitleAndName } from "../../../shared/export-markdown.ts";
import { isImagePath } from "../../../shared/media.ts";
import { downloadMarkdownFile } from "../download.ts";
import { localPath, type Attachment } from "../outbox.ts";
import { pastedFiles } from "../pasted-files.ts";
import { deriveChatMood, typingLook, useJustFinished, useTypingPulse } from "../pet/pet-mood.ts";
import { fileIcon } from "../file-icons.ts";
import { Icon } from "../icons.tsx";
import { fmtWhen } from "../util.ts";
import { AssistantAvatar } from "../sprites.tsx";
import { applyMention, filterMembers, groupSuggestionPrefix, isImeCompositionEvent, mentionAt, stepPick } from "../mention.ts";
import {
  assistantSessionKey,
  clearScrollTarget,
  getState,
  collapsePanel,
  expandPanel,
  toggleSideCollapsed,
  focusComposer,
  groupById,
  groupChatItems,
  groupSpeaking,
  groupQueueAction,
  loadGroupArtifacts,
  loadGroupProfile,
  openArtifact,
  openGroupArtifactsTab,
  patchAssistant,
  patchAssistantTopicConfig,
  patchGroup,
  leaveChat,
  loadOlderGroupItems,
  openSettings,
  openSheet,
  removeAttachment,
  renameAssistantTopic,
  rewindConversation,
  saveGroupArtifact,
  send,
  selectGroup,
  setNewTopicCwd,
  setNewTopicTitle,
  setNotice,
  setQuote,
  setSection,
  setText,
  stopAssistant,
  stopAssistantTopic,
  stopGroup,
  attach,
  chatItems,
  composerDraft,
  loadOlderItems,
  openFilePreview,
  photoUrl,
  shallow,
  useAppSelect,
  type State,
  type ScrollTarget,
} from "../store.ts";
import { flashItem, useLeave } from "../motion.ts";
import { isStreamingTail } from "../merge.ts";
import { afterScroll, centerScrollTop, expectAfterResize, STICK_GAP } from "../stick.ts";
import { DialogShell } from "./DialogShell.tsx";
import { SaveKnowledgeDialog, SaveMemoryDialog } from "./MessageSaveDialogs.tsx";
import type { MessageDialogAction } from "../message-menu.ts";
import { GroupItemList, ItemList, remeasureHistoryBubbles, starConversation, type MessageTextItem } from "./Items.tsx";
import { GroupCluster, membersOf } from "./Groups.tsx";
import { ClosedTopic, TopicClose } from "./Topics.tsx";
import { TodoStrip, type RunningJob } from "./Todos.tsx";
import { DelayedText } from "./Empty.tsx";
import { Select } from "./Select.tsx";
import { BrandIcon, brandForRef } from "../brand-icons.tsx";
import { rosterOptions } from "../model-list.ts";
import { composerModelHelper, ComposerPlus } from "./ComposerPlus.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { SessionMenu } from "./SessionMenu.tsx";

const pickChat = (s: State) => ({
  sel: s.sel, gsel: s.gsel, tsel: s.tsel, ssel: s.ssel, newTopic: s.newTopic, groups: s.groups, assistants: s.assistants,
  assistantTopics: s.assistantTopics, items: s.items, groupItems: s.groupItems, pending: s.pending, sessions: s.sessions,
  itemGen: s.itemGen, groupGen: s.groupGen, scrollTarget: s.scrollTarget, jobs: s.jobs,
  sideCollapsed: s.sideCollapsed, collapsed: s.collapsed, locale: s.locale,
});
const pickMembers = (s: State) => ({ assistants: s.assistants, locale: s.locale });

export function conversationState(s: Pick<State, "sel" | "gsel" | "tsel" | "ssel" | "newTopic" | "groups" | "assistants" | "assistantTopics" | "items" | "groupItems" | "pending" | "sessions">) {
  const g = groupById(s, s.gsel);
  const a = g ? undefined : s.assistants.find((x) => x.id === s.sel);
  const isNewTopic = Boolean(!g && a && s.newTopic);
  const topic = !g && a && !isNewTopic && s.tsel ? (s.assistantTopics ?? []).find((t) => t.id === s.tsel && t.assistantId === a.id) : undefined;
  // 话题和会话互斥：话题页永远是话题那一段，单聊才看选中的会话
  const sessionId = !g && !topic ? s.ssel ?? null : null;
  const sessionKey = a && !isNewTopic ? assistantSessionKey(a.id, topic?.id ?? s.tsel, sessionId) : null;
  const items = g ? groupChatItems(s, g.id) : isNewTopic ? [] : chatItems(s, s.sel, topic?.id ?? s.tsel, sessionId);
  const loaded = g ? s.groupItems[g.id] !== undefined : isNewTopic ? true : sessionKey ? s.items[sessionKey] !== undefined : false;
  // 会话的忙闲在会话列表里（默认会话也挂在助手摘要上）；没拉到列表时先按助手摘要算
  const session = sessionId ? s.sessions?.[a?.id ?? ""]?.sessions.find((meta) => meta.id === sessionId) : undefined;
  const busy = g ? g.busy.length > 0 : isNewTopic ? false : topic ? topic.busy : session ? Boolean(session.busy) : Boolean(a?.busy);
  return {
    g, a, topic, isNewTopic, items, loaded, busy, sessionId, session,
    archived: Boolean(session?.archivedAt),
    empty: Boolean((g || a) && loaded && items.length === 0 && !busy),
    thinking: busy && !isStreamingTail(items),
  };
}

/** 忙、但字还没出来时显示当前活动。 */
function Thinking({ leaving, gap, a, activity }: { leaving: boolean; gap: boolean; a: AssistantSummary; activity?: RouterActivity | null }) {
  const act = activity === undefined ? a.activity : activity;
  return (
    <>
      {gap ? <div className="g" /> : null}
      <div className={`hov think${leaving ? " leaving" : ""}`}>
        <div className="activity-line" role="status">
          <AssistantAvatar assistant={a} size={46} free live interactive={false} glow motion={act?.state === "tool" ? "work" : "think"} />
          <span className="activity-shimmer">{act?.label ?? t("正在思考…")}</span>
        </div>
      </div>
    </>
  );
}

/**
 * 贴底滚动：内容变高（新条目、流式文字、卡片数据晚到、字体加载）或容器变矮（手机键盘弹出）时，若原本就在底部附近就保持在底部。
 * 内容自己变高、变矮、上面掉条目都会让浏览器挪滚动位置，这些都不算离开底部；判断规则见 stick.ts。
 * 新到一条时平滑滚过去；自己刚发的那条无论在哪都滚到底；首次加载、切换助手、重新拉整批对话时瞬间到底。
 * 返回现在是否贴底（回到底部的按钮用）和一个滚到底的函数。
 */
function useStickToBottom(
  ref: React.RefObject<HTMLDivElement | null>,
  expect: React.RefObject<number>,
  resetKey: string,
  len: number,
  firstId: string | undefined,
  mineLast: boolean,
  jumping: boolean,
) {
  const [stuck, setStuck] = useState(true);
  const pinned = useRef(true);
  const seen = useRef<{ key: string; len: number; firstId?: string }>({ key: "", len: 0 });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const box = () => ({ top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight });
    const onScroll = () => {
      const next = afterScroll(pinned.current, expect.current, box());
      expect.current = next.expect;
      if (next.stuck !== pinned.current) {
        pinned.current = next.stuck;
        setStuck(next.stuck);
      }
    };
    const column = el.firstElementChild;
    let columnWidth: number | undefined;
    const ro = new ResizeObserver(entries => {
      const resized = entries.find(entry => entry.target === column);
      if (resized && resized.contentRect.width > 0) {
        // A sidebar drag or rotation changes line wrapping, including in skipped history.
        if (columnWidth !== undefined && columnWidth !== resized.contentRect.width) remeasureHistoryBubbles(resized.target);
        columnWidth = resized.contentRect.width;
      }
      expect.current = expectAfterResize(pinned.current, expect.current, box());
      if (pinned.current) el.scrollTop = expect.current;
    });
    el.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [ref, expect]);

  // 在绘制前定位：进对话页时先画出顶部、下一帧再跳到底，就是那一下闪
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const last = seen.current;
    seen.current = { key: resetKey, len, firstId };
    if (jumping) {
      pinned.current = false;
      setStuck(false);
      expect.current = el.scrollTop;
      return;
    }
    if (last.key !== resetKey || len < last.len) {
      pinned.current = true;
      setStuck(true);
      el.scrollTop = el.scrollHeight;
      expect.current = el.scrollTop;
    } else if (len > last.len && last.firstId === firstId && (pinned.current || mineLast)) {
      pinned.current = true;
      setStuck(true);
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [ref, expect, resetKey, len, firstId, mineLast, jumping]);

  const toBottom = () => {
    const el = ref.current;
    if (!el) return;
    pinned.current = true;
    setStuck(true);
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };

  const jumpTo = useCallback((top: number, atEnd: boolean) => {
    const el = ref.current;
    if (!el) return;
    pinned.current = atEnd;
    setStuck(atEnd);
    el.scrollTop = top;
    expect.current = el.scrollTop;
  }, [ref, expect]);

  return { atBottom: stuck, toBottom, jumpTo };
}

function findScrollRow(container: HTMLElement, target: ScrollTarget): HTMLElement | undefined {
  if (target.domId) return Array.from(container.querySelectorAll<HTMLElement>("[id]")).find((node) => node.id === target.domId);
  if (target.itemId) return Array.from(container.querySelectorAll<HTMLElement>("[data-item-id]")).find((node) => node.dataset.itemId === target.itemId);
  return undefined;
}

/** 定位到跳过来的目标消息：居中滚进可见区域并闪一下，和贴底滚动共用同一份状态避免互相覆盖。 */
function useJumpToTarget(
  ref: React.RefObject<HTMLDivElement | null>,
  targetKey: string | null,
  target: ScrollTarget | null,
  len: number,
  jumpTo: (top: number, atEnd: boolean) => void,
) {
  useLayoutEffect(() => {
    if (!target || !target.ready || !targetKey || target.key !== targetKey) return;
    let raf = 0;
    let cancelled = false;
    const deadline = performance.now() + 1500;
    const locate = () => {
      if (cancelled) return;
      const el = ref.current;
      const row = el ? findScrollRow(el, target) : undefined;
      if (el && row) {
        const bubble = row.querySelector<HTMLElement>(".hov.msg > .u, .hov.msg > .b, .hov.msg > .tablecard, .jobcard, .q, .igen, .filecard, .imgcard, .media-audio, .media-video") ?? row;
        const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        const headInset = style ? parseFloat(style.paddingTop) || 0 : 0;
        const footInset = style ? parseFloat(style.paddingBottom) || 0 : 0;
        const nextTop = centerScrollTop(
          { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight },
          el.getBoundingClientRect(),
          bubble.getBoundingClientRect(),
          headInset,
          footInset,
        );
        const atEnd = el.scrollHeight - nextTop - el.clientHeight < STICK_GAP;
        jumpTo(nextTop, atEnd);
        flashItem(row, false);
        clearScrollTarget(target.nonce);
        return;
      }
      if (performance.now() < deadline) raf = requestAnimationFrame(locate);
      else {
        clearScrollTarget(target.nonce);
        setNotice(t("未能定位到这条消息"));
      }
    };
    locate();
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref, targetKey, target, len, jumpTo]);
}

/**
 * 往上翻加载更早的消息：分页拼到前面以后把滚动位置让回原来那条，看的人不会跳。
 * 让位是程序自己动的，跟着记进预期位置，不然贴底那边会把它当成用户往上翻。
 */
function useOlderMessages(
  ref: React.RefObject<HTMLDivElement | null>,
  id: string | null,
  key: string,
  firstId: string | undefined,
  expect: React.RefObject<number>,
  group = false,
  topicId?: string | null,
  sessionId?: string | null,
) {
  const anchor = useRef<{ id: string; top: number; scrollTop: number; key: string } | null>(null);
  const lastFirst = useRef<{ key: string; id?: string }>({ key: "" });
  const capture = () => {
    const el = ref.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const node = Array.from(el.querySelectorAll<HTMLElement>("[data-item-id]")).find((item) => item.getBoundingClientRect().bottom > top);
    anchor.current = node ? { id: node.dataset.itemId!, top: node.getBoundingClientRect().top, scrollTop: el.scrollTop, key } : null;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    const old = lastFirst.current;
    if (el && old.key === key && old.id && old.id !== firstId && anchor.current?.key === key) {
      const node = el.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(anchor.current.id)}"]`);
      if (node) {
        el.scrollTop += node.getBoundingClientRect().top - anchor.current.top + (el.scrollTop - anchor.current.scrollTop);
        expect.current = el.scrollTop;
      }
    }
    anchor.current = null;
    lastFirst.current = { key, id: firstId };
  }, [ref, key, firstId, expect]);
  return (retry = false) => {
    const el = ref.current;
    if (!el || !id || (!retry && el.scrollTop >= 120)) return;
    const s = getState();
    const page = group ? s.groupPages[id] : s.itemPages[assistantSessionKey(id, topicId, sessionId)];
    if (!page?.hasMore || page.loading || (page.error && !retry)) return;
    capture();
    void (group ? loadOlderGroupItems(id, retry) : loadOlderItems(id, retry, topicId, sessionId));
  };
}

function OlderStatus({ id, group = false, topicId, sessionId, retry }: { id: string | null; group?: boolean; topicId?: string | null; sessionId?: string | null; retry: () => void }) {
  const key = group ? (id ?? "") : assistantSessionKey(id ?? "", topicId, sessionId);
  const page = useAppSelect(s => group ? s.groupPages[key] : s.itemPages[key]);
  if (!page?.hasMore && !page?.loading && !page?.error) return null;
  return <div className="older-messages" role="status">{page.error ? <button onClick={retry}>{t("读取失败：{error}", { error: page.error })} · {t("重试")}</button> : page.loading ? <DelayedText text={t("正在读取更早的消息…")} /> : null}</div>;
}

/** 最后一条是不是自己刚发的（转自别的助手的不算）。 */
function isMine(item: Item | undefined): boolean {
  return item?.kind === "user" && !item.from;
}

/** 回到底部：离开底部时出现，助手在回复时圈里是三个点。一直留在 DOM 里，靠透明度淡入淡出。 */
function JumpToBottom({ show, busy, onClick }: { show: boolean; busy: boolean; onClick: () => void }) {
  return (
    <button
      className={`jump${show ? " show" : ""}`}
      onClick={onClick}
      title={t("回到最新消息")}
      aria-label={t("回到最新消息")}
      aria-hidden={!show}
      tabIndex={show ? 0 : -1}
    >
      {busy ? (
        <span className="jump-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      ) : (
        <Icon name="arrowDown" size={20} />
      )}
    </button>
  );
}

/** 这个对话里正在跑的任务，按卡片先后；交给输入框上方那一条显示。 */
function runningJobs(s: Pick<State, "jobs">, items: Item[]): RunningJob[] {
  const ids = [...new Set(items.flatMap((item) => (item.kind === "job" && s.jobs[item.jobId]?.status === "running" ? [item.jobId] : [])))];
  return ids.map((id) => {
    const job = s.jobs[id]!;
    return { id, title: job.title, since: job.startedAt ?? job.createdAt };
  });
}

function TopicTitle({ topic }: { topic: AssistantTopicSummary }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(topic.name);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setDraft(topic.name);
    setEditing(false);
  }, [topic.id, topic.name]);
  const commit = async () => {
    if (busy) return;
    const next = draft.trim();
    if (!next || next === topic.name) {
      setDraft(topic.name);
      setEditing(false);
      return;
    }
    setBusy(true);
    const err = await renameAssistantTopic(topic.assistantId, topic.id, next);
    setBusy(false);
    if (err) setNotice(err);
    else setEditing(false);
  };
  if (editing) {
    return (
      <input
        autoFocus
        maxLength={40}
        className="ccap-nm-edit"
        aria-label={t("话题名")}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape") {
            setDraft(topic.name);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="ccap-nm ccap-nm-btn"
      title={t("点击修改话题名")}
      onClick={() => {
        setDraft(topic.name);
        setEditing(true);
      }}
    >
      {topic.name}
    </button>
  );
}

/**
 * 顶上正中：一个大头像浮着，名字在它下面，没有底框，消息从下面滚过去。
 * 群是叠放头像和「综合 · 几位成员」；话题是群主的头像和话题名；多话题助手主对话在名字下标「主对话」。
 */
function ChatHead({
  g,
  a,
  topic,
  isNewTopic,
  parent,
  mobile,
  hasRightBtn,
}: {
  g?: GroupSummary;
  a?: AssistantSummary;
  topic?: AssistantTopicSummary;
  isNewTopic?: boolean;
  parent?: GroupSummary;
  mobile?: boolean;
  hasRightBtn?: boolean;
}) {
  const s = useAppSelect(s => ({ assistants: s.assistants, approvals: s.approvals,
    groupArtifacts: s.groupArtifacts, collapsed: s.collapsed, draftText: composerDraft(s).text, locale: s.locale }), shallow);
  // 单聊的会话切换器：话题、群、新建话题页没有它
  const sessionPicker = a && !g && !topic && !isNewTopic ? <SessionMenu assistantId={a.id} mobile={mobile} /> : null;
  const size = mobile ? 30 : 28;
  const owner = g && parent ? s.assistants.find((x) => x.id === g.ownerId) : undefined;
  const { draftText } = s;
  const typing = useTypingPulse(draftText);
  const busy = g ? g.busy.length > 0 : !isNewTopic && (topic ? topic.busy : Boolean(a?.busy));
  const finished = useJustFinished(busy, g ? `group:${g.id}` : assistantSessionKey(a?.id ?? "", topic?.id));
  const petState = deriveChatMood({
    thinking: busy, busy, typing, justFinished: finished.justFinished, hasError: false,
    hasPendingAsk: Object.values(s.approvals).some((approval) => approval.status === "pending" && (g
      ? approval.groupId === g.id : !isNewTopic && !approval.groupId && approval.assistantId === a?.id && approval.topicId === topic?.id)),
  });
  const speaker = owner ?? a;
  const face = speaker
    ? <AssistantAvatar assistant={speaker} size={size} live follow petState={petState}
        focusLook={typing ? typingLook(draftText) : undefined} action={finished.justFinished ? "bounce" : undefined} actionSeq={finished.seq} />
    : g ? <GroupCluster g={g} assistants={s.assistants} size={size} /> : null;
  const sub = g && !parent
    ? <span className="ccap-sub">{t("综合 · {n} 位成员", { n: g.members.length })}</span>
    : isNewTopic
      ? <span className="ccap-sub">{t("新话题")}</span>
      : a && a.topics && !topic
        ? <span className="ccap-sub">{t("主对话")}</span>
        : null;
  const name = g?.name ?? topic?.name ?? a?.name ?? "";
  const artifactPage = g ? s.groupArtifacts[g.id] : undefined;
  const artifactCount = g ? (artifactPage ? artifactPage.items.length : (g.artifactCount ?? 0)) : 0;
  const toggleInfo = () => {
    if (mobile) openSheet();
    else if (s.collapsed) expandPanel();
    else collapsePanel();
  };
  const cls = `ccap ccap-pill${sub ? "" : " solo"}${g && !owner ? " cluster" : ""}${busy ? " busy" : ""}`;
  const title = mobile ? (g ? t("群信息") : t("助手信息")) : s.collapsed ? t("展开右栏") : t("收起右栏");
  const inner = (
    <>
      <span className="ccap-face">{face}</span>
      <span className="ccap-text">
        {topic ? <TopicTitle topic={topic} /> : <span className="ccap-nm">{name}</span>}
        {sub}
      </span>
      <Icon name="chev" size={13} className="ccap-chev" />
    </>
  );
  const docBtn = g && artifactCount > 0 ? (
    <button
      type="button"
      className={`chead-doc${hasRightBtn ? " shifted" : ""}`}
      title={t("查看共享文档")}
      aria-label={t("查看共享文档")}
      onClick={() => openGroupArtifactsTab(g.id)}
    >
      <Icon name="doc" size={15} />
      <span>{artifactCount}</span>
    </button>
  ) : null;
  if (topic) {
    return (
      <>
        <div
          role="button"
          tabIndex={0}
          className={cls}
          title={title}
          onClick={(event) => {
            if ((event.target as Element).closest(".ccap-nm-btn, .ccap-nm-edit")) return;
            toggleInfo();
          }}
          onKeyDown={(event) => {
            if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              toggleInfo();
            }
          }}
        >
          {inner}
        </div>
        {docBtn}
      </>
    );
  }
  return (
    <>
      <button type="button" className={cls} title={title} onClick={toggleInfo}>
        {inner}
      </button>
      {docBtn}
      {sessionPicker}
    </>
  );
}

/** 交给主助手的几类事，点一下填进输入框（不直接发送）。 */
function examples(): string[] {
  return [t("查看这台电脑的磁盘和内存占用"), t("每天早上 9 点给我一份科技新闻简报"), t("把附件里的会议记录整理成要点")];
}

/**
 * 还没有任何消息时：说明这个助手做什么。还没配模型就先引导去设置，否则发出去只会得到一行报错。
 */
function EmptyChat({ a, blankSession }: { a: AssistantSummary; blankSession?: boolean }) {
  const models = useAppSelect(s => s.settings.settings.models);
  const ready = models.roster.length > 0 && models.conversation.ref !== "";
  return (
    <div className="hello">
      <AssistantAvatar assistant={a} size={108} free live interactive follow ambient motion="home" />
      <div className="t">{a.primary ? t("我是{assistant}，你的主助手", { assistant: sendName(a.name, false) }) : t("我是{assistant}", { assistant: sendName(a.name, false) })}</div>
      <div className="d">
        {a.primary
          ? t("交给我的任务，我会分派给后台任务执行，完成、受阻或需要你确认时再告诉你；也可以让我定时执行。同类任务较多时，我会建议创建专属助手。")
          : t("负责{duty}。", { duty: a.duty })}
      </div>
      {blankSession ? <div className="d sess-blank-note">{t("这是一个新的空白会话。助手的记忆和技能仍与其他会话共享。")}</div> : null}
      {ready ? (
        a.primary ? (
          <div className="ex">
            {examples().map((text) => (
              <button
                key={text}
                className="hob-btn"
                onClick={() => {
                  setText(text);
                  focusComposer();
                }}
              >
                {text}
              </button>
            ))}
          </div>
        ) : null
      ) : (
        <div className="setup">
          <div>{t("开始使用前，请先添加模型服务商并选择模型。")}</div>
          <button
            className="hob-btn hob-btn-primary"
            onClick={() => {
              openSettings();
              setSection("providers");
            }}
          >
            {t("前往设置")}
          </button>
        </div>
      )}
    </div>
  );
}

/** 群里正在说话的成员：底部一行一个人，头像 + 当前活动（没有具体活动时是「名字 正在思考…」）。 */
function GroupQueueTrail({ g }: { g: GroupSummary }) {
  const s = useAppSelect(pickMembers, shallow);
  const pending = g.queue && !g.queue.paused ? g.queue.pending : [];
  if (!pending.length) return null;
  const shown = pending.slice(0, 4);
  const extra = pending.length - shown.length;
  return (
    <div className="group-queue" role="status">
      <span className="group-queue-label">{t("接下来")}</span>
      <div className="group-queue-list">
        {shown.map((id, i) => {
          const m = s.assistants.find((a) => a.id === id);
          const name = m?.name ?? id;
          return (
            <span className="group-queue-step" key={id}>
              {i > 0 ? <span className="group-queue-arrow" aria-hidden="true">→</span> : null}
              <span className="group-queue-chip">
                {m ? <AssistantAvatar assistant={m} size={18} /> : null}
                <span>{name}</span>
              </span>
            </span>
          );
        })}
        {extra > 0 ? <span className="group-queue-more">+{extra}</span> : null}
      </div>
    </div>
  );
}

function GroupThinking({ g }: { g: GroupSummary }) {
  const s = useAppSelect(s => ({ ...pickMembers(s), groupActivity: s.groupActivity }), shallow);
  const speaking = groupSpeaking(s, g);
  const hasQueue = Boolean(g.queue && !g.queue.paused && g.queue.pending.length > 0);
  if (!speaking.length && !hasQueue) return null;
  return (
    <>
      <div className="g" />
      {speaking.map((id) => {
        const m = s.assistants.find((a) => a.id === id);
        if (!m) return null;
        const act = s.groupActivity[g.id]?.[id];
        const label = act?.label?.trim();
        const text = label && label !== t("正在思考…", {}, "zh-CN") && label !== t("正在思考…")
          ? t("{name}：{label}", { name: m.name, label })
          : t("{name} 正在思考…", { name: sendName(m.name) });
        return (
          <div className="hov think" key={id}>
            <div className="activity-line" role="status">
              <AssistantAvatar assistant={m} size={40} free live interactive={false} glow motion={act?.state === "tool" ? "work" : "think"} />
              <span className="activity-shimmer">{text}</span>
            </div>
          </div>
        );
      })}
      <GroupQueueTrail g={g} />
    </>
  );
}

/** 还没说过话的群：说明这个群负责什么；话题里改成说明这件事就放在这里。 */
function EmptyGroup({ g }: { g: GroupSummary }) {
  const s = useAppSelect(pickMembers, shallow);
  return (
    <div className="hello">
      <GroupCluster g={g} assistants={s.assistants} size={88} />
      <div className="t">{g.name}</div>
      <div className="d">{g.parentId ? t("这件事的讨论、提问和进展都放在这个话题里。") : g.purpose}</div>
    </div>
  );
}

/** 新话题空白页：标题选填、助手未绑 cwd 时展示收起的工作目录输入框；发出第一句话时创建。 */
function NewTopicEmpty({ a }: { a: AssistantSummary }) {
  const s = useAppSelect(s => ({ newTopic: s.newTopic, newTopicError: s.newTopicError, locale: s.locale }), shallow);
  const [cwdOpen, setCwdOpen] = useState(false);
  const draft = s.newTopic ?? { title: "", cwd: "" };
  return (
    <div className="hello new-topic-empty">
      <AssistantAvatar assistant={a} size={96} free live interactive follow ambient motion="home" />
      <div className="t">{t("创建新话题")}</div>
      <div className="new-topic-form">
        <input
          className="new-topic-title"
          maxLength={40}
          value={draft.title}
          placeholder={t("话题名（选填，不填按第一句话生成）")}
          onChange={(e) => setNewTopicTitle(e.target.value)}
        />
        {!a.cwd ? (
          <Disclosure
            className="new-topic-cwd"
            label={t("工作目录（选填，创建后不可修改）")}
            open={cwdOpen}
            onToggle={() => setCwdOpen((v) => !v)}
          >
            <DirectoryField onPick={setNewTopicCwd}>
              <input
                className="new-topic-cwd-input"
                value={draft.cwd}
                placeholder={t("如 /workspace/app")}
                onChange={(e) => setNewTopicCwd(e.target.value)}
              />
            </DirectoryField>
          </Disclosure>
        ) : null}
        {s.newTopicError ? <div className="badline">{s.newTopicError}</div> : null}
      </div>
    </div>
  );
}

/** 话题顶上那行灰字：谁开的、什么时候。（服务端记的是 createdBy） */
function openLine(g: { createdBy?: string; createdAt: string }, assistants: AssistantSummary[], assistantTopic = false): string {
  const who = g.createdBy && g.createdBy !== "user"
    ? (assistantTopic
        ? t("{name}在主对话创建了话题", { name: assistants.find((a) => a.id === g.createdBy)?.name ?? g.createdBy })
        : t("{name}在综合创建了话题", { name: assistants.find((a) => a.id === g.createdBy)?.name ?? g.createdBy }))
    : t("你创建了这个话题");
  return `${who} · ${fmtWhen(g.createdAt)}`;
}

/**
 * 名字嵌进中文句子：中文名直接连着写，英文名和前后的汉字之间留一个空格（「给 Hob 发消息」「给服务器发消息」）。
 * tail=false：后面紧跟标点或句子结束，不留后空格。
 */
export function sendName(name: string, tail = true): string {
  // 中英文之间补空格是中文排版的规矩，英文句子里的空格由译文自己带
  if (currentLocale() === "en") return name;
  const latin = (c: string | undefined) => Boolean(c && /[A-Za-z0-9]/.test(c));
  return `${latin(name[0]) ? " " : ""}${name}${tail && latin(name.at(-1)) ? " " : ""}`;
}

/** 当前对话整体的版本号：换了助手或重新拉了对话就变，用来判断该不该平滑滚动。 */
function chatKey(sel: string | null, gen: number | undefined): string {
  return `${sel ?? ""}|${gen ?? 0}`;
}

function RewindDialog({ conversation, item, removedCount, onClose }: { conversation: ConversationRef; item: MessageTextItem; removedCount: number; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = t("回退到这里之前");
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await rewindConversation(conversation, item.id);
      onClose();
    } catch (error) {
      setError(t("回退失败：{error}", { error: error instanceof Error ? error.message : String(error) }));
      setBusy(false);
    }
  };
  return <DialogShell label={title} title={title} dismissible={!busy} onClose={() => { if (!busy) onClose(); }} onSubmit={(event) => { event.preventDefault(); void submit(); }} actions={<>
    <button type="button" className="hob-btn" disabled={busy} onClick={onClose} autoFocus>{t("取消")}</button>
    <button type="submit" className="hob-btn hob-btn-danger" disabled={busy}>{t("确认回退")}</button>
  </>}>
    <div>{removedCount > 1 ? t("将移除这条及后续共 {n} 条消息，且无法撤销。", { n: removedCount }) : t("这条消息及其后续消息将从对话中移除，且无法撤销。")}</div>
    {item.kind === "user" ? <div>{t("这条用户消息的文字会恢复到输入框。")}</div> : null}
    {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
  </DialogShell>;
}

function SaveArtifactDialog({ groupId, content, onClose }: { groupId: string; content: string; onClose: () => void }) {
  const artifactsState = useAppSelect(s => s.groupArtifacts[groupId]);
  const initial = useMemo(() => suggestArtifactTitleAndName(content, t("群聊沉淀")), [content]);
  const [title, setTitle] = useState(initial.title);
  const [filename, setFilename] = useState(initial.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!artifactsState) void loadGroupArtifacts(groupId);
  }, [groupId, artifactsState]);

  const existsSameName = useMemo(() => {
    const list = artifactsState?.items ?? [];
    if (!list.length || !filename.trim()) return false;
    try {
      const key = artifactNameKey(normalizeArtifactName(filename));
      return list.some((item) => artifactNameKey(item.name) === key);
    } catch {
      return false;
    }
  }, [artifactsState?.items, filename]);

  const dialogTitle = t("存为白板文档");
  const submit = async () => {
    if (busy || !filename.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveGroupArtifact(groupId, filename, { title: title.trim() || undefined, content });
      onClose();
      setNotice(t("已保存到白板「{name}」", { name: saved.name }));
      openArtifact(groupId, saved.name);
    } catch (err) {
      setError(t("保存失败：{error}", { error: err instanceof Error ? err.message : String(err) }));
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={dialogTitle}
      title={dialogTitle}
      dismissible={!busy}
      onClose={() => { if (!busy) onClose(); }}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || !filename.trim()}>
            {busy ? t("正在保存…") : t("保存并查看")}
          </button>
        </>
      }
    >
      <label className="gcreate-field">
        <span>{t("文档标题")}</span>
        <input autoFocus value={title} disabled={busy} placeholder={t("例如：技术方案（可选）")} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <label className="gcreate-field">
        <span>{t("文件名称")}</span>
        <input required maxLength={80} value={filename} disabled={busy} placeholder={t("例如：方案.md")} onChange={(event) => setFilename(event.target.value)} />
      </label>
      {existsSameName ? (
        <div className="gcreate-note save-doc-hint">
          <Icon name="info" size={14} />
          <span>{t("已存在同名文档，保存将更新为新版本")}</span>
        </div>
      ) : null}
      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

function ConversationTimeline({ conversation, items, group, name }: {
  conversation: ConversationRef; items: Item[]; group?: GroupSummary; name?: string;
}) {
  const [dialog, setDialog] = useState<{ action: MessageDialogAction; item: MessageTextItem } | null>(null);
  const inGroup = Boolean(group);
  const onDialog = useCallback((action: MessageDialogAction, item: MessageTextItem) => {
    if (action === "saveDoc" && !inGroup) {
      if (!item.text.trim()) return;
      const { name: filename } = suggestArtifactTitleAndName(item.text, name ?? t("笔记"));
      downloadMarkdownFile(filename, item.text);
      setNotice(t("已导出「{name}」", { name: filename }));
      return;
    }
    setDialog({ action, item });
  }, [inGroup, name]);
  const closeDialog = () => setDialog(null);
  return <>
    {group ? <GroupItemList g={group} items={items as GroupItem[]} onDialog={onDialog} /> : <ItemList items={items} onDialog={onDialog} />}
    {dialog?.action === "saveDoc" && group && <SaveArtifactDialog groupId={group.id} content={dialog.item.text} onClose={closeDialog} />}
    {dialog?.action === "remember" && <SaveMemoryDialog initialText={dialog.item.text} onClose={closeDialog} />}
    {dialog?.action === "saveKnowledge" && <SaveKnowledgeDialog initialText={dialog.item.text} fallbackName={name} onClose={closeDialog} />}
    {dialog?.action === "rewind" && <RewindDialog conversation={conversation} item={dialog.item}
      removedCount={items.length - items.findIndex((item) => item.id === dialog.item.id)} onClose={closeDialog} />}
  </>;
}

function ConversationBody({ className, scrollRef, onScroll, state, scrollId, think, stick, mobile = false }: { className: string; scrollRef: React.RefObject<HTMLDivElement | null>; onScroll: (retry?: boolean) => void; state: ReturnType<typeof conversationState>; scrollId: string | null; think: ReturnType<typeof useLeave>; stick: { atBottom: boolean; toBottom: () => void }; mobile?: boolean }) {
  const { g, a, topic, isNewTopic, items, empty, busy } = state;
  const s = useAppSelect(s => ({ ...pickMembers(s), sel: s.sel, gsel: s.gsel, tsel: s.tsel,
    tick: g?.parentId || topic ? s.tick : undefined }), shallow);
  const assistants = s.assistants;
  const conversation = starConversation(s);
  const suggestions = think.mounted ? undefined : g?.suggestions ?? topic?.suggestions ?? a?.suggestions;
  return <>
    <div className={className} ref={scrollRef} onScroll={() => onScroll()}><div className={`col${empty ? " mid" : ""}`}>
      {g?.parentId ? <div className="topic-open-line">{openLine(g, assistants)}</div> : topic ? <div className="topic-open-line">{openLine(topic, assistants, true)}</div> : null}
      {!isNewTopic ? <OlderStatus retry={() => onScroll(true)} id={scrollId} group={Boolean(g)} topicId={topic?.id} sessionId={state.sessionId} /> : null}
      {isNewTopic && a ? <NewTopicEmpty a={a} /> : empty ? (g ? <EmptyGroup g={g} /> : topic ? <EmptyTopic topic={topic} /> : a ? <EmptyChat a={a} blankSession={Boolean(state.sessionId)} /> : null) : (
        <ConversationTimeline key={`${conversation.kind}:${conversation.id}`} conversation={conversation} items={items} group={g} name={g?.name ?? a?.name} />
      )}
      {think.mounted && g ? <GroupThinking g={g} /> : think.mounted && a ? <Thinking a={a} activity={topic ? topic.activity : a.activity} leaving={think.leaving} gap={items.at(-1)?.kind === "user"} /> : g && g.queue && !g.queue.paused && g.queue.pending.length > 0 ? <GroupQueueTrail g={g} /> : null}
      <FollowUpStrip items={suggestions} group={Boolean(g)} prefix={groupSuggestionPrefix(g, items, assistants)} onPick={(text) => {
        const current = composerDraft(getState()).text;
        if (current.trim().length > 0) {
          setText(`${current.replace(/\s+$/, "")}\n${text}`);
          focusComposer();
          return;
        }
        setText(text);
        void send();
      }} />
    </div></div>
    <JumpToBottom show={!stick.atBottom} busy={busy} onClick={stick.toBottom} />
  </>;
}

/** 归档的会话：只读。历史都还在，只是不再收新消息（要接着聊就新建一个会话）。 */
function ArchivedSession() {
  return (
    <div className="compwrap">
      <div className="col">
        <div className="comp closed-comp">
          <div className="closed-main">
            <strong>{t("这个会话已归档")}</strong>
            <span className="closed-note">{t("只能翻看，不能再发消息。要接着聊就新建一个会话。")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function EmptyTopic({ topic }: { topic: AssistantTopicSummary }) {
  const s = useAppSelect(pickMembers, shallow);
  const a = s.assistants.find((x) => x.id === topic.assistantId);
  return (
    <div className="hello">
      {a ? <AssistantAvatar assistant={a} size={96} free live interactive follow ambient motion="home" /> : null}
      <div className="t">{topic.name}</div>
      <div className="d">{t("这件事的讨论、提问和进展都放在这个话题里。")}</div>
    </div>
  );
}

export const Chat = memo(function Chat() {
  const s = useAppSelect(pickChat, shallow);
  const { g, a, topic, isNewTopic, items, loaded, busy, empty, thinking, archived, sessionId, session } = conversationState(s);
  const parent = g?.parentId ? groupById(s, g.parentId) : undefined;
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionKey = a && !isNewTopic ? assistantSessionKey(a.id, topic?.id ?? s.tsel, topic ? null : s.ssel) : null;
  const targetKey = g ? `group:${g.id}` : sessionKey;
  const jumping = Boolean(targetKey && s.scrollTarget?.key === targetKey);
  const key = g ? `group:${g.id}|${s.groupGen[g.id] ?? 0}` : isNewTopic ? `${a?.id ?? ""}@new` : chatKey(sessionKey, sessionKey ? s.itemGen[sessionKey] : 0);
  const scrollId = g ? g.id : s.sel;
  const think = useLeave(thinking, 180);

  const expect = useRef(0);
  const onScroll = useOlderMessages(scrollRef, scrollId, key, items[0]?.id, expect, Boolean(g), topic?.id, sessionId);
  const stick = useStickToBottom(scrollRef, expect, key, items.length, items[0]?.id, isMine(items.at(-1)), jumping);
  useJumpToTarget(scrollRef, targetKey, s.scrollTarget, items.length, stick.jumpTo);

  return (
    <main className="chat">
      <div className="chead">
        {s.sideCollapsed ? <button className="hob-icon-btn side-expand" title={t("展开左栏")} aria-label={t("展开左栏")} onClick={toggleSideCollapsed}><Icon name="panel" size={18} style={{ transform: "scaleX(-1)" }} /></button> : null}
        <ChatHead g={g} a={a} topic={topic} isNewTopic={isNewTopic} parent={parent} hasRightBtn={Boolean((topic && !topic.closedAt) || s.collapsed)} />
        {(topic && !topic.closedAt) || s.collapsed ? (
          <div className="chead-right">
            {topic && !topic.closedAt ? <TopicClose topic={topic} variant="header" /> : null}
            {s.collapsed ? (
              <button className="chead-btn right" title={t("展开右栏")} onClick={expandPanel}>
                <Icon name="panel" size={18} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <ConversationBody className="msgs" scrollRef={scrollRef} onScroll={onScroll} state={{ g, a, topic, isNewTopic, items, loaded, busy, empty, thinking, sessionId, session, archived }} scrollId={scrollId} think={think} stick={stick} />
      {g?.closedAt || topic?.closedAt
        ? <ClosedTopic g={(g ?? topic)!} />
        : archived
          ? <ArchivedSession />
          : <Composer todos={g ? g.todos : isNewTopic ? undefined : topic ? topic.todos : a?.todos} jobs={isNewTopic ? [] : runningJobs(s, items)} />}
    </main>
  );
});

/** 推荐提问：接在最后一条回复气泡下面（群里和气泡一样缩进到头像右边）。 */
function FollowUpStrip({ items, group, prefix, onPick }: { items?: string[]; group?: boolean; prefix?: string; onPick: (text: string) => void }) {
  const leave = useLeave(Boolean(items?.length), 180);
  if (!leave.mounted) return null;
  return (
    <div className={`followup-strip${group ? " in-group" : ""}${leave.leaving ? " leaving" : ""}`} role="list" aria-label={t("推荐提问")}>
      {(items ?? []).map((item) => <button className="followup-chip" key={item} role="listitem" onClick={() => onPick(`${prefix ?? ""}${item}`)}>{item}</button>)}
    </div>
  );
}

/** 输入框上方的待办和附件都在这里排成一列。 */
export function ComposerAttachments({ attachments, onRemove }: { attachments: Attachment[]; onRemove: (id: string) => void }) {
  if (!attachments.length) return null;
  return (
    <div className="comp-files">
      {attachments.map((att) => {
        const path = att.path ?? localPath(att);
        const state = att.status === "uploading" ? " uploading" : att.status === "failed" ? " failed" : "";
        return isImagePath(att.name) ? (
          <span className={`comp-thumb${state}`} key={att.id}>
            <img src={photoUrl(path)} alt={att.name} role="button" tabIndex={0} title={t("查看")} onClick={() => openFilePreview(path, att.name)} onKeyDown={(e) => { if (e.key === "Enter") openFilePreview(path, att.name); }} />
            {att.status === "uploading" ? <span className="att-spin"><Icon name="spin" size={18} w={2.2} className="spin" /></span> : null}
            {att.status === "failed" ? <span className="att-bad">!</span> : null}
            <button type="button" onClick={() => onRemove(att.id)} title={t("移除")} aria-label={t("移除")}>
              <Icon name="close" size={11} w={2.2} />
            </button>
          </span>
        ) : (
          <span className={`filechip${state}`} key={att.id}>
            <span className="fi">
              {att.status === "uploading" ? <Icon name="spin" size={16} w={2.2} className="spin" /> : <Icon name={fileIcon(att.name)} size={16} />}
            </span>
            <span className="fn">{att.name}</span>
            <button type="button" onClick={() => onRemove(att.id)} title={t("移除")} aria-label={t("移除")}>
              <Icon name="close" size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}

function ComposerModelPill({ g, a, topic }: { g?: GroupSummary; a?: AssistantSummary; topic?: AssistantTopicSummary }) {
  const s = useAppSelect(s => ({ availableModels: s.availableModels, settings: s.settings, groups: s.groups,
    assistantTopicConfigs: s.assistantTopicConfigs, locale: s.locale }), shallow);
  const models = s.availableModels;
  const settings = s.settings.settings.models;
  const roster = settings.roster.filter((entry) => models.some((model) => model.ref === entry.ref));
  if (roster.length < 2 || (!g && !a)) return null;
  const helper = composerModelHelper({
    g, a, topic, models, settings,
    parentGroup: g?.parentId ? groupById(s, g.parentId) : undefined,
    topicConfig: a && topic ? s.assistantTopicConfigs[assistantSessionKey(a.id, topic.id)]?.value : undefined,
    providers: s.settings.settings.providers,
  });
  const own = helper.own("conversation")?.ref;
  const brand = (ref: string, size: number) => <BrandIcon plain size={size} brand={brandForRef(ref, models, s.settings.settings.providers)} />;
  const options = [{ value: "", label: helper.follow("conversation") }, ...rosterOptions(roster, own, helper.describe)];
  return <Select className="comp-pill" aria-label={t("对话模型")} title={t("对话模型")}
    value={own ?? ""} displayLabel={helper.current("conversation")} displayIcon={brand(helper.currentRef("conversation"), 14)}
    options={options.map((option) => ({ ...option, icon: brand(option.value || helper.inheritedRef("conversation"), 20) }))}
    onChange={(ref) => void helper.save("conversation", ref, { patchGroup, patchAssistantTopicConfig, patchAssistant, loadGroupProfile, setNotice })} />;
}

function ComposerReplyPill({ g }: { g: GroupSummary }) {
  const mode = g.replyMode ?? "owner";
  const options = [
    { value: "owner", label: t("群主回应") },
    { value: "auto", label: t("自动选人") },
    { value: "all", label: t("全员回应") },
  ];
  return <Select className="comp-pill" aria-label={t("没点名时")} title={t("没点名时")}
    value={mode} displayIcon={<Icon name="reply" size={13} />}
    options={options}
    onChange={(next) => {
      if (next === mode) return;
      void patchGroup(g.id, { replyMode: next as "owner" | "auto" | "all" }).then((failure) => {
        if (failure) setNotice(t("保存失败：{error}", { error: failure }));
      });
    }} />;
}

function PausedQueue({ group }: { group: GroupSummary }) {
  const s = useAppSelect(pickMembers, shallow);
  const [busy, setBusy] = useState(false);
  const change = async (action: "resume" | "discard") => {
    setBusy(true);
    try { await groupQueueAction(group.id, action); }
    finally { setBusy(false); }
  };
  const pending = group.queue!.pending;
  return <div className="comp-paused" role="status">
    <span className="comp-paused-info"><Icon name="pause" size={15} /><strong>{t("已暂停")}</strong>
      <span>{pending.length ? pending.map((id) => s.assistants.find((assistant) => assistant.id === id)?.name ?? id).join(" → ") : t("没有等待发言的成员")}</span>
    </span>
    <span className="comp-paused-acts">
      {pending.length > 0 && <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void change("resume")}>{t("继续")}</button>}
      <button type="button" className="hob-btn" disabled={busy} onClick={() => void change("discard")}>{t("放弃")}</button>
    </span>
  </div>;
}

export function Composer({ variant = "desktop", todos, jobs }: { variant?: "desktop"; todos?: TodoItem[]; jobs?: RunningJob[] } | { variant: "mobile"; todos?: TodoItem[]; jobs?: RunningJob[] }) {
  const s = useAppSelect(s => ({ draft: composerDraft(s), assistants: s.assistants, groups: s.groups,
    sel: s.sel, gsel: s.gsel, tsel: s.tsel, newTopic: s.newTopic, assistantTopics: s.assistantTopics,
    groupActivity: s.groupActivity, nonce: s.nonce, composerModelPicker: s.composerModelPicker,
    settings: s.settings, availableModels: s.availableModels, newTopicBusy: s.newTopicBusy, locale: s.locale,
    jobTick: jobs?.length ? s.tick : undefined }), shallow);
  const { draft } = s;
  const a = s.assistants.find((x) => x.id === s.sel);
  const g = groupById(s, s.gsel);
  const topic = !g && !s.newTopic && s.sel && s.tsel ? (s.assistantTopics ?? []).find((t) => t.id === s.tsel && t.assistantId === s.sel) : undefined;
  const owner = g ? s.assistants.find((x) => x.id === g.ownerId) : undefined;
  const members = g ? membersOf(g, s.assistants) : [];
  const ta = useRef<HTMLTextAreaElement>(null);
  const compRef = useRef<HTMLDivElement>(null);
  // 光标位置要从当前文本的末尾算起（场景预填了「@」时也要直接弹出名单）
  const [caret, setCaret] = useState(draft.text.length);
  const [pick, setPick] = useState(0);
  /** Esc 关掉的那一下：这段字不再弹，改了字再弹 */
  const [muted, setMuted] = useState<string | null>(null);
  const mentionBox = useRef<HTMLDivElement>(null);
  const has = draft.text.trim().length > 0 || draft.attachments.length > 0;
  const quote = useLeave(draft.quote !== null, 180);
  // 群里打到 @ 就列成员：名字、职责，群主排第一
  const typing = g ? mentionAt(draft.text, caret, members.map((m) => m.name)) : null;
  const options = g && typing ? filterMembers(members, g.ownerId, typing.query) : [];
  const showing = Boolean(g && typing && options.length && muted !== draft.text);
  const active = options.length ? pick % options.length : 0;

  useLayoutEffect(() => {
    const composer = compRef.current, box = mentionBox.current;
    if (!showing || !composer || !box) return;
    return watchPopup(box, () => {
      box.style.width = `${Math.min(composer.offsetWidth, 320)}px`;
      positionPopup(box, composer, "left", 0, true);
    }, composer);
  }, [showing]);
  useLayoutEffect(() => {
    if (showing) revealOption(mentionBox.current, active);
  }, [showing, active, typing?.query]);

  const choose = (member: AssistantSummary | undefined) => {
    if (!typing || !member) return;
    const next = applyMention(draft.text, typing, member.name);
    setText(next.text);
    setPick(0);
    requestAnimationFrame(() => {
      const el = ta.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
      setCaret(next.caret);
    });
  };

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    const max = variant === "mobile" ? 120 : 180;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  }, [draft.text, s.nonce, variant]);

  useEffect(() => {
    if (s.nonce) ta.current?.focus();
  }, [s.nonce]);

  // 截图直接粘进输入框：和「加文件」一样进附件流程，后台开始上传
  const onPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    attach(files);
  };

  // 输入框浮在消息上：量出它的高度写到 .chat 上，消息区底部照这个留白
  const wrap = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    const host = el?.closest<HTMLElement>(".chat");
    if (!el || !host) return;
    const ro = new ResizeObserver(() => host.style.setProperty("--comp-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant]);

  const showModelPill = s.composerModelPicker && !s.newTopic && Boolean(g || a)
    && s.settings.settings.models.roster.filter((entry) => s.availableModels.some((model) => model.ref === entry.ref)).length >= 2;
  const compactComposer = !showModelPill && !g;
  const canStop = g ? groupSpeaking(s, g).length > 0 : topic ? topic.busy : !s.newTopic && Boolean(a?.busy);
  const textareaEl = (
    <textarea
      ref={ta}
      className="ta"
      rows={1}
      value={draft.text}
      placeholder={g ? (
        g.replyMode === "all"
          ? (g.parentId ? t("在此话题中发言，未点名时全员依次回应") : t("在综合中发言，未点名时全员依次回应"))
          : g.replyMode === "auto" ? (g.parentId ? t("在此话题中发言，未点名时自动选人回应") : t("在综合中发言，未点名时自动选人回应"))
          : (g.parentId ? t("在此话题中发言，未点名时由{owner}接手", { owner: sendName(owner?.name ?? "") }) : t("在综合中发言，未点名时由{owner}接手", { owner: sendName(owner?.name ?? "") }))
      ) : t("给{assistant}发消息", { assistant: sendName(a?.name ?? "") })}
      onChange={(e) => {
        setText(e.target.value);
        setCaret(e.target.selectionStart ?? e.target.value.length);
      }}
      onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
      onKeyDown={(e) => {
        if (isImeCompositionEvent(e.nativeEvent)) return;
        if (showing) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setPick((i) => stepPick(i, 1, options.length));
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            setPick((i) => stepPick(i, -1, options.length));
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            choose(options[active]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            setMuted(draft.text);
            return;
          }
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          void send();
        }
      }}
    />
  );
  const sendEl = (
    <div className="comp-send">
      {/* 群里有人正在说话、输入框又是空的：发送键换成停止（有任务在跑不算，那是任务卡的事） */}
      {canStop && !has ? (
        <button className="sendbtn stop" title={t("停止")} onClick={() => void (g ? stopGroup(g.id) : topic && a ? stopAssistantTopic(a.id, topic.id) : a ? stopAssistant(a.id) : undefined)}>
          <Icon name="stop" size={18} />
        </button>
      ) : (
        <button className={`sendbtn${has && !s.newTopicBusy ? " ready" : ""}`} title={t("发送")} disabled={!has || s.newTopicBusy} onClick={() => void send()}>
          <Icon name="send" size={17} />
        </button>
      )}
    </div>
  );

  const body = (
    <div className={`${variant === "mobile" ? "mcomp" : "comp"}${compactComposer ? " compact" : ""}`} ref={compRef} onPaste={onPaste}>
      <TodoStrip items={todos} jobs={jobs} busy={g ? g.busy.length > 0 : topic ? topic.busy : !s.newTopic && Boolean(a?.busy)} />
      {quote.mounted ? (
        <div className={`comp-quote${quote.leaving ? " leaving" : ""}`}>
          <div className="quote">{draft.quote?.text}</div>
          <button className="hob-icon-btn" style={{ width: 20, height: 20 }} onClick={() => setQuote(null)} title={t("取消引用")}>
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}
      <ComposerAttachments attachments={draft.attachments} onRemove={removeAttachment} />
      {showing ? createPortal(
        <div className="mention-pop" ref={mentionBox} role="listbox" aria-label={t("成员")}>
          {options.map((m, i) => (
            <button
              key={m.id}
              className={`mp-row${i === active ? " on" : ""}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setPick(i)}
              onClick={() => choose(m)}
            >
              <AssistantAvatar assistant={m} size={26} />
              <strong>{m.name}</strong>
              <small>{m.id === g?.ownerId ? t("群主 · {duty}", { duty: m.duty }) : m.duty}</small>
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
      {g?.queue?.paused && <PausedQueue key={g.id} group={g} />}
      {compactComposer ? (
        <div className="comp-main comp-compact">
          <ComposerPlus g={g} a={a} topic={topic} onFiles={attach} />
          {textareaEl}
          {sendEl}
        </div>
      ) : (
        <div className="comp-main comp-island">
          <div className="comp-input-row">
            {textareaEl}
          </div>
          <div className="comp-bar">
            <div className="comp-tools">
              <ComposerPlus g={g} a={a} topic={topic} onFiles={attach} />
              {showModelPill ? <ComposerModelPill g={g} a={a} topic={topic} /> : null}
              {g ? <ComposerReplyPill g={g} /> : null}
            </div>
            {sendEl}
          </div>
        </div>
      )}
    </div>
  );

  if (variant === "mobile") return <div className="mcomp-wrap" ref={wrap}>{body}</div>;
  return (
    <div className="compwrap" ref={wrap}>
      <div className="col">{body}</div>
    </div>
  );
}

/** 手机上点助手行后切到对话页。 */
export const ChatPage = memo(function ChatPage() {
  const s = useAppSelect(pickChat, shallow);
  const { g, a, topic, isNewTopic, items, loaded, busy, empty, thinking, archived, sessionId, session } = conversationState(s);
  const parent = g?.parentId ? groupById(s, g.parentId) : undefined;
  const think = useLeave(thinking, 180);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionKey = a && !isNewTopic ? assistantSessionKey(a.id, topic?.id ?? s.tsel, topic ? null : s.ssel) : null;
  const targetKey = g ? `group:${g.id}` : sessionKey;
  const jumping = Boolean(targetKey && s.scrollTarget?.key === targetKey);
  const key = g ? `group:${g.id}|${s.groupGen[g.id] ?? 0}` : isNewTopic ? `${a?.id ?? ""}@new` : chatKey(sessionKey, sessionKey ? s.itemGen[sessionKey] : 0);
  const scrollId = g ? g.id : s.sel;

  const expect = useRef(0);
  const onScroll = useOlderMessages(scrollRef, scrollId, key, items[0]?.id, expect, Boolean(g), topic?.id, sessionId);
  const stick = useStickToBottom(scrollRef, expect, key, items.length, items[0]?.id, isMine(items.at(-1)), jumping);
  useJumpToTarget(scrollRef, targetKey, s.scrollTarget, items.length, stick.jumpTo);

  return (
    <>
      <div className="chead mobile">
        <button className="chead-btn left" title={t("返回")} onClick={leaveChat}>
          <Icon name="left" size={22} />
        </button>
        {/* 标题胶囊本身就是右栏 / 群信息、助手信息的入口：右上角不再另放一颗「…」，手机上顶部就剩返回 + 胶囊 */}
        <ChatHead g={g} a={a} topic={topic} isNewTopic={isNewTopic} parent={parent} mobile hasRightBtn={Boolean(topic && !topic.closedAt)} />
        {topic && !topic.closedAt ? (
          <div className="chead-right">
            <TopicClose topic={topic} variant="header" mobile />
          </div>
        ) : null}
      </div>
      <ConversationBody className="mmsgs" scrollRef={scrollRef} onScroll={onScroll} state={{ g, a, topic, isNewTopic, items, loaded, busy, empty, thinking, sessionId, session, archived }} scrollId={scrollId} think={think} stick={stick} mobile />
      {g?.closedAt || topic?.closedAt
        ? <ClosedTopic g={(g ?? topic)!} />
        : archived
          ? <ArchivedSession />
          : <Composer variant="mobile" todos={g ? g.todos : isNewTopic ? undefined : topic ? topic.todos : a?.todos} jobs={isNewTopic ? [] : runningJobs(s, items)} />}
    </>
  );
});
