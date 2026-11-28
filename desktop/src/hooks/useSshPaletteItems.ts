import { useQuery } from "@tanstack/react-query";
import { invoke } from "../lib/tauri";
import type { SshConnectionList } from "../lib/types";
import type { CommandItem } from "../components/modals/CommandPaletteList";
import { loadSshWorkspace } from "../lib/sshWorkbench";
import { loadRestoreSnapshot } from "../lib/terminalSessionRestore";

export function useSshPaletteItems(enabled: boolean): CommandItem[] {
  const { data } = useQuery({
    queryKey: ["sshConnections"],
    queryFn: () => invoke<SshConnectionList>("ssh_list_connections"),
    enabled,
  });
  if (!enabled || !data?.enabled) return [];
  const common = { tab: "terminal", group: "SSH 工作台" };
  const saved = loadSshWorkspace();
  const items: CommandItem[] = [
    { ...common, id: "ssh-workspace", label: saved ? `恢复工作区：${saved.name}` : "恢复工作区", icon: "restore", anchor: "ssh-workspace" },
    { ...common, id: "ssh-tasks", label: "查看终端任务", icon: "activity", anchor: "ssh-tasks" },
    { ...common, id: "ssh-import", label: "导入 OpenSSH 连接", icon: "upload", anchor: "ssh-import", keywords: "ssh config" },
  ];
  if (saved?.files) items.push({ ...common, id: "ssh-recent-directory", label: `打开最近目录：${saved.files.directory}`, icon: "folder", anchor: "ssh-recent-directory" });
  for (const entry of data?.connections ?? []) items.push({
    ...common, id: `ssh-open:${entry.id}`, label: `连接：${entry.name || entry.host}`, icon: "terminal",
    anchor: `ssh-connect:${entry.id}`, keywords: `${entry.username} ${entry.host}`,
  });
  const tmux = new Map<string, { connId: string; label?: string; tmuxSession: string }>();
  for (const tab of loadRestoreSnapshot()?.tabs ?? []) {
    if (tab.tmuxSession && data?.connections.some(conn => conn.id === tab.connId)) {
      tmux.set(`${tab.connId}:${tab.tmuxSession}`, { ...tab, tmuxSession: tab.tmuxSession });
    }
  }
  for (const [key, tab] of tmux) items.push({
    ...common, id: `ssh-resume:${key}`, label: `续接远端会话：${tab.tmuxSession}`, icon: "history",
    anchor: `ssh-resume:${encodeURIComponent(tab.connId)}:${tab.tmuxSession}`, keywords: `tmux ${tab.label ?? ""}`,
  });
  return items;
}
