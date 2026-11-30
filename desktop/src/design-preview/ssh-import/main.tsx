import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../index.css";
import { ImportDoneStep } from "../../components/tabs/ssh-import/ImportDoneStep";
import { ImportPreviewStep } from "../../components/tabs/ssh-import/ImportPreviewStep";
import { ImportSourcesStep } from "../../components/tabs/ssh-import/ImportSourcesStep";
import { connectionOf } from "../../lib/sshImport/common";
import type { ParsedHost, ParseFailure, ProbeSource } from "../../lib/sshImport";
import type { ImportSummary } from "../../components/tabs/ssh-import/useImportRun";

/**
 * 导入向导的截图验收稿。
 *
 * 只渲染三个步骤组件本身，不实例化 `SshImportWizard`——向导会调真实 IPC，
 * 而这里要验的是布局、密度与主题适配。交互逻辑由 `sshImport.test.ts` 覆盖。
 */

const sources: ProbeSource[] = [
  {
    id: "xshell",
    label: "Xshell",
    found: true,
    paths: ["C:\\Users\\me\\Documents\\NetSarang Computer\\7\\Xshell\\Sessions"],
    sessionCount: 12,
    note: null,
  },
  {
    id: "finalshell",
    label: "FinalShell",
    found: true,
    paths: ["C:\\Users\\me\\AppData\\Local\\finalshell\\conn"],
    sessionCount: 5,
    note: null,
  },
  {
    id: "mobaxterm",
    label: "MobaXterm",
    found: true,
    paths: ["C:\\Users\\me\\Documents\\MobaXterm\\MobaXterm.ini"],
    sessionCount: 6,
    note: "便携版放在任意目录时，需要用「选择文件」手动指定 MobaXterm.ini",
  },
  {
    id: "putty",
    label: "PuTTY",
    found: true,
    paths: ["HKCU\\Software\\SimonTatham\\PuTTY\\Sessions"],
    sessionCount: 0,
    note: "会话存放在注册表，地址与用户名在下一步解析",
  },
  {
    id: "securecrt",
    label: "SecureCRT",
    found: false,
    paths: [],
    sessionCount: 0,
    note: null,
  },
  {
    id: "openssh",
    label: "OpenSSH",
    found: true,
    paths: ["C:\\Users\\me\\.ssh\\config"],
    sessionCount: 1,
    note: "一个 config 文件里可能有多台主机，条数在下一步按 Host 段解析",
  },
];

const host = (
  name: string,
  address: string,
  port: number,
  user: string,
  group: string,
  origin: string,
  extra: Partial<ParsedHost> = {},
): ParsedHost => ({
  connection: connectionOf({ name, host: address, port, username: user }),
  jump: "",
  group,
  origin,
  ...extra,
});

const hosts: ParsedHost[] = [
  host("生产-跳板机", "10.1.2.3", 22, "root", "生产/华东", "Xshell", {
    secret: { client: "xshell", value: "AAA", sessionVersion: "7.1", login: "root" },
  }),
  host("web-01", "10.1.2.10", 22, "root", "生产/华东", "Xshell", {
    secret: { client: "xshell", value: "BBB", sessionVersion: "7.1", login: "root" },
  }),
  host("db-main", "10.1.2.20", 2222, "dba", "数据库", "FinalShell", {
    secret: { client: "finalshell", value: "CCC" },
  }),
  host("moba-jump", "10.1.2.40", 22, "ops", "生产/华东", "MobaXterm", {
    issue: "保存的密码需要主密码解锁，暂不支持导入，请手动填写",
  }),
  host("old-box", "10.9.9.9", 22, "legacy", "未分组", "PuTTY", {
    issue: "私钥为 PuTTY .ppk 格式，需先转换为 OpenSSH 私钥",
  }),
  host("legacy-telnet", "10.9.9.8", 23, "root", "未分组", "MobaXterm", {
    issue: "非 SSH 会话（Telnet）",
  }),
];

const failures: ParseFailure[] = [
  { path: "C:\\Users\\me\\AppData\\Local\\finalshell\\conn\\old_connect_config.json", reason: "没有解析出可导入的主机" },
];

