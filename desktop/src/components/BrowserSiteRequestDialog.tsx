import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "../lib/tauri";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { useToast } from "./ui/toast";

interface SiteRequest {
  id: number;
  site: string;
  url: string;
}

/**
 * 浏览器工具的网站授权弹窗：AI 第一次操作某个网站时后端发 browser_site_request，
 * 这里一次弹一个，用户选完回 browser_site_respond。AI 那边最多等约 50 秒，
 * 之后再点也有效，AI 重试时就能用。
 */
export function BrowserSiteRequestDialog({ onAlways }: { onAlways: () => void }) {
  const [queue, setQueue] = useState<SiteRequest[]>([]);
  // 默认勾上：多数人批一次就不想再被问（2026-12-21 用户定）。
  const [always, setAlways] = useState(true);
  const { toast } = useToast();

  useEffect(() => {
    const add = (reqs: SiteRequest[]) =>
      setQueue(q => [...q, ...reqs.filter(r => !q.some(x => x.id === r.id))]);
    // 窗口晚于请求打开（或刷新过）时补上还在等的请求。
    invoke<SiteRequest[]>("browser_site_pending").then(add).catch(() => {});
    const unlisten = listen<SiteRequest>("browser_site_request", (e) => add([e.payload]));
    void unlisten.catch(() => {});
    return () => { void unlisten.then((stop) => stop()).catch(() => {}); };
  }, []);

  const req = queue[0];
  if (!req) return null;

  const answer = async (allow: boolean) => {
    setQueue(q => q.slice(1));
    setAlways(true);
    try {
      const ok = await invoke<boolean>("browser_site_respond", { id: req.id, allow, always: allow && always });
      if (!ok) toast(`对 ${req.site} 的请求已失效，请让 AI 重试`, "warning");
      else if (allow && always) onAlways();
    } catch (e) {
      toast(`回复失败：${e}`, "error");
    }
  };

  return (
    // 换下一个请求时要重新挂载：弹窗关闭后不会自己再打开
    <ConfirmDialog
      key={req.id}
      title="允许 AI 操作这个网站？"
      confirmLabel="允许"
      cancelLabel="拒绝"
      description={
        <>
          AI 想操作 <b>{req.site}</b>（含其子域名），在 cc-bridge 自己的浏览器里，不是你日常用的浏览器。
          <span className="mt-1 block break-all font-mono text-xs text-muted-foreground">{req.url}</span>
        </>
      }
      onCancel={() => void answer(false)}
      onConfirm={() => void answer(true)}
    >
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
        以后都允许该网站（加入设置里的免确认名单）
      </label>
    </ConfirmDialog>
  );
}
