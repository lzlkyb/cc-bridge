/**
 * 命令拼接纯函数单元测试（④P2-9）。
 * 覆盖 lib/utils.ts 中"拼错一个字符就连不上"的高风险区：
 * buildDisplayHost / buildBaseCommand / buildConnectCommand / buildHealthCheck /
 * buildTokenSedCommand / buildPermissionGrantCommand。
 * 运行：npm run test（vitest run，仅开发期执行，不进产物）。
 */
import { describe, it, expect } from "vitest";
import type { SshFileEntry } from "./types";
import { canReadEntry, compareVersion, globMatch, isEditableTarget, isLoopbackHost, shouldShowOnboarding, unreadEntryTitle } from "./utils";

describe("compareVersion", () => {
  it("按段比较，并兼容策略端允许的 v 前缀", () => {
    expect(compareVersion("3.5.0", "3.4.9")).toBeGreaterThan(0);
    expect(compareVersion("v3.5.0", "3.5.0")).toBe(0);
    expect(compareVersion("3.5.0", "v3.6.0")).toBeLessThan(0);
    expect(compareVersion(" 3.5.1 ", "3.5.0")).toBeGreaterThan(0);
  });
});

describe("isLoopbackHost", () => {
  it("回环写法都算，0.0.0.0 与网卡地址不算", () => {
    for (const h of ["127.0.0.1", "127.1.2.3", "::1", "[::1]", "localhost", " LOCALHOST "]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "10.0.7.191", "", undefined, "127.0.0.1.evil"]) expect(isLoopbackHost(h)).toBe(false);
  });
});
import {
  buildDisplayHost,
  escapeDoubleQuoted,
  buildBaseCommand,
  buildConnectCommand,
  buildHealthCheck,
  buildIpSedCommand,
  buildMultiDeviceCommand,
  buildTokenSedCommand,
  buildPermissionGrantCommand,
  formatUptime,
  fmtTokens,
  shortDateKey,
} from "./utils";
import type { StatusResponse } from "./types";

/** 构造最小 StatusResponse（只有 host 参与被测逻辑，其余字段给安全默认值）。 */
function statusWithHost(host: string): StatusResponse {
  return { host } as unknown as StatusResponse;
}

describe("buildDisplayHost", () => {
  it("监听 0.0.0.0 时使用用户选中的 IP", () => {
    expect(buildDisplayHost(statusWithHost("0.0.0.0"), "192.168.1.5")).toBe("192.168.1.5");
  });

  it("监听 0.0.0.0 且未选中 IP 时回退 127.0.0.1", () => {
    expect(buildDisplayHost(statusWithHost("0.0.0.0"), "")).toBe("127.0.0.1");
  });

  it("监听具体地址时直接用配置的 host（忽略选中 IP）", () => {
    expect(buildDisplayHost(statusWithHost("10.0.0.8"), "192.168.1.5")).toBe("10.0.0.8");
  });

  it("status 未加载时返回空字符串", () => {
    expect(buildDisplayHost(undefined, "192.168.1.5")).toBe("");
  });
});

describe("buildBaseCommand", () => {
  it("默认 http transport：URL 以 /mcp 结尾且 Bearer 头完整", () => {
    const cmd = buildBaseCommand("192.168.1.5", 8848, "tok123");
    expect(cmd).toBe(
      'claude mcp add --transport http cc-bridge http://192.168.1.5:8848/mcp --header "Authorization: Bearer tok123"',
    );
  });

  it("sse transport：URL 以 /mcp/sse 结尾", () => {
    const cmd = buildBaseCommand("192.168.1.5", 8848, "tok123", "sse");
    expect(cmd).toContain("--transport sse");
    expect(cmd).toContain("http://192.168.1.5:8848/mcp/sse ");
  });

  it("Authorization 头保留双引号包裹（含空格不拆参）", () => {
    const cmd = buildBaseCommand("h", 1, "t");
    expect(cmd).toMatch(/--header "Authorization: Bearer t"$/);
  });
});