const summary: ImportSummary = {
  ok: 26,
  withPassword: 17,
  failed: [
    { name: "legacy-telnet", reason: "端口无效" },
    { name: "old-box", reason: "私钥文件不存在" },
    { name: "db-main", reason: "登录名无效" },
  ],
};

// 截图脚本用 URL 参数指定初始状态：无头浏览器没法点按钮切场景
const params = new URLSearchParams(location.search);
const initialPhase = (params.get("phase") ?? "sources") as "sources" | "preview" | "done";
const initialDark = params.get("theme") !== "light";

function App() {
  const [phase, setPhase] = useState<"sources" | "preview" | "done">(initialPhase);
  const [dark, setDark] = useState(initialDark);
  const [selected, setSelected] = useState<string[]>(["xshell", "finalshell", "mobaxterm", "openssh"]);
  const [picked, setPicked] = useState<string[]>(["生产-跳板机", "web-01", "db-main"]);
  const [withSecrets, setWithSecrets] = useState(false);

  const titles = {
    sources: ["导入连接", "从本机已安装的 SSH 客户端读取会话，不会修改原客户端的数据"],
    preview: ["确认要导入的连接", "取消勾选可以不导入某一条；重复的连接已自动标记"],
    done: ["导入完成", "以下是本次导入的结果"],
  } as const;

  return (
    <div className={dark ? "dark" : ""}>
      <div className="min-h-screen bg-background text-foreground">
        <div className="flex items-center gap-3 border-b border-border px-4 py-2 text-xs">
          <b className="mr-3 flex-none">导入向导截图稿</b>
          <span className="flex items-center gap-3">
            {(["sources", "preview", "done"] as const).map(item => (
              <button
                key={item}
                onClick={() => setPhase(item)}
                className={`rounded border px-2 py-0.5 ${
                  phase === item ? "border-primary text-primary" : "border-border text-muted-foreground"
                }`}
              >
                {item}
              </button>
            ))}
          </span>
          <button
            onClick={() => setDark(value => !value)}
            className="ml-auto rounded border border-border px-2 py-0.5 text-muted-foreground"
          >
            {dark ? "切到浅色" : "切到深色"}
          </button>
        </div>

        <div className="flex min-h-[calc(100vh-41px)] items-center justify-center bg-black/30 p-8">
          <div className="modal-surface w-[880px] rounded-xl">
            <header className="flex items-start gap-2 border-b border-border px-4 py-3">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <span className="text-[11px] font-bold">↑</span>
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold">{titles[phase][0]}</h2>
                <p className="text-[11px] text-muted-foreground">{titles[phase][1]}</p>
              </div>
              <span className="rounded p-1 text-muted-foreground">✕</span>
            </header>

            {phase === "sources" && (
              <ImportSourcesStep
                sources={sources}
                selected={selected}
                onToggle={id =>
                  setSelected(list =>
                    list.includes(id) ? list.filter(item => item !== id) : [...list, id],
                  )
                }
                onPickFiles={() => undefined}
                loading={false}
                error=""
              />
            )}
            {phase === "preview" && (
              <ImportPreviewStep
                hosts={hosts}
                failures={failures}
                picked={picked}
                withSecrets={withSecrets}
                secretCount={3}
                loading={false}
                onToggle={name =>
                  setPicked(list =>
                    list.includes(name) ? list.filter(item => item !== name) : [...list, name],
                  )
                }
                onToggleAll={names => setPicked(names)}
                onSecrets={setWithSecrets}
              />
            )}
            {phase === "done" && <ImportDoneStep summary={summary} />}

            <footer className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
              <span className="text-[11px] text-muted-foreground">
                {phase === "sources" && `${selected.length} 个来源`}
                {phase === "preview" &&
                  `已选 ${picked.length} 条${withSecrets ? " · 其中 3 条带密码" : ""}`}
              </span>
              <span className="flex items-center gap-2">
                <span className="rounded-lg border border-border px-3 py-1 text-xs">
                  {phase === "done" ? "完成" : phase === "preview" ? "上一步" : "取消"}
                </span>
                <span className="rounded-lg bg-primary px-3 py-1 text-xs text-primary-foreground">
                  {phase === "done" ? "关闭" : phase === "preview" ? `导入 ${picked.length} 条` : "下一步"}
                </span>
              </span>
            </footer>
          </div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
