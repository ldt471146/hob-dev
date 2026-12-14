// 一键投稿：选对象 → 本地预检（复用导出的 dry-run）→ 填元数据 → 提交到社区索引。
// 预检复用 /api/packs/export/preview 的 exportId，重试同一个 exportId 是幂等的（服务端按哈希去重）。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { COMMUNITY_DEFAULT_CATEGORY, communityIdFromName, communityIdValid, type CommunityErrorAction, type CommunityPublishPreview, type CommunityPublishResult, type CommunityScanHit, type CommunitySettingsView } from "../../../shared/community.ts";
import type { HobpackExportPreview } from "../../../shared/hobpack.ts";
import { isSemver } from "../../../shared/plugin-version.ts";
import { ApiError, community, hobpack } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { useApp } from "../store.ts";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { HobpackIssues } from "./HobpackIssues.tsx";
import { Select } from "./Select.tsx";
import { communityKindLabel, communityShareNeedsReexport, communitySharePrefill } from "./community-meta.ts";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import "./hobpack.css";
import "./community.css";

type Target = { kind: "assistant" | "group"; id: string; communityId?: string };
type Phase = "pick" | "loading" | "check" | "form" | "confirm" | "sending" | "done" | "error";

function hitKey(hit: CommunityScanHit, index: number): string {
  return `${index}:${hit.code}:${hit.path}:${hit.field ?? ""}:${hit.line ?? 0}`;
}

const MAX_NAME = 40;
const MAX_SUMMARY = 500;
const MAX_TAGS = 6;
const MAX_TAG_CHARS = 16;