describe("buildConnectCommand", () => {
  const base = buildBaseCommand("127.0.0.1", 8848, "abc");

  it("user 作用域插入 --scope user", () => {
    const cmd = buildConnectCommand(base, "user");
    expect(cmd.startsWith("claude mcp add --scope user --transport http")).toBe(true);
  });

  it("project 作用域显式插入 --scope project（2026-07-13 修复回归）", () => {
    const cmd = buildConnectCommand(base, "project");
    expect(cmd.startsWith("claude mcp add --scope project --transport http")).toBe(true);
    // 不带 --scope 时 CLI 默认 local scope，与 UI 宣称的 .mcp.json 不一致——必须显式
    expect(cmd).toContain("--scope project");
  });

  it("只替换命令前缀，不影响 URL 与 token 部分", () => {
    const cmd = buildConnectCommand(base, "user");
    expect(cmd).toContain("http://127.0.0.1:8848/mcp");
    expect(cmd).toContain("Bearer abc");
  });
});

describe("buildHealthCheck", () => {
  it("拼出 curl 健康检查命令", () => {
    expect(buildHealthCheck("192.168.1.5", 8848)).toBe("curl http://192.168.1.5:8848/health");
  });

  it("tls 开启时切 https 并加 -k（自签证书）", () => {
    expect(buildHealthCheck("192.168.1.5", 8848, true)).toBe(
      "curl -k https://192.168.1.5:8848/health",
    );
  });
});

describe("buildIpSedCommand", () => {
  it("http 模式：匹配段兼容 http/https 旧值，替换目标为 http", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "")).toBe(
      "sed -i.bak 's#https\\?://[0-9.]*:7823/mcp#http://10.0.0.8:7823/mcp#g' ~/.claude.json && rm -f ~/.claude.json.bak",
    );
  });

  it("tls 模式：替换目标切 https", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "", true)).toBe(
      "sed -i.bak 's#https\\?://[0-9.]*:7823/mcp#https://10.0.0.8:7823/mcp#g' ~/.claude.json && rm -f ~/.claude.json.bak",
    );
  });

  it("project 作用域：配置文件指 .mcp.json，带项目路径时拼 cd 前缀", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "project", "/home/u/app")).toBe(
      "cd \"/home/u/app\" && sed -i.bak 's#https\\?://[0-9.]*:7823/mcp#http://10.0.0.8:7823/mcp#g' .mcp.json && rm -f .mcp.json.bak",
    );
  });

  it("selectedIp 为空返回空串（不生成半截命令）", () => {
    expect(buildIpSedCommand("", 7823, "user", "")).toBe("");
  });

  // 回归（审查 P2）：BSD/macOS 的 sed -i 必须带备份后缀，否则命令直接失败。
  it("原地编辑用 -i.bak + rm -f（GNU/BSD 通吃）", () => {
    const cmd = buildIpSedCommand("10.0.0.8", 7823, "user", "");
    expect(cmd).toContain("sed -i.bak '");
    expect(cmd.endsWith("~/.claude.json && rm -f ~/.claude.json.bak")).toBe(true);
  });

  // 回归（审查 P2）：路径含引号 / $() / 反引号时必须在双引号内转义，否则被截断或命令替换。
  it("项目路径在 cd 双引号内转义", () => {
    const cmd = buildIpSedCommand("10.0.0.8", 7823, "project", '/tmp/a "b" $(whoami) `id`');
    expect(cmd.startsWith('cd "/tmp/a \\"b\\" \\$(whoami) \\`id\\`" && ')).toBe(true);
  });
});

