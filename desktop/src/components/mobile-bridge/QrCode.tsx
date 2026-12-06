import { useMemo } from "react";
import { encode } from "uqr";

/** 静区（二维码四周的白边）按规范留 4 个模块：屏幕扫码时白边不够，相机会认不出来。 */
const QUIET_MODULES = 4;

/**
 * 把模块矩阵拼成一条 SVG path：每行里连续的黑格合成一段。
 * 一个黑格一个 `<rect>` 的 DOM 大两个数量级；每分钟换一次码，重画代价要能忽略。
 */
export function matrixToPath(data: readonly (readonly boolean[])[]): string {
  let path = "";
  data.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      let end = x + 1;
      while (end < row.length && row[end]) end += 1;
      const run = end - x;
      path += `M${x} ${y}h${run}v1h-${run}z`;
      x = end;
    }
  });
  return path;
}

/** 配对二维码。只用 `uqr` 的 `encode` 取模块矩阵，画法由这里定（白色实底 + 黑色 path）。 */
export function QrCode({ value, label }: { value: string; label?: string }) {
  const { size, data } = useMemo(
    () => encode(value, { ecc: "M", border: QUIET_MODULES }),
    [value]
  );
  return (
    <svg
      className="mb-qr-svg"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label ?? "配对二维码"}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={matrixToPath(data)} fill="#000" />
    </svg>
  );
}
