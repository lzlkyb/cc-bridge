/**
 * 手动选文件时按扩展名与已解码的原生标记选择解析器。
 *
 * 原生 XML/点号键 JSON 先分流，防止加密字段进入通用 JSON 的明文回退。
 */
export function guessSourceId(fileName: string, content = ""): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".sessions")) return "windterm";
  if (lower === "sshconfig" || lower.endsWith(".sshconfig")) return "termius";
  if (lower.endsWith(".xml")) return /<Connections(?:\s|>)/i.test(content) || lower === "confcons.xml" ? "mremoteng" : "securecrt";
  if (lower.endsWith(".json") && /"session\.[^"]+"\s*:/.test(content)) return "windterm";
  if (lower.endsWith(".reg")) return "putty";
  if (lower.endsWith(".xsh")) return "xshell";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "tabby";
  if (lower.endsWith(".ini")) return "ini";
  // .csv / .txt / 无扩展名：按 CSV 清单处理
  return "csv";
}
