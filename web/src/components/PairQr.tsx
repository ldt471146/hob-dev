// 配对二维码：uqr 只算黑白矩阵，SVG 由这里拼（不引图片、不用 canvas）。
import { useMemo } from "react";
import { encode } from "uqr";
import { t } from "../../../shared/i18n.ts";

/** 二维码：uqr 算出黑白矩阵，这里画成一个 SVG path（不引图片、不依赖 canvas）。 */
export function PairQr({ text, size = 208 }: { text: string; size?: number }) {
  const matrix = useMemo(() => {
    try {
      return encode(text, { ecc: "M", border: 2 });
    } catch {
      return null;
    }
  }, [text]);
  if (!matrix) return null;
  const d = matrix.data
    .flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : "")))
    .join("");
  return (
    <svg className="pair-qr" viewBox={`0 0 ${matrix.size} ${matrix.size}`} width={size} height={size} role="img" aria-label={t("配对二维码")} shapeRendering="crispEdges">
      <rect width={matrix.size} height={matrix.size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
