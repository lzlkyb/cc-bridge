import { useState } from "react";
import { invoke } from "../../../lib/tauri";
import { guessSourceId } from "../../../lib/sshImport/guessSource";
import type { ImportFile, ImportReadResult } from "../../../lib/sshImport";

export function useImportFiles(onFiles: (files: ImportFile[]) => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pickSecureCrt = async (kind: "folder" | "files") => {
    setBusy(true); setError("");
    try {
      const result = await invoke<ImportReadResult | null>("ssh_import_pick_securecrt", { kind });
      if (result) {
        if (result.files.length) await onFiles(result.files);
        else setError("所选位置没有可读取的会话，请选择 Config、Sessions 或 XML 备份。");
      }
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  const pickFiles = async (files: File[], sourceId?: string) => {
    setBusy(true); setError("");
    try {
      if (files.length > 200 || files.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) throw new Error("一次最多选择 200 个文件，总量不超过 8 MiB");
      const extras: ImportFile[] = [];
      for (const file of files) {
        const limit = /\.xml$/i.test(file.name) ? 8 * 1024 * 1024 : 512 * 1024;
        if (file.size > limit) {
          extras.push({ path: file.name, content: "", sourceId: guessSourceId(file.name), encoding: "", error: "文件超过读取上限，已跳过" });
          continue;
        }
        // 浏览器只传用户选中的字节，后端复用编码检测，不开放任意路径读取。
        try {
          const decoded = await invoke<ImportFile>("ssh_import_decode_file", { name: file.name, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) });
          extras.push({ ...decoded, sourceId: sourceId ?? guessSourceId(file.name, decoded.content) });
        } catch (reason) {
          extras.push({ path: file.name, content: "", sourceId: guessSourceId(file.name), encoding: "", error: String(reason) });
        }
      }
      if (extras.length) await onFiles(extras);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  return { busy, error, pickSecureCrt, pickFiles };
}
