import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModelsErrorNotice } from "./ModelsErrorNotice.tsx";

describe("模型服务警示条", () => {
  it("有错误时显示原因和处理办法，不吞掉服务商", () => {
    const html = renderToStaticMarkup(
      <ModelsErrorNotice error="模型服务读取失败（服务商「DeepSeek」）：凭据读不出来" />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("DeepSeek");
    expect(html).toContain("凭据读不出来");
    expect(html).toContain("修好服务商设置后刷新页面即可。");
  });

  it("没有错误时不渲染", () => {
    expect(renderToStaticMarkup(<ModelsErrorNotice />)).toBe("");
  });
});
