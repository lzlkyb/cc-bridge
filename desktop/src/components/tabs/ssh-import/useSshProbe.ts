import { useEffect, useState } from "react";
import { invoke } from "../../../lib/tauri";
import type { ProbeReport, ProbeSource } from "../../../lib/sshImport";

/**
 * 探测本机各 SSH 客户端。
 *
 * 只跑一次（挂载时），结果是「哪家装了、几个会话、路径在哪」。
 * 真正的文件内容要等用户点下一步才读——探测阶段不碰任何会话文件。
 */
export function useSshProbe() {
  const [sources, setSources] = useState<ProbeSource[]>([]);
  const [username, setUsername] = useState("");
  const [platform, setPlatform] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    invoke<ProbeReport>("ssh_probe_clients")
      .then(report => {
        if (!alive) return;
        setSources(report.sources);
        setUsername(report.username);
        setPlatform(report.platform);
      })
      .catch(reason => {
        if (alive) setError(String(reason));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  return { sources, username, platform, loading, error };
}
