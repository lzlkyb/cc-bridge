import { useCallback, useState } from "react";
import { invoke } from "../../../lib/tauri";
import { parseImportFiles, uniqueNames } from "../../../lib/sshImport";
import { parseOpenSsh } from "../../../lib/opensshImport";
import type {
  ImportFile,
  ImportReadResult,
  ParsedHost,
  ParseFailure,
  ProbeSource,
} from "../../../lib/sshImport";
import type { OpenSshSource } from "../../../lib/opensshImport";
import type { SshConnection } from "../../../lib/types";
import { markDuplicates } from "../../../lib/sshImport/markDuplicates";

type PreviewPart = { hosts: ParsedHost[]; failures: ParseFailure[] };

/**
 * 「选来源 → 读文件 → 解析」这一段。
 *
 * 读取只发生一次：用户点下一步时把所有选中来源的路径一起交给后端，
 * 后端按自己的白名单过滤后返回内容。前端拿到的已经是 UTF-8 文本，
 * 解析全部是纯函数，不碰 IO。
 */
export function useImportPreview() {
  const [hosts, setHosts] = useState<ParsedHost[]>([]);
  const [failures, setFailures] = useState<ParseFailure[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(
    async (
      ids: string[],
      sources: ProbeSource[],
      username: string,
      taken: string[],
      extraFiles: ImportFile[] = [],
      existing: SshConnection[] = [],
    ) => {
      setLoading(true);
      setError("");
      setHosts([]); setPicked([]); setFailures([]);
      try {
        const parts = await Promise.all([
          // OpenSSH 单独走原命令：它的配置是一个文件多段 Host，
          // 解析器签名和其余客户端不同（需要 home 展开 ~ 路径）。
          ids.includes("openssh")
            ? loadOpenSsh()
            : Promise.resolve<PreviewPart>({ hosts: [], failures: [] }),
          loadClients(
            ids.filter(id => id !== "openssh"),
            sources,
            username,
            extraFiles,
          ),
        ]);

        const merged = uniqueNames(markDuplicates(parts.flatMap(part => part.hosts), existing), taken);
        setHosts(merged);
        setFailures(parts.flatMap(part => part.failures));
        // 默认勾上「可导入」的；有 issue 的留给用户自己判断
        setPicked(merged.filter(host => !host.issue && !host.blocked).map(host => host.connection.name));
      } catch (reason) {
        setError(String(reason));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const toggle = useCallback((name: string) => {
    setPicked(list =>
      list.includes(name) ? list.filter(item => item !== name) : [...list, name],
    );
  }, []);

  const toggleAll = useCallback(
    (names: string[]) => {
      setPicked(list => (names.every(name => list.includes(name)) ? [] : [...names]));
    },
    [],
  );

  // issue 只作为提示，不禁止勾选：像「私钥是 .ppk」这种地址本身是好的，
  // 用户可能就想先把连接导进来，之后再换私钥。
  const importable = hosts;

  return {
    hosts,
    failures,
    picked,
    loading,
    error,
    importable,
    load,
    toggle,
    toggleAll,
  };
}

async function loadClients(
  ids: string[],
  sources: ProbeSource[],
  username: string,
  extraFiles: ImportFile[],
): Promise<PreviewPart> {
  if (!ids.length && !extraFiles.length) return { hosts: [], failures: [] };

  const paths = sources
    .filter(source => ids.includes(source.id))
    .flatMap(source => source.paths);

  // 探测到的路径 + 用户手动选的文件（后者内容已在前端读好）
  const result = paths.length
    ? await invoke<ImportReadResult>("ssh_import_read", { paths })
    : { files: [], rejected: [] };

  const parsed = parseImportFiles([...result.files, ...extraFiles], { username });
  const failures = [...parsed.failures];
  if (result.rejected.length) {
    // 正常不会出现；出现了要让人看见，而不是静默少导几条
    failures.push({
      path: result.rejected.join("、"),
      reason: "不在可读范围内，已跳过",
    });
  }
  return { hosts: parsed.hosts, failures };
}

async function loadOpenSsh(): Promise<PreviewPart> {
  const source = await invoke<OpenSshSource>("ssh_read_openssh_config");
  const parsed = parseOpenSsh(source);
  return {
    hosts: parsed.hosts.map(row => ({
      connection: row.connection,
      jump: row.jump,
      group: "",
      issue: row.issue,
      origin: "OpenSSH",
    })),
    failures: [],
  };
}
