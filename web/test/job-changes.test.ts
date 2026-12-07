import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";
import {
  DIFF_FILTER_MIN_FILES,
  DIFF_FOLD_MIN_FILES,
  diffPathLabel,
  diffPathTitle,
  filterDiffFiles,
  jobDiffReady,
  middleEllipsis,
  parsePatch,
  patchView,
  revertBlockedText,
  type DiffFile,
} from "../src/job-changes.ts";

const patch = [
  "diff --git a/web/src/components/Login.tsx b/web/src/components/Login.tsx",
  "index a3a580a..995ab34 100644",
  "--- a/web/src/components/Login.tsx",
  "+++ b/web/src/components/Login.tsx",
  "@@ -12,6 +12,8 @@ export function Login() {",
  "   return <form>",
  "     <input name=\"user\" />",
  "-    <button>登录</button>",
  "+    <label><input type=\"checkbox\" /> 记住我</label>",
  "+    <button>登录</button>",
  "   </form>",
  " }",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("parsePatch", () => {
  it("按行拆开，去掉文件头，行号分新旧两列", () => {
    expect(parsePatch(patch)).toEqual([
      { kind: "hunk", text: "@@ -12,6 +12,8 @@ export function Login() {" },
      { kind: "ctx", oldNo: 12, newNo: 12, text: "  return <form>" },
      { kind: "ctx", oldNo: 13, newNo: 13, text: "    <input name=\"user\" />" },
      { kind: "del", oldNo: 14, text: "    <button>登录</button>" },
      { kind: "add", newNo: 14, text: "    <label><input type=\"checkbox\" /> 记住我</label>" },
      { kind: "add", newNo: 15, text: "    <button>登录</button>" },
      { kind: "ctx", oldNo: 15, newNo: 16, text: "  </form>" },
      { kind: "ctx", oldNo: 16, newNo: 17, text: "}" },
    ]);
  });

  it("新文件从 1 开始，旧行号留空；删光的文件反过来", () => {
    const added = parsePatch("diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n");
    expect(added.slice(1)).toEqual([
      { kind: "add", newNo: 1, text: "one" },
      { kind: "add", newNo: 2, text: "two" },
    ]);
    const removed = parsePatch("diff --git a/b.ts b/b.ts\ndeleted file mode 100644\n--- a/b.ts\n+++ /dev/null\n@@ -3,2 +0,0 @@\n-one\n-two\n");
    expect(removed.slice(1)).toEqual([
      { kind: "del", oldNo: 3, text: "one" },
      { kind: "del", oldNo: 4, text: "two" },
    ]);
  });

  it("只有重命名、没有内容改动时给空（界面写「没有文本改动」）", () => {
    expect(parsePatch("diff --git a/shared/stats.ts b/shared/statistics.ts\nsimilarity index 100%\nrename from shared/stats.ts\nrename to shared/statistics.ts\n")).toEqual([]);
  });

  it("二进制文件没有 hunk，也拆不出行", () => {
    expect(parsePatch("diff --git a/x.bin b/x.bin\nnew file mode 100644\nindex 0000000..a261492\nBinary files /dev/null and b/x.bin differ\n")).toEqual([]);
  });

  it("多个 hunk 各自从自己的行号接着数", () => {
    const rows = parsePatch("--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-a\n+b\n@@ -40,2 +40,2 @@\n c\n-d\n+e\n");
    expect(rows.filter((row) => row.kind !== "hunk").map((row) => [row.kind, row.oldNo, row.newNo])).toEqual([
      ["del", 1, undefined],
      ["add", undefined, 1],
      ["ctx", 40, 40],
      ["del", 41, undefined],
      ["add", undefined, 41],
    ]);
  });
});

describe("patchView", () => {
  it("超过上限只留前面那些，剩下的报个数", () => {
    const rows = parsePatch("--- a/a\n+++ b/a\n@@ -0,0 +1,2500 @@\n" + Array.from({ length: 2500 }, (_, i) => `+line ${i}`).join("\n") + "\n");
    expect(rows).toHaveLength(2501); // 2500 行内容 + hunk 头
    const view = patchView(rows);
    expect(view.rows).toHaveLength(2000);
    expect(view.hidden).toBe(501);
    expect(patchView(rows, 3)).toMatchObject({ hidden: 2498 });
  });

  it("行数没到上限就原样给", () => {
    const rows = parsePatch(patch);
    expect(patchView(rows)).toEqual({ rows, hidden: 0 });
  });
});

describe("路径省略", () => {
  it("短的路径原样，长的中间省略、头尾都留着", () => {
    expect(middleEllipsis("web/src/a.ts", 52)).toBe("web/src/a.ts");
    const long = "server/src/components/some/deeply/nested/folder/JobDetailWithAVeryLongName.tsx";
    const short = middleEllipsis(long, 40);
    expect(short).toContain("…");
    expect(short.length).toBe(40);
    expect(short.startsWith("server/src/comp")).toBe(true);
    expect(short.endsWith("LongName.tsx")).toBe(true);
  });

  it("不把 emoji 切成半个", () => {
    const text = `${"图".repeat(10)}${"😀".repeat(10)}`;
    const short = middleEllipsis(text, 12);
    expect(short).not.toContain("\uD83D…");
    expect(Array.from(short)).toHaveLength(12);
  });

  it("重命名写成「旧 → 新」，箭头不会被省略掉", () => {
    const file: DiffFile = { path: "web/src/session-store.ts", oldPath: "web/src/session.ts", status: "R", additions: 2, deletions: 2, binary: false };
    expect(diffPathLabel(file)).toBe("web/src/session.ts → web/src/session-store.ts");
    const deep: DiffFile = { ...file, path: `web/src/components/${"x".repeat(80)}/session-store.ts`, oldPath: `server/src/${"y".repeat(80)}/session.ts` };
    const label = diffPathLabel(deep, 40);
    expect(label).toContain(" → ");
    expect(label.length).toBeLessThanOrEqual(41);
  });

  it("没改名的文件只写一个路径", () => {
    expect(diffPathLabel({ path: "docs/copy.md", status: "D", additions: 0, deletions: 116, binary: false })).toBe("docs/copy.md");
  });
});

describe("什么时候能看变更", () => {
  it("只在任务结束后拉 diff", () => {
    expect(["done", "failed", "stopped"].every((status) => jobDiffReady(status as never))).toBe(true);
    expect(["running", "queued", "waiting", "stuck"].some((status) => jobDiffReady(status as never))).toBe(false);
  });
});

describe("搜索和筛选", () => {
  const listed: DiffFile[] = [
    { path: "web/src/components/Login.tsx", status: "M", additions: 4, deletions: 1, binary: false },
    { path: "web/src/remember.ts", status: "A", additions: 6, deletions: 0, binary: false },
    { path: "docs/copy.md", status: "D", additions: 0, deletions: 116, binary: false },
    { path: "web/src/session-store.ts", oldPath: "web/src/session.ts", status: "R", additions: 1, deletions: 1, binary: false },
  ];
  const paths = (query: string, filter: "all" | "A" | "D" | "M") => filterDiffFiles(listed, query, filter).map((file) => file.path);

  it("按状态筛：只看修改把重命名也算进来", () => {
    expect(paths("", "all")).toEqual(listed.map((file) => file.path));
    expect(paths("", "A")).toEqual(["web/src/remember.ts"]);
    expect(paths("", "D")).toEqual(["docs/copy.md"]);
    expect(paths("", "M")).toEqual(["web/src/components/Login.tsx", "web/src/session-store.ts"]);
  });

  it("按路径搜：不分大小写，重命名的旧路径也算命中", () => {
    expect(paths("LOGIN", "all")).toEqual(["web/src/components/Login.tsx"]);
    expect(paths("  session.ts  ", "all")).toEqual(["web/src/session-store.ts"]);
    expect(paths("copy", "all")).toEqual(["docs/copy.md"]);
  });

  it("搜索和筛选一起用，命中 0 个给空数组", () => {
    expect(paths("web/", "M")).toEqual(["web/src/components/Login.tsx", "web/src/session-store.ts"]);
    expect(paths("web/", "D")).toEqual([]);
    expect(paths("没有这个文件", "all")).toEqual([]);
  });

  it("超过 8 个文件才给搜索和筛选，超过 20 个先折起来", () => {
    expect(DIFF_FILTER_MIN_FILES).toBe(8);
    expect(DIFF_FOLD_MIN_FILES).toBe(20);
  });
});

describe("撤销", () => {
  it("任务没结束时不能撤，结束以后能撤", () => {
    expect(revertBlockedText("running")).toBe("任务运行中，结束后可以撤销");
    expect(revertBlockedText("queued")).not.toBe("");
    expect(revertBlockedText("waiting")).not.toBe("");
    expect(revertBlockedText("done")).toBe("");
    expect(revertBlockedText("failed")).toBe("");
    expect(revertBlockedText("stopped")).toBe("");
  });
});

describe("悬停用的全路径", () => {
  it("重命名把两边都写上", () => {
    expect(diffPathTitle({ path: "web/src/session-store.ts", oldPath: "web/src/session.ts", status: "R", additions: 1, deletions: 1, binary: false })).toBe("web/src/session.ts → web/src/session-store.ts");
    expect(diffPathTitle({ path: "docs/copy.md", status: "D", additions: 0, deletions: 116, binary: false })).toBe("docs/copy.md");
  });
});

describe("接口层：组件依赖的两个契约", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("patch 被截断时按 X-Hob-Diff-Truncated 标出来", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("diff --git a/a b/a\n", { headers: { "X-Hob-Diff-Truncated": "1" } })));
    await expect(realApi.jobDiffPatch("t-1")).resolves.toEqual({ text: "diff --git a/a b/a\n", truncated: true });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("diff --git a/a b/a\n")));
    await expect(realApi.jobDiffFile("t-1", "a.ts")).resolves.toEqual({ text: "diff --git a/a b/a\n", truncated: false });
  });

  it("撤销预览走 GET，撤销走 POST 带确认标记和 X-Hob-Job-Request", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ jobId: "t-1", base: "6d66091", files: [{ path: "a.ts", status: "M" }], removedFiles: 0, patchBytes: 128, running: false }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, restored: { files: 1, removedFiles: 0 }, backupPath: "/tmp/revert.patch" }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(realApi.jobRevertPreview("t-1")).resolves.toMatchObject({ jobId: "t-1", removedFiles: 0, running: false });
    await expect(realApi.jobRevert("t-1")).resolves.toEqual({ ok: true, restored: { files: 1, removedFiles: 0 }, backupPath: "/tmp/revert.patch" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/jobs/t-1/revert/preview");
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/jobs/t-1/revert");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "content-type": "application/json", "X-Hob-Job-Request": "1" });
    expect(JSON.parse(String(init.body))).toEqual({ confirm: "revert" });
  });

  it("撤销接口的错误码原样带出来", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "任务在跑", code: "JOB_RUNNING" }), { status: 409 })));
    await expect(realApi.jobRevert("t-1")).rejects.toMatchObject({ status: 409, code: "JOB_RUNNING" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "缺确认", code: "JOB_REVERT_CONFIRM_REQUIRED" }), { status: 400 })));
    await expect(realApi.jobRevert("t-1")).rejects.toMatchObject({ status: 400, code: "JOB_REVERT_CONFIRM_REQUIRED" });
  });

  it("没有工作树的 409 带 JOB_NO_WORKTREE，界面靠它整区不显示", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "没有工作树", code: "JOB_NO_WORKTREE" }), { status: 409 })));
    await expect(realApi.jobDiff("t-1")).rejects.toMatchObject({ status: 409, code: "JOB_NO_WORKTREE" });
  });
});
