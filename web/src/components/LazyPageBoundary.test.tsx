import { lazy } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LazyPageBoundary } from "./LazyPageBoundary.tsx";

const PendingPage = lazy(() => new Promise<{ default: () => null }>(() => {}));

describe("LazyPageBoundary", () => {
  it("shows a visible status while a page chunk is loading", () => {
    const html = renderToStaticMarkup(<LazyPageBoundary><PendingPage /></LazyPageBoundary>);
    expect(html).toContain('role="status"');
    expect(html).toContain("正在加载…");
  });
});
