import { createContext, useRef, useState } from "react";
import { useSshTransfer } from "./useSshTransfer";
import { loadUploadDir, saveUploadDir, normalizeRemoteDir } from "../../lib/uploadDir";
import { pickUploadableFiles, type LocalFile } from "../../lib/localFiles";
import type { SshConnection } from "../../lib/types";
import { toast } from "../ui/toast";

export type { LocalFile };

interface PasteTarget {
  conn: SshConnection;
  cwd: string | null;
  isLive: () => boolean;
  canShow: () => boolean;
  onUploaded: (paths: string[]) => Promise<void>;
}

export const TerminalClipboardFiles = createContext<
  ((paths: string[], target: PasteTarget) => Promise<void>) | null
>(null);

interface UploadRequest {
  conn: SshConnection;
  files: LocalFile[];
  dir: string;
  dirFromCwd: boolean;
  paste?: PasteTarget;
}

/** Drag and clipboard uploads share one confirmation and transfer slot in the workspace. */
export function useTerminalUpload(conn: SshConnection | null, cwd: string | null) {
  const tx = useSshTransfer();
  const [pending, setPending] = useState<UploadRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<(UploadRequest & { count: number }) | null>(null);
  const pendingRef = useRef<UploadRequest | null>(null);
  const busyRef = useRef(false);

  const lock = () => {
    if (busyRef.current) {
      toast("请先完成当前文件上传", "info");
      return false;
    }
    busyRef.current = true;
    setBusy(true);
    return true;
  };
  const unlock = () => {
    busyRef.current = false;
    setBusy(false);
  };
  const show = (request: UploadRequest | null) => {
    pendingRef.current = request;
    setPending(request);
  };

  const stage = async (paths: string[], connection: SshConnection, dir: string | null, paste?: PasteTarget) => {
    if (!lock()) return;
    try {
      const files = await pickUploadableFiles(paths);
      if (files.length && (!paste || paste.canShow())) {
        show({ conn: connection, files, dir: normalizeRemoteDir(dir ?? loadUploadDir(connection.id)), dirFromCwd: Boolean(dir), paste });
      }
    } finally {
      if (!pendingRef.current) unlock();
    }
  };

  const confirm = async (target: string) => {
    const request = pendingRef.current;
    if (!request) return;
    // Keep the original host even if the user activates a different pane during the transfer.
    show(null);
    setResult(null);
    try {
      if (request.paste && !request.paste.isLive()) {
        toast("原终端已断开，无法上传剪贴板文件", "error");
        return;
      }
      const dir = normalizeRemoteDir(target);
      saveUploadDir(request.conn.id, dir);
      const r = await tx.uploadMany({
        connectionId: request.conn.id, dir,
        files: request.files.map(({ path, name }) => ({ local: path, name })),
      });
      if (r.done > 0) {
        if (request.paste && r.paths.length) await request.paste.onUploaded(r.paths);
        else setResult({ ...request, paste: undefined, dir, count: r.done });
      }
    } finally {
      unlock();
    }
  };

  return {
    ...tx, busy, pending, result, confirm,
    dropped: (paths: string[]) => conn && stage(paths, conn, cwd),
    pasteFiles: (paths: string[], target: PasteTarget) => stage(paths, target.conn, target.cwd, target),
    cancelSheet: () => {
      if (!pendingRef.current) return;
      show(null);
      unlock();
    },
    changeDir: () => {
      if (!result || !lock()) return;
      show({ ...result, dirFromCwd: false });
      setResult(null);
    },
    dismissResult: () => setResult(null),
  };
}