describe("buildMultiDeviceCommand", () => {
  it("条目级 remove+add：条目名带 deviceId、固定 user 级、token 内联", () => {
    expect(buildMultiDeviceCommand("10.0.0.8", 7823, "tok", "http", false, "a3f2")).toBe(
      'claude mcp remove cc-bridge-a3f2 2>/dev/null\nclaude mcp add cc-bridge-a3f2 -s user --transport http --header "Authorization: Bearer tok" http://10.0.0.8:7823/mcp',
    );
  });

  it("sse + tls：URL 后缀与 --transport 跟随，scheme 切 https", () => {
    const cmd = buildMultiDeviceCommand("10.0.0.8", 7823, "tok", "sse", true, "b7c1");
    expect(cmd).toContain("--transport sse");
    expect(cmd).toContain("https://10.0.0.8:7823/mcp/sse");
  });

  it("deviceId 为空返回空串（宁可空也不出坏命令）", () => {
    expect(buildMultiDeviceCommand("10.0.0.8", 7823, "tok", "http", false, "")).toBe("");
  });
});

describe("buildIpSedCommand · 多设备 scoped（批3-2）", () => {
  it("codex：地址范围锚定 TOML 段头，只替换本条目块（与 Rust build_scoped_sed_command 逐字一致）", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "", false, "codex", "a3f2")).toBe(
      "sed -i.bak '/^\\[mcp_servers\\.cc-bridge-a3f2\\]/,/^\\[/ s#https\\?://[0-9.]*:7823/mcp#http://10.0.0.8:7823/mcp#g' ~/.codex/config.toml && rm -f ~/.codex/config.toml.bak",
    );
  });

  it("workbuddy：地址范围锚定 JSON 条目键到条目闭合花括号", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "", true, "workbuddy", "b7c1")).toBe(
      "sed -i.bak '/\"cc-bridge-b7c1\": {/,/^ *}/ s#https\\?://[0-9.]*:7823/mcp#https://10.0.0.8:7823/mcp#g' ~/.workbuddy/mcp.json && rm -f ~/.workbuddy/mcp.json.bak",
    );
  });

  // 🔴 回归（审查 B3）：反斜杠花括号在 BRE 是区间量词开头，GNU sed 直接报 Unmatched，
  // 曾让「多设备 + WorkBuddy」的 IP 修复命令 100% 失败。
  it("workbuddy 范围里不得出现非法的反斜杠花括号", () => {
    const cmd = buildIpSedCommand("10.0.0.8", 7823, "user", "", true, "workbuddy", "b7c1");
    expect(cmd).not.toContain("\\{");
  });

  // 🔴 回归（审查 P2）：结束锚不能依赖可选的 Authorization 行——
  // 条目缺 headers 时范围会一路作用到文件末尾，把其它设备的条目一起改写。
  it("workbuddy 结束锚不依赖 Authorization 行", () => {
    const cmd = buildIpSedCommand("10.0.0.8", 7823, "user", "", true, "workbuddy", "b7c1");
    expect(cmd).not.toContain('"Authorization"');
  });

  it("claude-code 不走 scoped（它有条目级 CLI）：传 deviceId 也维持全局 sed", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "", false, "claude-code", "a3f2")).toBe(
      "sed -i.bak 's#https\\?://[0-9.]*:7823/mcp#http://10.0.0.8:7823/mcp#g' ~/.claude.json && rm -f ~/.claude.json.bak",
    );
  });

  it("deviceId 为空时 codex/workbuddy 维持全局 sed（兼容性契约）", () => {
    expect(buildIpSedCommand("10.0.0.8", 7823, "user", "", false, "codex")).toBe(
      "sed -i.bak 's#https\\?://[0-9.]*:7823/mcp#http://10.0.0.8:7823/mcp#g' ~/.codex/config.toml && rm -f ~/.codex/config.toml.bak",
    );
  });
});

