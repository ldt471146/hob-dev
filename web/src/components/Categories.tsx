// 首页分类（文件夹）的界面零件：新建分类对话框、列表空白处右键的「新建分类」菜单、新建助手 / 建群时的分类下拉。
// 分组显示在 HomeSections.tsx，行右键的「移动到分类」在 AssistantMenu.tsx。
import { useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import type { Category, CategoryKind } from "../../../shared/categories.ts";
import { categoriesOf, categoryNameProblem, categoryOptions, EMPTY_CATEGORIES, NEW_CATEGORY } from "../categories.ts";
import { createCategory, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { Select } from "./Select.tsx";
import { useContextBox } from "./hold-menu.ts";

/** 分类的界面叫法：建的是助手分类还是群分类。节标题上那个「＋分类」按钮的说明也用它。 */
export function categoryKindLabel(kind: CategoryKind): string {
  return kind === "assistant" ? t("助手分类") : t("群分类");
}

/**
 * 新建分类的输入框（对话框和下拉里现场新建共用）：空名字和超长在本地挡，重名显示服务端的错误原文。
 * onCreated 拿到了新分类，调用方决定选中它还是直接把人挪进去。
 */
function useNewCategory(kind: CategoryKind, onCreated?: (category: Category) => void) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const problem = categoryNameProblem(name);
  const submit = async () => {
    if (busy) return;
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    const result = await createCategory(name, kind);
    setBusy(false);
    if ("error" in result) {
      setError(result.error);
      return;
    }
    setName("");
    setError(null);
    onCreated?.(result.category);
  };
  return { name, setName, error, setError, busy, problem, submit };
}

/** 新建分类对话框：建哪一类由 kind 定（助手节空白处建助手分类，群聊节建群分类）。 */
export function NewCategoryDialog({ kind, onClose, onCreated }: { kind: CategoryKind; onClose: () => void; onCreated?: (category: Category) => void }) {
  const form = useNewCategory(kind, (category) => {
    onCreated?.(category);
    onClose();
  });
  const title = t("新建分类");
  // 空名字只在点创建时提示（按钮本来就置灰），超长则边打边提示
  const dialogHint = form.error ?? (form.name.trim() ? form.problem : null);
  return (
    <DialogShell
      label={title}
      title={title}
      dismissible={!form.busy}
      onClose={onClose}
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit();
      }}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={form.busy} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={form.busy || Boolean(form.problem)}>
            {form.busy ? t("正在创建…") : t("创建")}
          </button>
        </>
      }
    >
      <label className="gcreate-field">
        <span>{t("分类名称")}</span>
        <input
          autoFocus
          autoComplete="off"
          value={form.name}
          placeholder={t("例如「开发」「生活」")}
          onChange={(event) => {
            form.setName(event.target.value);
            form.setError(null);
          }}
        />
      </label>
      <div className="gcreate-note">{t("这是{kind}。分类只影响首页怎么分组显示，不影响助手和群本身。", { kind: categoryKindLabel(kind) })}</div>
      {dialogHint ? <div className="gcreate-error" role="alert">{dialogHint}</div> : null}
    </DialogShell>
  );
}

/** 列表空白处右键（手机上长按空白处）弹的菜单：只建当前这一节的分类。 */
export function CategoryAreaMenu({ kind, x, y, onClose }: { kind: CategoryKind; x: number; y: number; onClose: () => void }) {
  const [creating, setCreating] = useState(false);
  const box = useContextBox({ x, y }, onClose);
  return (
    <>
      {createPortal(
        <div className="amenu" ref={box} onContextMenu={(event) => event.preventDefault()}>
          <button onClick={() => setCreating(true)}>{t("新建分类…")}</button>
        </div>,
        document.body,
      )}
      {creating ? <NewCategoryDialog kind={kind} onClose={onClose} /> : null}
    </>
  );
}

/**
 * 「分类」下拉：未分类 + 各分类 + 最后一项「＋新建分类…」；选了新建就在下面出一行输入框，
 * 建好自动选中新分类。新建助手、建群都用它。
 */
export function CategoryField({ kind, value, onChange }: { kind: CategoryKind; value: string; onChange: (value: string) => void }) {
  const s = useApp();
  const categories = categoriesOf(s.categories ?? EMPTY_CATEGORIES, kind);
  const [creating, setCreating] = useState(false);
  const form = useNewCategory(kind, (category) => {
    onChange(category.id);
    setCreating(false);
  });
  // 空名字不预先红字（刚展开输入框时太吵），超长边打边提示，重名显示服务端原文
  const hint = form.error ?? (form.name.trim() ? form.problem : null);
  return (
    <div className="gcreate-field">
      <span>{t("分类")}</span>
      <Select
        aria-label={t("分类")}
        value={value}
        onChange={(next) => {
          if (next === NEW_CATEGORY) {
            form.setName("");
            form.setError(null);
            setCreating(true);
            return;
          }
          onChange(next);
        }}
        options={categoryOptions(categories)}
      />
      {creating ? (
        <div className="cat-inline">
          <input
            autoFocus
            autoComplete="off"
            value={form.name}
            placeholder={t("分类名称")}
            onChange={(event) => {
              form.setName(event.target.value);
              form.setError(null);
            }}
            onKeyDown={(event) => {
              // 这里在对话框的表单里：回车别提交整个对话框
              if (event.key !== "Enter") return;
              event.preventDefault();
              void form.submit();
            }}
          />
          <button type="button" className="hob-btn" disabled={form.busy || Boolean(form.problem)} onClick={() => void form.submit()}>
            {form.busy ? t("正在创建…") : t("创建")}
          </button>
          <button type="button" className="hob-btn" onClick={() => { setCreating(false); form.setName(""); form.setError(null); }}>{t("取消")}</button>
        </div>
      ) : null}
      {hint ? <div className="gcreate-error" role="alert">{hint}</div> : null}
    </div>
  );
}
