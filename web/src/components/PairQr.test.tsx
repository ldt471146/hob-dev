// 配对二维码：矩阵由 uqr 算，SVG 由组件拼。这里核对拼出来的模块数和 uqr 的矩阵一致，
// 免得画错行/画反色（App 扫不出来，但页面看着「有二维码」）。
import { renderToStaticMarkup } from "react-dom/server";
import { encode } from "uqr";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import "../i18n/en/index.ts";
import { PairQr } from "./PairQr.tsx";

afterEach(() => setLocale("zh-CN"));

const URI = "hob://connect?url=https%3A%2F%2Fhob.example.com&code=426913";

describe("PairQr", () => {
  it("画出和 uqr 矩阵一致的方块：每个黑格一个 path 段，白格不画", () => {
    const matrix = encode(URI, { ecc: "M", border: 2 });
    const black = matrix.data.flat().filter(Boolean).length;
    const html = renderToStaticMarkup(<PairQr text={URI} />);
    expect(html).toContain(`viewBox="0 0 ${matrix.size} ${matrix.size}"`);
    expect(html).toContain('fill="#fff"');
    const d = /<path d="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(d.split("M").length - 1).toBe(black);
    expect(html).toContain('aria-label="配对二维码"');
  });

  it("内容不同二维码不同；码变了图就变", () => {
    const a = renderToStaticMarkup(<PairQr text={URI} />);
    const b = renderToStaticMarkup(<PairQr text={URI.replace("426913", "426914")} />);
    expect(a).not.toBe(b);
  });

  it("英文界面下 aria-label 走英文词条", () => {
    setLocale("en");
    expect(renderToStaticMarkup(<PairQr text={URI} />)).toContain('aria-label="Pairing QR code"');
  });
});