describe("buildTokenSedCommand", () => {
  it("oldToken 或 token 为空时返回空串（不生成半截命令）", () => {
    expect(buildTokenSedCommand("", "new", "user", "")).toBe("");
    expect(buildTokenSedCommand("old", "", "user", "")).toBe("");
  });

  it("user 作用域：目标 ~/.claude.json 且无 cd 前缀", () => {
    const cmd = buildTokenSedCommand("old", "new", "user", "");
    expect(cmd).toBe(
      "sed -i.bak 's#Bearer old#Bearer new#g' ~/.claude.json && rm -f ~/.claude.json.bak",
    );
  });

  it("project 作用域 + 项目路径：cd 加双引号（含空格路径不拆参，反斜杠不翻倍）", () => {
    const cmd = buildTokenSedCommand("old", "new", "project", "C:\\My Project\\app");
    // 双引号内 `\M` 本来就是字面反斜杠 + M，无需转义；翻倍反而让用户看到的路径
    // 跟资源管理器里复制的不一致（转义只针对 `\` `"` `` ` `` `$` 四种组合）。
    expect(cmd.startsWith('cd "C:\\My Project\\app" && ')).toBe(true);
    expect(cmd).toContain(".mcp.json");
    expect(cmd).not.toContain("~/.claude.json");
  });

  it("project 作用域但路径为空/空白：不加 cd 前缀", () => {
    const cmd = buildTokenSedCommand("old", "new", "project", "   ");
    expect(cmd.startsWith("sed -i")).toBe(true);
  });

  it("路径首尾空白被 trim 后再包引号", () => {
    const cmd = buildTokenSedCommand("old", "new", "project", "  /srv/app  ");
    expect(cmd.startsWith('cd "/srv/app" && ')).toBe(true);
  });
});

describe("escapeDoubleQuoted", () => {
  it("只转义双引号内真正有意义的字符", () => {
    expect(escapeDoubleQuoted('a"b')).toBe('a\\"b');
    expect(escapeDoubleQuoted("a$b")).toBe("a\\$b");
    expect(escapeDoubleQuoted("a`b")).toBe("a\\`b");
    // `\b` 不是双引号内的特殊序列 → 原样保留（只有 `\` `"` `` ` `` `$` 才翻倍）
    expect(escapeDoubleQuoted("a\\b")).toBe("a\\b");
  });

  /// 反斜杠只在其后跟 `\ " ` $` 或位于末尾时翻倍——普通 Windows 路径保持原样，
  /// 否则用户看到的 `C:\\My Project` 与资源管理器里复制的对不上，排查时容易误判。
  it("普通 Windows 路径不翻倍反斜杠", () => {
    expect(escapeDoubleQuoted("C:\\My Project\\app")).toBe("C:\\My Project\\app");
    expect(escapeDoubleQuoted("D:\\proj\\")).toBe("D:\\proj\\\\");
  });
});

