import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";
import type { TermTabMeta } from "./terminalTabMeta";
import { terminalSessionName, terminalSessionOrdinal } from "./terminalWorkspace";

/** 标签、分屏标题栏与侧栏会话列表共用的显示内容。 */
export interface TerminalTabView {
  /** 主文字前面的服务器名；null = 主文字已经是服务器名，或者用户自己起了名字。 */
  server: string | null;
  /** 主文字：用户起的名字 > 程序上报的标题 > 当前目录 > 服务器名。 */
  main: string;
  /** 只在有别的会话显示得一模一样时才给序号。 */
  seq: number | null;
}

type MetaBySession = Readonly<Record<string, TermTabMeta>>;

const shortHost = (host: string) => host.split(".")[0].toLowerCase();

/**
 * 程序上报的标题；登录 shell 自己报的 `用户@主机: 目录` 不算（目录已经单独拿到了）。
 *
 * 🔴 只在主机名与登录的那台一致时才省略。用户在终端里再 ssh 到别的机器时，标题会变成
 * `root@db01: /data`，这是标签上唯一能看出「已经不在原来那台了」的地方，必须原样留着。
 */
export function programTitle(meta: TermTabMeta | undefined): string | null {
  if (!meta?.title) return null;
  const host = /^[^\s@]+@([^\s:]+)(?::.*)?$/.exec(meta.title)?.[1];
  const loginShell = host && meta.host && meta.cwd && shortHost(host) === shortHost(meta.host);
  return loginShell ? null : meta.title;
}

/** 目录的最后一层；在家目录或根目录时为 null——刚登录就在那里，区分不出标签。 */
function folderName(cwd: string | null | undefined, username: string): string | null {
  if (!cwd || cwd === "/root" || cwd === `/home/${username}`) return null;
  return cwd.split("/").filter(Boolean).pop() ?? null;
}

function tabText(session: SshSessionRef, metaBySession: MetaBySession) {
  const name = terminalSessionName(session);
  if (session.label) return { server: null, main: name };
  const meta = metaBySession[session.sessionId];
  const main = programTitle(meta) ?? folderName(meta?.cwd, session.conn.username) ?? name;
  return { server: main === name ? null : name, main };
}

export function terminalTabView(sessions: SshSessionRef[], metaBySession: MetaBySession, session: SshSessionRef): TerminalTabView {
  const text = tabText(session, metaBySession);
  const repeated = sessions.some((other) => {
    if (other.tabId === session.tabId) return false;
    const o = tabText(other, metaBySession);
    return o.main === text.main && o.server === text.server;
  });
  return { ...text, seq: repeated ? terminalSessionOrdinal(sessions, session) : null };
}
