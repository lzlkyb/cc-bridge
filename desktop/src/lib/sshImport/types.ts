import type { SshConnection } from "../types";

/** 一个会话文件。后端已统一解码为 UTF-8、换行归一化到 LF。 */
export type ImportFile = {
  path: string;
  /** 来源客户端 id，与后端探测结果的 `id` 一致（`xshell` / `finalshell` …）。 */
  sourceId: string;
  content: string;
  /** 原始编码名，用于界面提示「这份是 GBK」。 */
  encoding: string;
  /** 非空表示这份文件读不了，解析器应直接跳过。 */
  error: string | null;
  /** 相对 Sessions 根目录的路径，用于保留来源分组。 */
  relativePath?: string | null;
};

/**
 * 待解密的凭据：只描述「用哪套算法解哪段密文」。
 *
 * 前端**不做任何解密**，明文由 Rust 侧产出——把算法留在后端，前端就不必
 * 接触密钥材料，也让「解密失败」只可能发生在有单测保护的那一侧。
 */
export type SecretRef = {
  client: "xshell" | "finalshell" | "securecrt" | "mremoteng";
  /** 客户端原始密文串。 */
  value: string;
  /** Xshell：决定 RC4 key 派生档位（`<5.1` / `5.1` / `6.0` / `>=7.1`）。 */
  sessionVersion?: string;
  /** Xshell 5.x/6.0/7.0 档需要登录名参与派生。 */
  login?: string;
};

/** 解析出的一条待导入主机。 */
export type ParsedHost = {
  connection: SshConnection;
  /** 跳板机别名（仅 OpenSSH 有）；空表示直连。 */
  jump: string;
  group: string;
  /** 密文凭据：交给 Rust 解密，前端不碰算法。 */
  secret?: SecretRef;
  /**
   * 客户端本身就是明文存的密码（electerm 等）。
   *
   * 与 `secret` 二选一。之所以允许明文出现在前端，是因为「显示已保存密码」
   * 已经是既有能力（`ssh_decrypt_secret` 同样把明文交给前端），不新增暴露面；
   * 保存时仍由后端加密落库。
   */
  plainPassword?: string;
  /** 不能直接导入、或需要用户确认的原因。 */
  issue?: string;
  /** 已确认不支持的协议不能通过手动勾选绕过。 */
  blocked?: boolean;
  /** 来源展示名，界面「来源」列用。 */
  origin: string;
};

/** 解析一份文件时的公共上下文。 */
export type ParseContext = {
  /**
   * 系统登录名。PuTTY 等客户端允许会话不存用户名（走默认），
   * 缺了就用它兜底，否则导出的连接会因为「登录名为空」直接连不上。
   */
  username: string;
};

/** 一份文件的解析结果。 */
export type ParseOutcome = {
  hosts: ParsedHost[];
  /** 整份文件级别的失败原因（格式不认识 / 内容损坏）。 */
  failure?: string;
};

/** `ssh_probe_clients` 返回的一家客户端（与后端 `ProbeSource` 对应）。 */
export type ProbeSource = {
  id: string;
  label: string;
  found: boolean;
  /** 命中的目录或文件。目录读的时候由后端展开，前端不必区分。 */
  paths: string[];
  sessionCount: number;
  note: string | null;
};

/** `ssh_probe_clients` 的完整返回。 */
export type ProbeReport = {
  platform: string;
  username: string;
  sid: string | null;
  sources: ProbeSource[];
};

/** `ssh_import_read` 的返回。 */
export type ImportReadResult = {
  files: ImportFile[];
  /** 被白名单拒绝的路径，正常应为空。 */
  rejected: string[];
};