describe("buildPermissionGrantCommand", () => {
  it("user 作用域：目标 ~/.claude/settings.json 且无 cd 前缀", () => {
    const cmd = buildPermissionGrantCommand("user", "", false);
    expect(cmd.startsWith("python3 -c")).toBe(true);
    expect(cmd).toContain("~/.claude/settings.json");
  });

  it("project 作用域：目标 .claude/settings.local.json 且 cd 路径加双引号", () => {
    const cmd = buildPermissionGrantCommand("project", "C:\\My Project\\app", false);
    expect(cmd.startsWith('cd "C:\\My Project\\app" && python3 -c')).toBe(true);
    expect(cmd).toContain(".claude/settings.local.json");
    expect(cmd).not.toContain("~/.claude/settings.json");
  });

  it("不含命令执行工具时：逐条列出 17 个文件/列表/图片/直传类工具，且不含 run_command", () => {
    const cmd = buildPermissionGrantCommand("user", "", false);
    expect(cmd).toContain("'read_files'");
    expect(cmd).toContain("'search_files'");
    expect(cmd).toContain("'notebook_edit'");
    expect(cmd).toContain("'view_image'");
    expect(cmd).not.toContain("run_command");
    expect(cmd).not.toContain("mcp__cc-bridge__*");
    // 17 个工具一个不少
    const toolCount = (cmd.match(/'[a-z_]+'/g) ?? []).filter((t) =>
      /^'(list_allowed_roots|list_directory|read_files|write_files|edit_files|create_directory|remove_directory|delete_files|move_files|copy_files|search_files|batch|notebook_edit|analyze_file|view_image|prepare_upload|prepare_download)'$/.test(
        t,
      ),
    ).length;
    expect(toolCount).toBe(17);
  });

  it("含命令执行工具时：改用 mcp__cc-bridge__* 通配符单条规则", () => {
    const cmd = buildPermissionGrantCommand("user", "", true);
    expect(cmd).toContain("mcp__cc-bridge__*");
    expect(cmd).not.toContain("'read_files'");
  });

  it("始终写入 enableAllProjectMcpServers 与 enabledMcpjsonServers", () => {
    const cmd = buildPermissionGrantCommand("user", "", true);
    expect(cmd).toContain("d['enableAllProjectMcpServers'] = True");
    expect(cmd).toContain("'cc-bridge' not in servers");
  });

  it("读写都显式声明 UTF-8：不写字面编码时 Python 用 locale，en-US Windows（cp1252）遇到中文直接抛 UnicodeEncodeError", () => {
    const cmd = buildPermissionGrantCommand("user", "", false);
    // 读用 utf-8-sig：用户可能用编辑器存出带 BOM 的文件，utf-8 会因 BOM 解析失败。
    expect(cmd).toContain("encoding='utf-8-sig'");
    expect(cmd).toContain("'w', encoding='utf-8'");
    // 写成功之后才 print 中文：stdout 编码装不下（LC_ALL=C 的远端 / cp1252）会抛
    // UnicodeEncodeError，用户看到报错但文件其实已写好。errors='replace' 让它降级成问号。
    expect(cmd).toContain("sys.stdout.reconfigure(errors='replace')");
  });
});

describe("formatUptime（中文时长）", () => {
  it("不足一分钟给到秒（刚启动时能看到跳）", () => {
    expect(formatUptime(0)).toBe("0秒");
    expect(formatUptime(45)).toBe("45秒");
  });

  it("分钟级给「X分Y秒」", () => {
    expect(formatUptime(60)).toBe("1分0秒");
    expect(formatUptime(125)).toBe("2分5秒");
  });

  it("小时级只给两级：「X小时Y分」，不再带秒", () => {
    expect(formatUptime(3600)).toBe("1小时0分");
    expect(formatUptime(3600 + 22 * 60 + 13)).toBe("1小时22分");
  });

  it("超过一天进位到「X天Y小时」", () => {
    expect(formatUptime(86400)).toBe("1天0小时");
    expect(formatUptime(3 * 86400 + 14 * 3600 + 59 * 60)).toBe("3天14小时");
  });

  it("负数与小数不产生怪值", () => {
    expect(formatUptime(-5)).toBe("0秒");
    expect(formatUptime(45.9)).toBe("45秒");
  });
});

describe("fmtTokens（估算用量格式化）", () => {
  it("万以下给千分位原值", () => {
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(9999)).toBe("9,999");
  });

  it("万级保留 1 位小数并去尾随 0", () => {
    expect(fmtTokens(842000)).toBe("84.2万");
    expect(fmtTokens(10000)).toBe("1万");
    expect(fmtTokens(100500)).toBe("10.1万");
  });

  it("百万级不再带小数（避免数字过长的视觉噪声）", () => {
    expect(fmtTokens(1234500)).toBe("123万");
  });
});

describe("shortDateKey（日期键短标签）", () => {
  it("去前导零转斜杠格式", () => {
    expect(shortDateKey("2026-09-27")).toBe("9/27");
    expect(shortDateKey("2026-12-05")).toBe("12/5");
  });

  it("非法输入原样返回（容错不抛错）", () => {
    expect(shortDateKey("今天")).toBe("今天");
    expect(shortDateKey("")).toBe("");
  });
});

