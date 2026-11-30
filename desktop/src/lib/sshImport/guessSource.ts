/**
 * 手动选文件时按扩展名猜该用哪个解析器。
 *
 * 猜不准也没关系：`json` / `ini` 这两个入口本身就是「先严格后宽容」的
 * 组合解析器，猜错最多是多试一次，不会导不出来。
 */
export function guessSourceId(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".reg")) return "putty";
  if (lower.endsWith(".xsh")) return "xshell";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "tabby";
  if (lower.endsWith(".ini")) return "ini";
  // .csv / .txt / 无扩展名：按 CSV 清单处理
  return "csv";
}
