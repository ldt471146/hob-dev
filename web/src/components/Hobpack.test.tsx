import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HobpackIssue } from "../../../shared/hobpack.ts";

vi.mock("../store.ts", () => ({
  MOCK: false,
  useApp: () => ({ packExport: null, assistants: [], groups: [] }),
  openGroup: vi.fn(),
  select: vi.fn(),
  setNotice: vi.fn(),
  closePackExport: vi.fn(),
}));

vi.mock("../api.ts", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(status: number, message: string, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
  hobpack: {
    exportPreview: vi.fn(),
    exportBytes: vi.fn(),
    inspect: vi.fn(),
    plan: vi.fn(),
    file: vi.fn(),
    commit: vi.fn(),
  },
}));

import { HobpackImport } from "./HobpackImport.tsx";
import { HobpackIssues } from "./HobpackIssues.tsx";
import { HobpackExportDialog } from "./HobpackExport.tsx";
import { packErrorText, skillFilePath, skillKey } from "./hobpack-meta.ts";
import { ApiError } from "../api.ts";

describe("分享包的包内路径", () => {
  it("按服务端的算法拼助手技能与群技能的路径", () => {
    // 服务端提交时按 `${ownerPath}/skills/${name}/${path}` 找脚本决定，前端必须一模一样
    expect(skillFilePath({ owner: "assistant:a1", name: "weekly-report" }, "scripts/fetch.py"))
      .toBe("assistants/a1/skills/weekly-report/scripts/fetch.py");
    expect(skillFilePath({ owner: "group", name: "group-style" }, "SKILL.md"))
      .toBe("group/skills/group-style/SKILL.md");
    expect(skillKey({ owner: "assistant:a1", name: "weekly-report" })).toBe("assistant:a1/weekly-report");
  });
});

describe("分享包的错误文案", () => {
  it("认识的错误码翻成人话，不认识的回落到服务端原文", () => {
    expect(packErrorText(new ApiError(415, "x", "HOBPACK_NOT_ZIP"))).toContain(".hobpack");
    expect(packErrorText(new ApiError(410, "x", "HOBPACK_EXPIRED"))).toContain("过期");
    expect(packErrorText(new ApiError(500, "服务端说的原因", "SOMETHING_ELSE"))).toBe("服务端说的原因");
    expect(packErrorText(new Error("断网了"))).toBe("断网了");
  });
});

describe("导入页", () => {
  it("默认是拖放区，并写明导入后一律停用", () => {
    const html = renderToStaticMarkup(<HobpackImport />);
    expect(html).toContain("把 .hobpack 文件拖到这里");
    expect(html).toContain("选择文件");
    expect(html).toContain("type=\"file\"");
    expect(html).toContain("导入后一律停用");
  });
});

describe("检查结果列表", () => {
  const issues: HobpackIssue[] = [
    { severity: "block", code: "scan.private-key", message: "看起来是私钥", path: "assistants/a1/skills/s/scripts/x.py", line: 12, action: "removed" },
    { severity: "warn", code: "scan.email", message: "有邮箱地址", path: "assistants/a1/profile.json", action: "review" },
    { severity: "info", code: "pack.avatar", message: "带了头像" },
  ];

  it("按严重程度分组，带上位置和处理方式", () => {
    const html = renderToStaticMarkup(<HobpackIssues issues={issues} />);
    expect(html).toContain("1 条必须处理");
    expect(html).toContain("1 条建议处理");
    expect(html).toContain("1 条说明");
    expect(html).toContain("看起来是私钥");
    expect(html).toContain("第 12 行");
    expect(html).toContain("已移除");
    expect(html).toContain("请确认");
  });

  it("导出时 block 只是强烈建议，不写成必须处理", () => {
    const html = renderToStaticMarkup(<HobpackIssues issues={issues} exportMode />);
    expect(html).toContain("1 条强烈建议处理");
    expect(html).not.toContain("必须处理");
  });

  it("没有问题就不渲染", () => {
    expect(renderToStaticMarkup(<HobpackIssues issues={[]} />)).toBe("");
  });
});

describe("导出弹窗", () => {
  it("没有要导出的对象时不渲染", () => {
    expect(renderToStaticMarkup(<HobpackExportDialog />)).toBe("");
  });
});