/* ─── globMatch（白名单排除规则，与 Rust path.rs 同语义）─── */


describe("globMatch 排除规则匹配", () => {
  it("** 跨层（含零层）", () => {
    expect(globMatch("src/**/x.ts", "src/x.ts")).toBe(true);
    expect(globMatch("src/**/x.ts", "src/a/b/x.ts")).toBe(true);
    expect(globMatch("build/**", "build")).toBe(true);
    expect(globMatch("build/**", "build/a/b/c.obj")).toBe(true);
    expect(globMatch("build/**", "builder/a")).toBe(false);
  });

  it("* 不跨层、? 单字符", () => {
    expect(globMatch("logs/*.log", "logs/app.log")).toBe(true);
    expect(globMatch("logs/*.log", "logs/sub/app.log")).toBe(false);
    expect(globMatch("file?.txt", "file1.txt")).toBe(true);
    expect(globMatch("file?.txt", "file10.txt")).toBe(false);
  });

  it("不含 / 的模式按段名匹配任意层", () => {
    expect(globMatch("*.key", "api.key")).toBe(true);
    expect(globMatch("*.key", "secrets/api.key")).toBe(true);
    expect(globMatch("*.key", "secrets/api.key.bak")).toBe(false);
    expect(globMatch("node_modules", "a/node_modules/b.js")).toBe(true);
    expect(globMatch(".env*", "config/.env.production")).toBe(true);
  });

  it("分隔符等价与大小写不敏感（Windows）", () => {
    expect(globMatch("src/**/x.ts", "src\\a\\x.ts")).toBe(true);
    expect(globMatch("*.KEY", "secrets.Api.key")).toBe(true);
    expect(globMatch("Build/**", "BUILD/a/b")).toBe(true);
  });
});

