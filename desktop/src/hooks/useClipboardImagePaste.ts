import { useEffect, useRef, useState } from "react";
import type { Image } from "@tauri-apps/api/image";
import { invoke } from "../lib/tauri";
import { toast } from "../components/ui/toast";
import { joinRemotePath } from "../lib/sshFilePaths";

interface ImagePasteTarget {
  connId: string;
  cwd: string | null;
  isLive: () => boolean;
  canShow: () => boolean;
  onUploaded: (paths: string[]) => Promise<void>;
}

interface PendingImagePaste {
  remote: string;
  width: number;
  height: number;
  url: string;
  bytes: Uint8Array;
  target: ImagePasteTarget;
}

function imageName(): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, -1);
  return `clipboard-${stamp}-${crypto.randomUUID().slice(0, 8)}.png`;
}

/** Decode a clipboard image for preview. Create the temporary file only after confirmation. */
export function useClipboardImagePaste() {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingImagePaste | null>(null);
  const busyRef = useRef(false);
  const pendingRef = useRef<PendingImagePaste | null>(null);

  const takePending = () => {
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    if (p) URL.revokeObjectURL(p.url);
    return p;
  };

  const setLocked = (locked: boolean) => {
    busyRef.current = locked;
    setBusy(locked);
  };

  const prepareImage = async (img: Image, target: ImagePasteTarget) => {
    if (busyRef.current) {
      await img.close().catch(() => {});
      return;
    }
    setLocked(true);
    try {
      const [rgba, { width, height }] = await Promise.all([img.rgba(), img.size()])
        .finally(() => img.close().catch(() => {}));
      if (!target.canShow()) return;
      if (!rgba.length || !width || !height) throw new Error("图片为空");
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法创建画布");
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("无法编码 PNG");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!target.canShow()) return;
      // A relative path would resolve against the TUI's cwd, even when SFTP saved to the login directory.
      const dir = target.cwd ?? await invoke<string>("ssh_clipboard_upload_home", { connectionId: target.connId });
      if (!target.canShow()) return;
      const remote = joinRemotePath(dir, imageName());
      const next = { remote, width, height, url: URL.createObjectURL(blob), bytes, target };
      pendingRef.current = next;
      setPending(next);
    } catch (err) {
      toast(`图片粘贴失败：${err}`, "error");
    } finally {
      if (!pendingRef.current) setLocked(false);
    }
  };

  const cancelUpload = () => {
    if (takePending()) setLocked(false);
  };

  const confirmUpload = async () => {
    // Consume the preview before awaiting I/O so repeated confirmation cannot upload twice.
    const p = takePending();
    if (!p) return;
    let local: string | undefined;
    try {
      if (!p.target.isLive()) throw new Error("原终端已断开");
      local = await invoke<string>("temp_file_write", { data: Array.from(p.bytes), ext: "png" });
      if (!p.target.isLive()) throw new Error("原终端已断开");
      await invoke("ssh_sftp_put", {
        connectionId: p.target.connId,
        local,
        remote: p.remote,
        transferId: crypto.randomUUID(),
        overwrite: false,
      });
      await p.target.onUploaded([p.remote]);
    } catch (err) {
      toast(`图片上传失败：${err}`, "error");
    } finally {
      if (local) void invoke("temp_file_remove", { path: local }).catch(() => {});
      setLocked(false);
    }
  };

  useEffect(() => () => {
    if (pendingRef.current) URL.revokeObjectURL(pendingRef.current.url);
  }, []);

  return { busy, pending, prepareImage, cancelUpload, confirmUpload };
}