function isHttps(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** 预检的一行：✓ 没问题 / ⚠ 提醒 / ✕ 阻断。 */
function CheckRow({ tone, title, detail, children }: { tone: "ok" | "warn" | "bad"; title: string; detail?: string; children?: React.ReactNode }) {
  return (
    <div className={`share-check ${tone}`}>
      <span className="share-check-ic">
        <Icon name={tone === "ok" ? "check" : tone === "warn" ? "alert" : "close"} size={15} />
      </span>
      <div className="share-check-main">
        <div className="share-check-title">{title}</div>
        {detail ? <div className="share-check-detail">{detail}</div> : null}
        {children}
      </div>
    </div>
  );
}

export function CommunityShare({ target, onClose, onAuthor }: { target: Target | null; onClose: () => void; onAuthor?: () => void }) {
  const s = useApp();
  const [phase, setPhase] = useState<Phase>(target ? "loading" : "pick");
  const [chosen, setChosen] = useState<Target | null>(target);
  const [preview, setPreview] = useState<HobpackExportPreview | null>(null);
  const [settings, setSettings] = useState<CommunitySettingsView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [includeMemory, setIncludeMemory] = useState(true);
  const [includeKnowledge, setIncludeKnowledge] = useState(true);
  const [result, setResult] = useState<CommunityPublishResult | null>(null);
  const [scanPreview, setScanPreview] = useState<CommunityPublishPreview | null>(null);
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const [scanLoading, setScanLoading] = useState(false);

  // 表单
  const [name, setName] = useState("");
  const [summary, setSummary] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [category, setCategory] = useState(COMMUNITY_DEFAULT_CATEGORY);
  const [license, setLicense] = useState("MIT");
  const [author, setAuthor] = useState("");
  const [version, setVersion] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [releaseNotes, setReleaseNotes] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");

  // 令牌
  const [token, setToken] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [tokenError, setTokenError] = useState<unknown>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const versionInputRef = useRef<HTMLInputElement>(null);
  const idInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void (async () => {
      try {
        setSettings(await community.settings());
      } catch {
        /* 设置读不到就先用默认分类和许可证，投稿时服务端还会再校验 */
      }
    })();
  }, []);

  // 预检：拿到 exportId 才能投稿，失败重试要复用同一个
  useEffect(() => {
    if (!chosen) return;
    let live = true;
    setPhase("loading");
    setError(null);
    setScanPreview(null);
    setConfirmed({});
    void (async () => {
      try {
        const next = await hobpack.exportPreview({ kind: chosen.kind, id: chosen.id, selection: { includeMemory, includeKnowledge } });
        if (!live) return;
        setPreview(next);
        setName(next.summary.name);
        setSummary(next.summary.description);
        setAuthor(next.summary.author);
        setVersion(next.summary.version);
        const prefill = communitySharePrefill(chosen, next.summary.name);
        setId(prefill.id);
        setIdTouched(prefill.touched);
        setPhase("check");
      } catch (failure) {
        if (!live) return;
        setError(failure);
        setPhase("error");
      }
    })();
    return () => { live = false; };
  }, [chosen, attempt, includeMemory, includeKnowledge]);

  const assistants = s.assistants.filter((item) => !item.primary);
  const groups = s.groups.filter((group) => !group.parentId);

  const problems = useMemo(() => {
    const list: { field: string; text: string }[] = [];
    if (!name.trim()) list.push({ field: "name", text: t("名称不能为空") });
    if ([...name.trim()].length > MAX_NAME) list.push({ field: "name", text: t("名称最多 {n} 个字", { n: MAX_NAME }) });
    if ([...summary].length > MAX_SUMMARY) list.push({ field: "summary", text: t("简介最多 {n} 个字", { n: MAX_SUMMARY }) });
    if (id.trim() && !communityIdValid(id.trim())) list.push({ field: "id", text: t("标识只能用字母、数字、点、横线和下划线，最多 64 个字符") });
    if (!isSemver(version.trim())) list.push({ field: "version", text: t("版本号要像 1.0.0 这样的严格 SemVer") });
    if (sourceUrl.trim() && !isHttps(sourceUrl.trim())) list.push({ field: "sourceUrl", text: t("来源链接必须是 https 地址") });
    if ([...releaseNotes].length > MAX_SUMMARY) list.push({ field: "releaseNotes", text: t("更新日志最多 {n} 个字", { n: MAX_SUMMARY }) });
    return list;
  }, [name, summary, id, version, sourceUrl, releaseNotes]);

  const blocked = Boolean(preview?.blocked);
  const canSubmit = Boolean(preview?.exportId) && !blocked && !problems.length && phase !== "sending";
  const scanHits = scanPreview?.hits ?? [];
  const scanEntries = scanHits.map((hit, index) => ({ hit, key: hitKey(hit, index) }));
  const pendingCount = scanEntries.filter(({ key }) => !confirmed[key]).length;
  const allConfirmed = scanEntries.length === 0 || pendingCount === 0;
  const confirmAllWarn = () => {
    setConfirmed((prev) => {
      const next = { ...prev };
      for (const { hit, key } of scanEntries) if (hit.severity === "warn") next[key] = true;
      return next;
    });
  };

  const addTag = () => {
    const value = tagDraft.trim().replace(/[,，]/g, "");
    setTagDraft("");
    if (!value || tags.length >= MAX_TAGS) return;
    if ([...value].length > MAX_TAG_CHARS) return;
    if (tags.some((tag) => tag.toLowerCase() === value.toLowerCase())) return;
    setTags([...tags, value]);
  };

  const goConfirm = async () => {
    if (!preview?.exportId) {
      setError(new Error(t("还没有导出快照，请返回重新预检。")));
      return;
    }
    if (!chosen) return;
    if (problems.length) return;
    setError(null);
    setScanLoading(true);
    try {
      let exportId = preview.exportId;
      // 版本号在表单里改过：按新版本号重新打一份包，保证包内 manifest.version 和索引写的一致
      if (communityShareNeedsReexport(version, preview.summary.version)) {
        const fresh = await hobpack.exportPreview({
          kind: chosen.kind,
          id: chosen.id,
          metadata: { version: version.trim() },
          selection: { includeMemory, includeKnowledge },
        });
        if (fresh.blocked || !fresh.exportId) {
          setPreview(fresh);
          setError(new Error(t("按新的版本号重新打包没成功，请检查预检结果。")));
          return;
        }
        setPreview(fresh);
        exportId = fresh.exportId;
      }
      const next = await community.publishPreview({ exportId });
      setScanPreview(next);
      setConfirmed({});
      setPhase("confirm");
    } catch (failure) {
      setError(failure);
    } finally {
      setScanLoading(false);
    }
  };

  const submit = async () => {
    if (!preview?.exportId) {
      setError(new Error(t("还没有导出快照，请返回重新预检。")));
      return;
    }
    if (!scanPreview) {
      setError(new Error(t("还没有完成敏感信息扫描，请先返回预检并完成确认。")));
      return;
    }
    if (pendingCount > 0) {
      setError(new Error(t("还有 {n} 条敏感信息没有逐条确认。", { n: pendingCount })));
      return;
    }
    setPhase("sending");
    setError(null);
    try {
      const published = await community.publish({
        exportId: preview.exportId,
        metadata: {
          ...(id.trim() ? { id: id.trim() } : {}),
          name: name.trim(),
          summary: summary.trim(),
          category,
          license,
          tags,
          ...(author.trim() ? { author: author.trim() } : {}),
          version: version.trim(),
          ...(sourceUrl.trim() ? { sourceUrl: sourceUrl.trim() } : {}),
          ...(releaseNotes.trim() ? { releaseNotes: releaseNotes.trim() } : {}),
          scanAck: scanPreview.ackToken,
        },
      });
      setResult(published);
      setPhase("done");
    } catch (failure) {
      setError(failure);
      if (failure instanceof ApiError && (failure.code === "COMMUNITY_SCAN_BLOCKED" || failure.code === "COMMUNITY_SCAN_UNACKNOWLEDGED")) {
        setScanPreview(null);
        setConfirmed({});
        setPhase("form");
      } else {
        setPhase("confirm");
      }
    }
  };

  const saveToken = async () => {
    setSavingToken(true);
    setTokenError(null);
    try {
      setSettings(await community.saveSettings({ token: token.trim() }));
      setToken("");
    } catch (failure) {
      setTokenError(failure);
    } finally {
      setSavingToken(false);
    }
  };

  /** 错误块上的动作按钮（设计 §5.6）：按当前阶段把动作落到具体操作上。 */
  const onErrorAction = (kind: CommunityErrorAction) => {
    if (kind === "fill-token") {
      setError(null);
      // 令牌输入框只在表单阶段渲染：先切回表单，再滚动并聚焦
      setPhase("form");
      window.setTimeout(() => {
        tokenInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
        tokenInputRef.current?.focus();
      }, 0);
      return;
    }
    if (kind === "edit-version") {
      setError(null);
      setPhase("form");
      window.setTimeout(() => { versionInputRef.current?.focus(); versionInputRef.current?.select(); }, 0);
      return;
    }
    if (kind === "pick-other-id") {
      setError(null);
      setPhase("form");
      window.setTimeout(() => { idInputRef.current?.focus(); idInputRef.current?.select(); }, 0);
      return;
    }
    if (kind === "refresh-index") {
      void community.refresh().catch(() => {});
      return;
    }
    if (kind === "start-over") {
      setError(null);
      setScanPreview(null);
      setConfirmed({});
      setPhase("check");
      return;
    }
    if (kind === "retry") {
      if (phase === "error") setAttempt((n) => n + 1);
      else if (phase === "confirm" && scanPreview) void submit();
      else void goConfirm();
    }
  };

  const back = <button type="button" className="plugin-back-link" onClick={onClose}><Icon name="left" size={15} />{t("返回社区")}</button>;

  if (phase === "pick" || !chosen) {
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="plugin-title">{t("分享到社区")}</div>
        <div className="plugin-sub">{t("选一个助手或群，打包、预检、填几项信息，就能发到社区市场。")}</div>
        {assistants.length || groups.length ? (
          <div className="plugin-list community-pick">
            {assistants.map((assistant) => (
              <button type="button" className="plugin-list-row clickable" key={assistant.id} onClick={() => setChosen({ kind: "assistant", id: assistant.id })}>
                <HobpackIcon kind="assistant" size={40} />
                <div className="info">
                  <div className="name">{assistant.name}</div>
                  <div className="desc">{t("助手")}</div>
                </div>
                <Icon name="chev" size={15} className="plugin-row-chevron" />
              </button>
            ))}
            {groups.map((group) => (
              <button type="button" className="plugin-list-row clickable" key={group.id} onClick={() => setChosen({ kind: "group", id: group.id })}>
                <HobpackIcon kind="group" size={40} />
                <div className="info">
                  <div className="name">{group.name}</div>
                  <div className="desc">{t("群")}</div>
                </div>
                <Icon name="chev" size={15} className="plugin-row-chevron" />
              </button>
            ))}
          </div>
        ) : <div className="plugin-note">{t("还没有可以分享的助手或群。")}</div>}
      </div>
    );
  }

  if (phase === "loading") {
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="hobpack-skeleton" aria-busy="true">
          <span className="hobpack-skel-line w60" />
          <span className="hobpack-skel-line w90" />
          <span className="hobpack-skel-line w75" />
        </div>
        <div className="hobpack-note">{t("正在打包并检查里面的内容：脚本、敏感信息、体积…")}</div>
      </div>
    );
  }

  if (phase === "error" || !preview) {
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="plugin-connection bad" role="alert">
          <div className="plugin-connection-top"><Icon name="alert" size={16} /><span className="plugin-warn-head">{t("这个包生成不出来")}</span></div>
          <CommunityErrorBlock error={error} onAction={onErrorAction} compact />
        </div>
        <div className="plugin-actions">
          <button className="hob-btn" onClick={onClose}>{t("返回")}</button>
          <button className="hob-btn hob-btn-primary" onClick={() => setAttempt((n) => n + 1)}>{t("重试")}</button>
        </div>
      </div>
    );
  }

  if (phase === "done" && result) {
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="hobpack-done" role="status"><Icon name="check" size={16} />{t("已提交")}</div>
        <div className="community-share-result">
          <div className="community-share-result-name">{result.entry.name}</div>
          <div className="community-share-result-meta">
            {[`v${result.version}`, communityKindLabel(result.kind), fmtBytes(result.size)].join(" · ")}
          </div>
          <div className="community-share-result-sub">
            {result.alreadyPublished ? t("这个版本之前就发过了，索引里已经是同一份包。") : t("已经写进社区索引，别人刷新市场就能看到。")}
          </div>
          <div className="community-share-links">
            {result.releaseUrl ? (
              <a className="plugin-source-link community-share-link" href={result.releaseUrl} target="_blank" rel="noreferrer">
                {t("查看这次发布的 Release")}<Icon name="out" size={12} />
              </a>
            ) : null}
            {settings ? (
              <a className="plugin-source-link community-share-link" href={settings.indexUrl} target="_blank" rel="noreferrer">
                {t("查看社区索引")}<Icon name="out" size={12} />
              </a>
            ) : null}
          </div>
        </div>
        <div className="plugin-actions">
          <button className="hob-btn hob-btn-primary" onClick={onClose}>{t("完成")}</button>
          {onAuthor ? <button className="hob-btn" onClick={onAuthor}>{t("管理我的发布")}</button> : null}
          <button className="hob-btn" onClick={() => { setChosen(null); setPreview(null); setResult(null); setTags([]); setPhase("pick"); }}>{t("再分享一个")}</button>
        </div>
      </div>
    );
  }

  const targetName = chosen.kind === "group" ? groups.find((group) => group.id === chosen.id)?.name : assistants.find((item) => item.id === chosen.id)?.name;
  const issues = preview.issues.filter((issue) => issue.severity !== "info");
  const blocks = issues.filter((issue) => issue.severity === "block");
  const warns = issues.filter((issue) => issue.severity !== "block");
  const scripts = preview.summary.scriptFileCount;
  const size = preview.summary.sizeBytes;
  const tooBig = size > 10 * 1024 * 1024;

  if (phase === "check") {
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="plugin-title">{t("分享「{name}」", { name: targetName ?? preview.summary.name })}</div>
        <div className="plugin-sub">{t("预检：下面几项是打包时顺手查出来的，确认没问题再填信息。")}</div>
        <div className="share-checks">
          <CheckRow
            tone={blocks.length || warns.length ? "warn" : "ok"}
            title={blocks.length ? t("有 {n} 处敏感内容，发布前要逐条确认", { n: blocks.length }) : warns.length ? t("有 {n} 处提醒", { n: warns.length }) : t("没有发现敏感内容")}
            detail={blocks.length || warns.length ? t("导出不会挡住你，下一步会列出全文和每一条命中，逐条勾选确认后才能发布。") : t("没有邮箱、密钥、绝对路径这类会被别人看到的内容。")}
          />
          <CheckRow
            tone={scripts ? "warn" : "ok"}
            title={scripts ? t("{n} 个脚本会随包分享", { n: scripts }) : t("没有脚本")}
            detail={scripts ? t("别人导入时脚本默认停用，要自己逐条确认才会放进来。") : undefined}
          />
          <CheckRow
            tone={tooBig ? "bad" : "ok"}
            title={t("体积 {size} / 上限 10 MB", { size: fmtBytes(size) })}
            detail={t("{n} 个文件", { n: preview.summary.entryCount })}
          />
          <CheckRow
            tone="ok"
            title={[
              preview.summary.assistantCount ? t("{n} 个助手", { n: preview.summary.assistantCount }) : "",
              preview.summary.skillCount ? t("{n} 个技能", { n: preview.summary.skillCount }) : "",
              preview.summary.ruleCount ? t("{n} 条规则", { n: preview.summary.ruleCount }) : "",
              preview.summary.topicCount ? t("{n} 个话题", { n: preview.summary.topicCount }) : "",
            ].filter(Boolean).join(" · ") || t("只有基本档案")}
            detail={t("包内结构检查通过。")}
          />
          {preview.summary.models.length ? (
            <CheckRow
              tone="warn"
              title={t("用到这些模型：{list}", { list: preview.summary.models.join("、") })}
              detail={t("对方没配同样的模型时，需要自己换一个。")}
            />
          ) : null}
        </div>
        <div className="share-checks">
          <CheckRow tone="ok" title={t("助手记忆：{n} 条", { n: preview.summary.memoryCount ?? 0 })} detail={t("只打包能归属到此助手的会话记忆；无法归属和用户手写的记忆不会导出。")}>
            <label className="share-check-toggle"><input type="checkbox" checked={includeMemory} onChange={(event) => setIncludeMemory(event.target.checked)} />{t("导出时包含记忆")}</label>
          </CheckRow>
          <CheckRow tone={(preview.summary.skippedKnowledgeCount ?? 0) ? "warn" : "ok"} title={t("知识库：{included} 篇已打包，{skipped} 篇未打包", { included: preview.summary.knowledgeCount ?? 0, skipped: preview.summary.skippedKnowledgeCount ?? 0 })} detail={t("只打包文本类资料，按最近更新排序，最多 5 MiB；未打包的资料会列在下方。")}>
            <label className="share-check-toggle"><input type="checkbox" checked={includeKnowledge} onChange={(event) => setIncludeKnowledge(event.target.checked)} />{t("导出时包含知识库")}</label>
          </CheckRow>
        </div>
        {includeMemory && preview.summary.memoryItems?.length ? <div className="hobpack-note">{t("将分享的记忆：{items}", { items: preview.summary.memoryItems.map((item) => `${item.title}（${item.chars}）`).join("、") })}</div> : null}
        {includeKnowledge && preview.summary.knowledgeItems?.length ? <div className="hobpack-note">{t("将分享的知识库资料：{items}", { items: preview.summary.knowledgeItems.map((item) => `${item.name} · ${item.collection} · ${item.chars}`).join("；") })}</div> : null}
        {issues.length ? <HobpackIssues issues={issues} compact exportMode /> : null}
        {blocks.length ? <div className="hobpack-note">{t("这些敏感内容会在发布前确认页逐条列出；全部勾选确认后才能提交。")}</div> : null}
        {!preview.exportId ? <div className="badline" role="alert">{t("没有拿到导出快照，重新预检一次再投稿。")}</div> : null}
        <div className="plugin-actions">
          <button className="hob-btn" onClick={onClose}>{t("取消")}</button>
          <button className="hob-btn hob-btn-primary" disabled={tooBig || !preview.exportId} onClick={() => setPhase("form")}>{t("继续")}</button>
        </div>
      </div>
    );
  }

  const fieldError = (field: string) => problems.find((problem) => problem.field === field)?.text;
  const categoryOptions = (settings?.categories ?? [COMMUNITY_DEFAULT_CATEGORY]).map((item) => ({ value: item, label: item }));
  const licenseOptions = (settings?.licenses ?? ["MIT"]).map((item) => ({ value: item, label: item }));

  if ((phase === "confirm" || phase === "sending") && scanPreview) {
    const blockEntries = scanEntries.filter(({ hit }) => hit.severity === "block");
    const warnEntries = scanEntries.filter(({ hit }) => hit.severity === "warn");
    const renderHit = ({ hit, key }: { hit: CommunityScanHit; key: string }) => (
      <label className={`share-scan-hit ${hit.severity}`} key={key}>
        <input
          type="checkbox"
          checked={Boolean(confirmed[key])}
          onChange={(event) => setConfirmed((prev) => ({ ...prev, [key]: event.target.checked }))}
        />
        <span className="share-scan-hit-main">
          <span className="share-scan-hit-title">
            <span className={`share-scan-badge ${hit.severity}`}>{hit.severity === "block" ? t("必须确认") : t("建议确认")}</span>
            {hit.title}
            {hit.scope === "publish" ? <span className="share-scan-scope">{t("仅本机提示")}</span> : null}
          </span>
          <span className="share-scan-hit-meta">
            {hit.path}{hit.line ? `:${hit.line}` : ""}{hit.field ? ` · ${hit.field}` : ""}
          </span>
          {hit.masked ? <code className="share-scan-hit-masked">{hit.masked}</code> : null}
        </span>
      </label>
    );
    return (
      <div className="hobpack-page community-share">
        {back}
        <div className="plugin-title">{t("发布前确认「{name}」", { name: name.trim() || preview.summary.name })}</div>
        <div className="plugin-sub">{t("下面是你发布后别人会看到的内容，以及扫描到的敏感信息。逐条勾选确认后才会提交。")}</div>

        <div className="share-checks">
          <CheckRow
            tone={scanPreview.counts.block ? "bad" : scanPreview.counts.warn ? "warn" : "ok"}
            title={scanPreview.counts.block
              ? t("有 {n} 处必须逐条确认", { n: scanPreview.counts.block })
              : scanPreview.counts.warn
                ? t("有 {n} 处建议确认", { n: scanPreview.counts.warn })
                : t("没有发现敏感内容")}
            detail={t("掩码片段只在本机显示，不会写进社区索引。")}
          />
        </div>

        <div className="community-content-group">
          <div className="community-content-group-title">{t("别人会看到什么")}{scanPreview.publicTextTruncated ? <span className="community-content-meta">{t("已截断")}</span> : null}</div>
          {scanPreview.publicText.length ? (
            <div className="share-public-list">
              {scanPreview.publicText.map((section) => (
                <details className="share-public-section" key={section.path} open>
                  <summary>
                    <span className="share-public-title">{section.title}</span>
                    <span className="community-content-meta">{section.path} · {t("{n} 字", { n: section.chars })}{section.truncated ? ` · ${t("已截断")}` : ""}</span>
                  </summary>
                  <pre className="community-content-text">{section.text}</pre>
                </details>
              ))}
            </div>
          ) : <div className="hobpack-note">{t("包里没有可预览的文本内容。")}</div>}
        </div>

        {scanEntries.length ? (
          <div className="community-content-group">
            <div className="community-content-group-title">{t("敏感信息逐条确认")}</div>
            {blockEntries.length ? (
              <section className="share-scan-group">
                <div className="share-scan-head">
                  <span>{t("必须处理（逐条勾选）· {n} 条", { n: blockEntries.length })}</span>
                </div>
                <div className="share-scan-list">{blockEntries.map(renderHit)}</div>
              </section>
            ) : null}
            {warnEntries.length ? (
              <section className="share-scan-group">
                <div className="share-scan-head">
                  <span>{t("建议处理 · {n} 条", { n: warnEntries.length })}</span>
                  <button type="button" className="hob-btn" onClick={confirmAllWarn}>{t("全部确认（仅建议项）")}</button>
                </div>
                <div className="share-scan-list">{warnEntries.map(renderHit)}</div>
              </section>
            ) : null}
          </div>
        ) : (
          <div className="hobpack-note">{t("没有发现敏感信息，可以直接确认并发布。")}</div>
        )}

        <CommunityErrorBlock error={error} onAction={onErrorAction} />
        {!allConfirmed ? (
          <div className="hobpack-note" role="status">{t("还有 {n} 条没有确认，全部勾选后才能发布。", { n: pendingCount })}</div>
        ) : null}

        <div className="hobpack-submit">
          <button type="button" className="hob-btn" onClick={() => setPhase("form")} disabled={phase === "sending"}>{t("返回修改")}</button>
          <button type="button" className="hob-btn hob-btn-primary" disabled={!allConfirmed || phase === "sending"} onClick={() => void submit()}>
            {phase === "sending" ? <Icon name="spin" size={14} className="spin" /> : null}
            {allConfirmed ? t("确认并发布") : t("还有 {n} 条没确认", { n: pendingCount })}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="hobpack-page community-share">
      {back}
      <div className="plugin-title">{t("分享「{name}」", { name: targetName ?? preview.summary.name })}</div>
      <div className="plugin-sub">{t("这些信息会显示在社区市场的卡片和详情页上，随时可以改版本号重新发。")}</div>

      {settings && !settings.tokenConfigured ? (
        <div className="community-token-card" role="note">
          <div className="community-token-head"><Icon name="key" size={15} />{t("还没有配置 GitHub 令牌")}</div>
          <div className="community-token-desc">
            {t("投稿要把包传到 {repo} 的 Release 并更新索引，需要一个有仓库写权限的令牌。令牌只写不读回，存在本机的 secrets.json 里。", { repo: settings.repo })}
          </div>
          <div className="community-token-row">
            <input
              ref={tokenInputRef}
              className="field"
              type="password"
              autoComplete="off"
              placeholder={t("GitHub 个人访问令牌")}
              value={token}
              onChange={(event) => { setToken(event.target.value); setTokenError(null); }}
            />
            <button type="button" className="hob-btn hob-btn-primary" disabled={!token.trim() || savingToken} onClick={() => void saveToken()}>
              {savingToken ? <Icon name="spin" size={14} className="spin" /> : null}{t("保存")}
            </button>
          </div>
          <CommunityErrorBlock error={tokenError} onAction={(kind) => { if (kind === "retry") void saveToken(); else onErrorAction(kind); }} />
        </div>
      ) : null}

      <div className="community-form">
        <label className="community-field">
          <span className="community-label">{t("名称")}<span className="community-count">{name.length}/{MAX_NAME}</span></span>
          <input className="field" value={name} maxLength={MAX_NAME} onChange={(event) => { setName(event.target.value); if (!idTouched) setId(communityIdFromName(event.target.value)); }} />
          {fieldError("name") ? <span className="community-error">{fieldError("name")}</span> : null}
        </label>
        <label className="community-field">
          <span className="community-label">{t("简介")}<span className="community-count">{summary.length}/{MAX_SUMMARY}</span></span>
          <textarea className="field community-textarea" value={summary} maxLength={MAX_SUMMARY} onChange={(event) => setSummary(event.target.value)} />
          {fieldError("summary") ? <span className="community-error">{fieldError("summary")}</span> : null}
        </label>
        <label className="community-field">
          <span className="community-label">{t("标识")}<span className="community-count">{t("别人看到的是名称，这个是索引里的 id")}</span></span>
          <input ref={idInputRef} className="field mono" value={id} onChange={(event) => { setId(event.target.value); setIdTouched(true); }} placeholder="weekly-report" />
          {fieldError("id") ? <span className="community-error">{fieldError("id")}</span> : null}
        </label>
        <div className="community-field-row">
          <label className="community-field">
            <span className="community-label">{t("分类")}</span>
            <Select className="field" aria-label={t("分类")} value={category} onChange={setCategory} options={categoryOptions} />
          </label>
          <label className="community-field">
            <span className="community-label">{t("许可证")}</span>
            <Select className="field" aria-label={t("许可证")} value={license} onChange={setLicense} options={licenseOptions} />
          </label>
        </div>
        <label className="community-field">
          <span className="community-label">{t("标签")}<span className="community-count">{t("最多 {n} 个", { n: MAX_TAGS })}</span></span>
          <div className="share-tags">
            {tags.map((tag) => (
              <span className="share-tag" key={tag}>
                {tag}
                <button type="button" aria-label={t("去掉「{tag}」", { tag })} onClick={() => setTags(tags.filter((item) => item !== tag))}>
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
            {tags.length < MAX_TAGS ? (
              <input
                className="share-tag-input"
                value={tagDraft}
                placeholder={tags.length ? "" : t("输入后回车添加")}
                onChange={(event) => setTagDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); addTag(); }
                  if (event.key === "Backspace" && !tagDraft && tags.length) setTags(tags.slice(0, -1));
                }}
                onBlur={addTag}
              />
            ) : null}
          </div>
        </label>
        <div className="community-field-row">
          <label className="community-field">
            <span className="community-label">{t("版本")}</span>
            <input ref={versionInputRef} className="field mono" value={version} onChange={(event) => setVersion(event.target.value)} placeholder="1.0.0" />
            {fieldError("version") ? <span className="community-error">{fieldError("version")}</span> : null}
          </label>
          <label className="community-field">
            <span className="community-label">{t("作者显示名")}</span>
            <input className="field" value={author} maxLength={80} onChange={(event) => setAuthor(event.target.value)} />
          </label>
        </div>
        <label className="community-field">
          <span className="community-label">{t("来源链接")}<span className="community-count">{t("可选，必须是 https")}</span></span>
          <input className="field" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} placeholder="https://" />
          {fieldError("sourceUrl") ? <span className="community-error">{fieldError("sourceUrl")}</span> : null}
        </label>
        <label className="community-field">
          <span className="community-label">{t("更新日志")}<span className="community-count">{releaseNotes.length}/{MAX_SUMMARY}</span></span>
          <textarea className="field community-textarea short" value={releaseNotes} maxLength={MAX_SUMMARY} onChange={(event) => setReleaseNotes(event.target.value)} placeholder={t("这次改了什么，一句话也行")} />
          {fieldError("releaseNotes") ? <span className="community-error">{fieldError("releaseNotes")}</span> : null}
        </label>
      </div>

      <CommunityErrorBlock error={error} onAction={onErrorAction} />

      <div className="hobpack-submit">
        <button type="button" className="hob-btn" onClick={() => setPhase("check")}>{t("返回预检")}</button>
        <button type="button" className="hob-btn hob-btn-primary" disabled={!canSubmit || scanLoading} onClick={() => void goConfirm()}>
          {scanLoading ? <Icon name="spin" size={14} className="spin" /> : null}
          {scanLoading ? t("正在扫描…") : t("下一步：确认敏感内容")}
        </button>
      </div>
      {problems.length ? (
        <div className="hobpack-note" role="status">
          <div>{t("还有 {n} 项要改", { n: problems.length })}</div>
          <ul className="hobpack-problems">{problems.slice(0, 4).map((problem) => <li key={problem.field}>{problem.text}</li>)}</ul>
        </div>
      ) : (
        <div className="hobpack-note">{t("提交后会直接写进社区索引（不经过审核队列），刷新市场就能看到。")}</div>
      )}
      {settings ? <div className="hobpack-note">{t("投稿仓库：{repo} · 分支 {branch} · 索引更新于 {time}", { repo: settings.repo, branch: settings.branch, time: settings.snapshot ? fmtWhen(settings.snapshot.fetchedAt) : t("还没拉过") })}</div> : null}
    </div>
  );
}