describe("isEditableTarget（快捷键守卫）", () => {
  /** 构造带 tagName/isContentEditable 的最小 EventTarget 替身（node 环境无 DOM）。 */
  const fake = (tagName: string, isContentEditable = false) =>
    ({ tagName, isContentEditable }) as unknown as EventTarget;

  it("表单控件算可编辑", () => {
    expect(isEditableTarget(fake("INPUT"))).toBe(true);
    expect(isEditableTarget(fake("TEXTAREA"))).toBe(true);
    expect(isEditableTarget(fake("SELECT"))).toBe(true);
  });

  it("contentEditable 算可编辑", () => {
    expect(isEditableTarget(fake("DIV", true))).toBe(true);
  });

  it("普通元素与非 Node 目标不算可编辑", () => {
    expect(isEditableTarget(fake("BODY"))).toBe(false);
    expect(isEditableTarget(fake("BUTTON"))).toBe(false);
    expect(isEditableTarget(fake("svg"))).toBe(false);
    expect(isEditableTarget({} as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("canReadEntry（「你不可读」预标判定）", () => {
  // 真实事故机上的身份：lizuliang uid 1004，主组 1006，附加组 1002/1003
  const viewer = { uid: 1004, gid: 1006, groups: [1006, 1002, 1003] };
  const f = (o: Partial<SshFileEntry>) => ({
    isDir: false,
    isSymlink: false,
    ...o,
  });

  it("缺身份 / 目录 / 软链 / 缺 mode 一律不预标（宁漏不误）", () => {
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: 0o600 }), null)).toBe(true);
    expect(canReadEntry(f({ isDir: true, uid: 1001, gid: 1001, mode: 0o700 }), viewer)).toBe(true);
    expect(canReadEntry(f({ isSymlink: true, uid: 1001, gid: 1001, mode: 0o777 }), viewer)).toBe(true);
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: null }), viewer)).toBe(true);
    expect(canReadEntry(f({}), viewer)).toBe(true);
  });

  it("属主是自己：只看属主位（不会回退到 other 位）", () => {
    expect(canReadEntry(f({ uid: 1004, gid: 9, mode: 0o600 }), viewer)).toBe(true);
    expect(canReadEntry(f({ uid: 1004, gid: 9, mode: 0o200 }), viewer)).toBe(false); // 只写
    // POSIX 语义：命中属主类就只有属主位生效，**不会**回退到 others——
    // 一个归自己、权限 0004 的文件，自己也读不了（内核按类判，不累加）。
    expect(canReadEntry(f({ uid: 1004, gid: 9, mode: 0o004 }), viewer)).toBe(false);
  });

  it("属组命中（主组或附加组）：只看属组位", () => {
    expect(canReadEntry(f({ uid: 1001, gid: 1002, mode: 0o040 }), viewer)).toBe(true); // 附加组
    expect(canReadEntry(f({ uid: 1001, gid: 1006, mode: 0o040 }), viewer)).toBe(true); // 主组
    expect(canReadEntry(f({ uid: 1001, gid: 1002, mode: 0o000 }), viewer)).toBe(false);
    expect(canReadEntry(f({ uid: 1001, gid: 1002, mode: 0o600 }), viewer)).toBe(false); // 属组位 0
  });

  it("都不命中：只看 other 位（真实事故：claude-svc 0600 ⇒ 不可读）", () => {
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: 0o600 }), viewer)).toBe(false);
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: 0o604 }), viewer)).toBe(true);
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: 0o644 }), viewer)).toBe(true);
  });

  it("归属缺一半：不猜，放行", () => {
    expect(canReadEntry(f({ uid: 1001, gid: null, mode: 0o600 }), viewer)).toBe(true);
    expect(canReadEntry(f({ uid: null, gid: 1001, mode: 0o600 }), viewer)).toBe(true);
  });

  it("mode 带类型位也照判（服务端剥过，前端再掩一次防回归）", () => {
    expect(canReadEntry(f({ uid: 1001, gid: 1001, mode: 0o100600 }), viewer)).toBe(false);
  });
});

describe("unreadEntryTitle", () => {
  const viewer = { uid: 1004, gid: 1006, groups: [1006, 1002] };

  it("带出属主/属组/权限与自己的身份", () => {
    const t = unreadEntryTitle(
      { uid: 1001, gid: 1002, mode: 0o600 } as SshFileEntry,
      viewer,
    );
    expect(t).toContain("uid 1001");
    expect(t).toContain("gid 1002");
    expect(t).toContain("0600");
    expect(t).toContain("uid 1004");
    expect(t).toContain("1006/1002");
    expect(t).toContain("放权");
  });

  it("权限位补零到四位八进制（040 => 0040）", () => {
    const t = unreadEntryTitle({ uid: 1, gid: 2, mode: 0o40 } as SshFileEntry, viewer);
    expect(t).toContain("权限 0040");
  });
});

/**
 * 首次使用引导的判定（v3.5.1 回归：WebView2 profile 换了目录 ⇒ localStorage 标记丢失 ⇒
 * 老用户被当成新装的重新引导一遍）。这里锁住两条：标记只是必要条件之一，配置里有目录
 * 的人一律不弹。
 */
describe("shouldShowOnboarding", () => {
  it("标记未完成但已配过目录 → 不弹（老用户升级的场景）", () => {
    expect(shouldShowOnboarding(false, ["D:/proj"])).toBe(false);
  });

  it("标记未完成且目录为空 → 弹（真新装）", () => {
    expect(shouldShowOnboarding(false, [])).toBe(true);
    expect(shouldShowOnboarding(false, undefined)).toBe(true);
  });

  it("标记已完成 → 无论目录如何都不弹", () => {
    expect(shouldShowOnboarding(true, [])).toBe(false);
    expect(shouldShowOnboarding(true, ["D:/proj"])).toBe(false);
  });
});
