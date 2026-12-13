import { useRef, useState, type FormEvent } from "react";
import { assistantAbilities, assistantNameError } from "../../../shared/assistant-create.ts";
import { t } from "../../../shared/i18n.ts";
import { distinctPetSprite } from "../../../shared/pet.ts";
import { Avatar } from "../sprites.tsx";
import { createAssistantWithAvatar, newAssistant, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { PetPicker } from "./PetPicker.tsx";
import { AvatarImageInput, AvatarModeTabs, usePickedAvatarImage, type AvatarMode } from "./AssistantAvatarPicker.tsx";
import { CategoryField } from "./Categories.tsx";
import { DirectoryField } from "./DirectoryField.tsx";
import { Disclosure } from "./Disclosure.tsx";

export function NewAssistantDialog({ onClose }: { onClose: () => void }) {
  const { assistants } = useApp();
  const [sprite, setSprite] = useState(() => distinctPetSprite(undefined, assistants.map((assistant) => assistant.sprite)));
  const [picking, setPicking] = useState(false);
  // 头像来源：内置造型，或先记住本地选的图片、创建成功后再上传
  const [avatarMode, setAvatarMode] = useState<AvatarMode>("sprite");
  const { picked, error: pickError, pick, clear } = usePickedAvatarImage();
  const [avatarPhase, setAvatarPhase] = useState<"idle" | "creating" | "uploading">("idle");
  const [avatarPercent, setAvatarPercent] = useState(0);
  const [cwd, setCwd] = useState("");
  // 分类：默认未分类（空），建完直接出现在那个分类下
  const [category, setCategory] = useState("");
  const [more, setMore] = useState(false);
  const [abilities, setAbilities] = useState(() => assistantAbilities(undefined));
  // 新建助手默认就是多话题：勾选框默认打开，想单会话的用户自己取消
  const [topics, setTopics] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 助手已经建好（只是头像没传上去）：不能因为再点一次「创建」又多建一个
  const [created, setCreated] = useState(false);
  // busy 是异步 state，连点两下可能都在同一帧里进来，用 ref 挡住重复提交
  const submitting = useRef(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || created) return;

    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) ?? "").trim();
    const name = field("name");
    const invalid = assistantNameError(name);
    if (invalid) {
      setError(invalid);
      return;
    }

    // 以提交这一刻的选择为准：图片 Tab 且选了文件才上传，切回内置造型就不传
    const file = avatarMode === "image" ? picked?.file ?? null : null;
    setError(null);
    submitting.current = true;
    setBusy(true);
    setAvatarPercent(0);
    setAvatarPhase(file ? "creating" : "idle");
    const outcome = await createAssistantWithAvatar({
      name,
      sprite,
      duty: field("duty"),
      dutyLong: field("dutyLong"),
      instructions: field("instructions"),
      cwd: field("cwd"),
      abilities,
      ...(category ? { category } : {}),
      // 始终显式传：默认开，取消勾选时传 false（服务端不传也按开）
      topics,
    }, file, {
      // 助手已经建好，接下来是传图：这里切到「正在上传头像…」
      onCreated: () => { if (file) setAvatarPhase("uploading"); },
      onProgress: (percent) => setAvatarPercent(percent),
    });
    setAvatarPhase("idle");
    if ("error" in outcome) {
      setError(outcome.error);
      submitting.current = false;
      setBusy(false);
      return;
    }
    if (outcome.avatarError) {
      // 助手已经建好，不回滚；提示原因并让用户稍后去档案里重传
      setCreated(true);
      submitting.current = false;
      setBusy(false);
      setError(t("助手已创建，头像上传失败：{error}，可稍后在助手档案里重新上传", { error: outcome.avatarError }));
      return;
    }
    onClose();
  }

  const switches = [
    ["exec", t("执行命令")],
    ["write", t("修改文件")],
    ["image", t("图像生成")],
  ] as const;

  return (
    <DialogShell
      label={t("新建助手")}
      title={t("新建助手")}
      className="assistant-create"
      dismissible={!busy}
      onSubmit={submit}
      onClose={() => { if (!busy) onClose(); }}
      actions={
        <>
          <button
            type="button"
            className="hob-btn assistant-create-chat"
            disabled={busy || created}
            onClick={() => {
              onClose();
              newAssistant();
            }}
          >
            {t("找 Hob 聊着建")}
          </button>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>
            {t("取消")}
          </button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || created}>
            {busy ? (avatarPhase === "uploading" ? t("正在上传头像…") : t("正在创建…")) : created ? t("已创建") : t("创建")}
          </button>
        </>
      }
    >
      <div className="assistant-create-body">
        <div className="assistant-create-pet">
          {avatarMode === "image" && picked ? (
            <img className="avatar-image-preview" style={{ width: 76, height: 76 }} src={picked.url} alt={t("头像预览")} />
          ) : (
            <Avatar sprite={sprite} size={76} free live interactive follow morphBounce />
          )}
          <AvatarModeTabs mode={avatarMode} onChange={setAvatarMode} />
          {avatarMode === "sprite" ? (
            <PetPicker sprite={sprite} onChange={setSprite} expanded={picking} toggle={
              <button type="button" className="hob-btn" aria-expanded={picking} onClick={() => setPicking(!picking)}>
                {picking ? t("收起") : t("换造型")}
              </button>
            } />
          ) : (
            <div className="avatar-image">
              <AvatarImageInput picked={picked} onPick={pick} disabled={busy}>
                {picked ? (
                  <button type="button" className="hob-btn" disabled={busy} onClick={clear}>
                    {t("取消")}
                  </button>
                ) : null}
              </AvatarImageInput>
              {pickError ? <div className="avatar-image-error" role="alert">{pickError}</div> : null}
              {avatarPhase === "uploading" ? (
                <>
                  <div className="avatar-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={avatarPercent} aria-label={t("上传进度")}>
                    <span style={{ width: `${avatarPercent}%` }} />
                  </div>
                  <div className="avatar-image-note" role="status">{t("正在上传头像… {percent}%", { percent: avatarPercent })}</div>
                </>
              ) : null}
              <div className="avatar-image-note">{t("创建后会上传这张图片；上传失败不影响助手创建。")}</div>
            </div>
          )}
        </div>

        <label className="gcreate-field">
          <span>{t("名字")}</span>
          <input name="name" required autoFocus autoComplete="off" placeholder={t("例如「前端搭子」「周报助手」")} />
        </label>
        <label className="gcreate-field">
          <span>{t("简短职责（最多 8 字）")}</span>
          <input name="duty" autoComplete="off" placeholder={t("例如「写代码查 Bug」")} />
        </label>
        <label className="gcreate-field">
          <span>{t("详细职责")}</span>
          <textarea name="dutyLong" rows={2} placeholder={t("这个助手负责哪些事？")} />
        </label>
        <label className="gcreate-field">
          <span>{t("补充提示词")}</span>
          <textarea name="instructions" rows={2} placeholder={t("性格、说话风格或工作规范")} />
        </label>

        <CategoryField kind="assistant" value={category} onChange={setCategory} />

        <Disclosure label={t("更多选项")} open={more} onToggle={() => setMore(!more)}>
          <div className="assistant-create-options">
            <div className="gcreate-field">
              <label htmlFor="assistant-create-cwd">{t("工作目录（可选）")}</label>
              <DirectoryField onPick={setCwd}>
                <input id="assistant-create-cwd" name="cwd" spellCheck={false} value={cwd} onChange={e => setCwd(e.target.value)} placeholder={t("如 /workspace/app，创建后不可修改")} />
              </DirectoryField>
            </div>
            <label className="gcreate-field">
              <span>{t("多话题模式")}</span>
              <input
                type="checkbox"
                role="switch"
                className={topics ? "tog" : "tog off"}
                checked={topics}
                onChange={(event) => setTopics(event.target.checked)}
              />
            </label>
            <fieldset className="assistant-create-abilities">
              <legend>{t("初始能力")}</legend>
              {switches.map(([key, label]) => (
                <label key={key}>
                  <span>{label}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    className={abilities[key] ? "tog" : "tog off"}
                    checked={abilities[key]}
                    onChange={(event) => setAbilities({ ...abilities, [key]: event.target.checked })}
                  />
                </label>
              ))}
            </fieldset>
          </div>
        </Disclosure>
      </div>

      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}
