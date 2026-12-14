import type { StaticStatus, StatusResponse } from "./types";

/** Keep top-level subscribers stable while the firewall's display-only age ticks each poll. */
export function selectStaticStatus({ uptimeSeconds: _uptime, stats: _stats, firewallCheckedSecondsAgo, ...rest }: StatusResponse): StaticStatus {
  return { ...rest, firewallCheckedSecondsAgo: firewallCheckedSecondsAgo == null ? null : 0 };
}
