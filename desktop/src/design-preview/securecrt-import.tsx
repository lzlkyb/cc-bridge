import { useState } from "react";
import { createRoot } from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import { SshImportWizard } from "../components/tabs/SshImportWizard";
import { applyTheme } from "../lib/theme";
import "../index.css";
import "../appearance.css";
import "../terminal-workspace.css";

const params = new URLSearchParams(location.search);
const clients = params.has("clients") || decodeURI(location.pathname).includes("主流终端");
applyTheme(params.get("theme") === "dark" ? "dark" : "light");
document.documentElement.dataset.uiStyle = params.get("style") || "glass";
const ini = `S:"Protocol Name"=SSH2\nS:"Hostname"=192.0.2.10\nS:"Username"=ops\nD:"[SSH2] Port"=00000016\nS:"Password V2"=02:demo`;
const files = [{ path: "D:/示例/Config/Sessions/生产/华东/应用服务器.ini", relativePath: "生产/华东/应用服务器.ini", sourceId: "securecrt", encoding: "UTF-8", error: null, content: ini },
  { path: "D:/示例/Config/Sessions/测试/数据库.ini", relativePath: "测试/数据库.ini", sourceId: "securecrt", encoding: "GBK", error: null, content: ini.replace("192.0.2.10", "192.0.2.20").replace("00000016", "000008ae") }];
const calls: { command: string; args: unknown }[] = [];
mockIPC((command, args) => {
  calls.push({ command, args });
  if (command === "ssh_probe_clients") return { platform: "windows", username: "demo", sid: null, sources: (clients ? [["securecrt", "SecureCRT"], ["termius", "Termius"], ["windterm", "WindTerm"], ["mremoteng", "mRemoteNG"]] : [["securecrt", "SecureCRT"]]).map(([id, label]) => ({ id, label, found: false, paths: [], sessionCount: 0, note: null })) };
  if (command === "ssh_import_decode_file") {
    const input = args as { name: string; bytes: number[] };
    return { path: input.name, content: new TextDecoder().decode(new Uint8Array(input.bytes)), encoding: "UTF-8", error: null };
  }
  if (command === "ssh_import_pick_securecrt") {
    if (params.has("cancel")) return null;
    if (params.has("error")) throw new Error("示例：所选目录无法读取，请检查权限");
    return { files, rejected: [] };
  }
  if (command === "ssh_list_connections") return { connections: [] };
  if (command === "ssh_decrypt_secret") return (args as { configPassphrase?: string }).configPassphrase === "demo" ? "模拟密码" : null;
  if (command === "ssh_save_connection") return { ...(args as { args: { connection: object } }).args.connection, id: "fixture" };
  return null;
});
Object.assign(window, { secureCrtPreviewCalls: calls });

function Preview() {
  const [open, setOpen] = useState(true);
  return <div className="min-h-screen bg-background text-foreground">
    <div className="flex items-center gap-4 border-b border-border px-4 py-3 text-xs"><strong>{clients ? "主流终端" : "SecureCRT"} · 正式组件验收</strong><span className="text-muted-foreground">示例数据 / 模拟 IPC · 测试配置口令 demo</span><button className="ml-auto" onClick={() => setOpen(true)}>重新打开导入</button></div>
    {open && <SshImportWizard connections={[]} groups={["生产", "测试"]} onClose={() => setOpen(false)} onSaved={() => undefined} />}
  </div>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
