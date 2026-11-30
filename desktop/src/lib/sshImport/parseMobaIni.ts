import { connectionOf, parseIni, toPort, validate } from "./common";
import type { ImportFile, ParseContext, ParsedHost } from "./types";

const ORIGIN = "MobaXterm";

/**
 * MobaXterm 会话（`MobaXterm.ini` 的 `[Bookmarks]` 段）解析。
 *
 * 每条会话是一行 `序号=段0%段1%…`，共 63 段。位置经本机 24.2 的导出实测确认：
 * **`[1]`=主机、`[2]`=端口、`[3]`=用户名**，`[0]` 是内部类型标记不是名字。
 *
 * ⚠️ 这与网上流传的「1-based：[1]host」写法看起来一致、实则不同——那些实现
 * 把段列表当 1-based 索引，落到 0-based 数组里就是 [1]/[2]/[3]。按 0-based
 * 写 [2]/[3]/[4] 会整体错位一格，导出的主机全都变成端口号。
 */
export function parseMobaIni(file: ImportFile, ctx: ParseContext): ParsedHost[] {
  if (file.error) return [];

  const sections = parseIni(file.content);
  const bookmarks = sections.find(section => section.name.toLowerCase() === "bookmarks");
  if (!bookmarks) return [];

  // 密码单独存在 [Passwords] 里，键形如 `user@host` 或 `ssh22:user@host`
  const passwordKeys = new Set(
    Object.keys(
      sections.find(section => section.name.toLowerCase() === "passwords")?.entries ?? {},
    ),
  );

  return Object.keys(bookmarks.entries)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    .flatMap(index => {
      const parts = bookmarks.entries[index].split("%");
      const offset = markerOffset(parts);
      const host = (parts[offset] ?? "").trim();
      if (!host) return [];

      const port = toPort(parts[offset + 1]);
      const username = (parts[offset + 2] ?? "").trim() || ctx.username;
      const hasSaved = passwordKeys.has(`${username}@${host}`.toLowerCase()) ||
        passwordKeys.has(`ssh22:${username}@${host}`.toLowerCase());

      return [
        {
          connection: connectionOf({ name: `${username}@${host}`, host, port, username }),
          jump: "",
          group: "",
          issue:
            validate(host, username, port) ??
            (hasSaved ? "保存的密码需要主密码解锁，暂不支持导入，请手动填写" : undefined),
          origin: ORIGIN,
        },
      ];
    });
}

/**
 * bookmark 值开头有若干段内部类型标记，版本间段数不同。
 *
 * 实测 24.2 的导出是 `#109#0%host%port%user%…`（标记 1 段），另有版本写作
 * `1%0%#109#0%host%port%user%…`（标记 2 段）。这里不硬记偏移，而是先找到
 * `#109#0` 形态的标记再取它后面三段——**偏移错一格，导出的主机就会变成端口号**，
 * 而这种错在界面上看起来只是「地址填错了」，极难自查。
 */
function markerOffset(parts: string[]): number {
  for (let index = 0; index < Math.min(3, parts.length); index++) {
    if (/^#\d+#\d+$/.test((parts[index] ?? "").trim())) return index + 1;
  }
  return 1;
}
