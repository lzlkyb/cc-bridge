import { describe, expect, it } from "vitest";
import {
  capLines,
  classifyLogLine,
  formatLogBytes,
  isAbnormalLine,
  lineTag,
  logLabel,
  splitLogLines,
} from "./runtimeLogs";

describe("运行日志解析", () => {
  it("识别 ui.log 的本地时间格式与级别", () => {
    expect(classifyLogLine("[2026-12-17 09:40:26.066] BLANK 界面已 60 秒没有心跳")).toBe("error");
    expect(classifyLogLine("[2026-12-17 09:40:26.066] PANIC 线程 main 在 x.rs:1:1 崩溃")).toBe("error");
    expect(classifyLogLine("[2026-12-17 09:40:26.066] ERROR [ui] boom")).toBe("error");
    expect(classifyLogLine("[2026-12-17 09:40:26.066] HIJACK 启动时检测到被写入")).toBe("warn");
    expect(classifyLogLine("[2026-12-17 09:40:26.066] INFO 普通记录")).toBe("info");
    expect(lineTag("[2026-12-17 09:40:26.066] BLANK 界已停")).toBe("BLANK");
  });

  it("识别 app.log 的 env_logger 格式与级别", () => {
    const line = "[2026-12-17T01:40:32Z INFO  cc_bridge_desktop::mobile::tunnel] [mobile] 外网入口已建立";
    expect(classifyLogLine(line)).toBe("info");
    expect(lineTag(line)).toBe("INFO");
    const warn = "[2026-12-17T01:40:32Z WARN  cc_bridge_desktop::x] 警告";
    expect(classifyLogLine(warn)).toBe("warn");
    expect(isAbnormalLine(warn)).toBe(true);
    const err = "[2026-12-17T01:40:32Z ERROR cc_bridge_desktop::x] 失败";
    expect(classifyLogLine(err)).toBe("error");
    expect(isAbnormalLine(err)).toBe(true);
  });

  it("app.log 的 ERROR/WARN 行消息里含全大写词时，不能把消息里的词当级别", () => {
    // 实测踩到：`[时间 ERROR 模块] SSH 通道中断` 曾被 ui.log 的宽松正则先吃掉，
    // 取到消息里的 `SSH` 当级别，结果 ERROR 行被降级成 info。截图里看得见。
    const line = "[2026-12-17T01:44:25Z ERROR cc_bridge_desktop::ssh_cmds] SSH 通道中断：connection reset by peer";
    expect(lineTag(line)).toBe("ERROR");
    expect(classifyLogLine(line)).toBe("error");
    expect(isAbnormalLine(line)).toBe(true);
    const warn =
      "[2026-12-17T01:44:24Z WARN  cc_bridge_desktop::mac_window::appkit] macOS main window fullscreen transition did not complete";
    expect(lineTag(warn)).toBe("WARN");
  });

  it("无法识别的行归为 other 且不算异常", () => {
    expect(classifyLogLine("纯文本续行")).toBe("other");
    expect(isAbnormalLine("纯文本续行")).toBe(false);
  });

  it("仅异常时过滤掉 info/other，保留原顺序与标签", () => {
    const content = [
      "[2026-12-17 09:40:26.066] INFO 正常一行",
      "[2026-12-17 09:40:26.066] BLANK 白屏",
      "[2026-12-17 09:40:27.000] HIJACK 被写入",
    ].join("\n");
    const all = splitLogLines(content, false);
    expect(all.map(l => l.level)).toEqual(["info", "error", "warn"]);
    const only = splitLogLines(content, true);
    expect(only.map(l => l.tag)).toEqual(["BLANK", "HIJACK"]);
    expect(only.every(l => l.abnormal)).toBe(true);
  });

  it("末尾空行不制造空记录，空内容返回空数组", () => {
    expect(splitLogLines("", false)).toEqual([]);
    expect(splitLogLines("a\n", false)).toHaveLength(1);
    expect(splitLogLines("a\r\nb\r\n", false).map(l => l.text)).toEqual(["a", "b"]);
  });

  it("超出上限时保留最近的尾部并说明省略了多少行", () => {
    const lines = Array.from({ length: 5 }, (_, i) => ({ text: `L${i}`, level: "info" as const, abnormal: false, tag: "INFO" }));
    const { lines: kept, omitted } = capLines(lines, 3);
    expect(omitted).toBe(2);
    expect(kept.map(l => l.text)).toEqual(["L2", "L3", "L4"]);
  });

  it("文件大小与展示名", () => {
    expect(formatLogBytes(0)).toBe("0 B");
    expect(formatLogBytes(2048)).toBe("2.0 KB");
    expect(formatLogBytes(3 * 1024 * 1024)).toBe("3.00 MB");
    expect(logLabel("ui.log")).toBe("界面异常");
    expect(logLabel("unknown.log")).toBe("unknown.log");
  });
});
