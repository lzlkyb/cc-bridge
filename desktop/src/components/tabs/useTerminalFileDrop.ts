import type { RefObject } from "react";
import { zoneOf, type DropZone } from "../../lib/dropHit";
import { forwardPanelOpen } from "../../lib/sshTunnelStore";
import type { SshSessionRef } from "./TerminalConnectionItem";
import { useFileDrop } from "./useFileDrop";
import { useTerminalUpload } from "./useTerminalUpload";

export function useTerminalFileDrop(area: RefObject<HTMLElement | null>, sessions: SshSessionRef[],
  cwd: Record<string, string | null>, filesOpen: boolean) {
  const up = useTerminalUpload();
  const drop = useFileDrop({
    collectZones: () => {
      const zones: DropZone[] = [];
      if (filesOpen || forwardPanelOpen()) return zones;
      // 选中的标签可能只是宿主。分隔条、断线窗格和隐藏会话都不能回退到宿主上传。
      area.current?.querySelectorAll<HTMLElement>("[data-upload-session]").forEach(frame => {
        const zone = zoneOf(frame.dataset.uploadSession!, frame);
        if (zone) zones.push(zone);
      });
      return zones;
    },
    onDrop: (id, paths) => {
      const target = sessions.find(s => s.sessionId === id && !s.closedReason);
      if (target) void up.dropped(paths, target.conn, cwd[id] ?? null);
    },
  });
  const fileDrop = drop.zone ? { sessionId: drop.zone, count: drop.count, cwd: cwd[drop.zone] ?? undefined, busy: up.busy } : null;
  return { up, fileDrop };
}
