import { isWindows } from "../../../lib/platform";
import type { StaticStatus } from "../../../lib/types";
import { Card, CardContent, CardHeader, CardTitle } from "../../ui/card";
import { Icon } from "../../ui/icon";
import { BrowserSettings } from "./BrowserSettings";
import { DesktopSettings } from "./DesktopSettings";

/** AI 能不能操作浏览器和电脑上的应用。电脑操作只支持 Windows。 */
export function AgentAccessGroup({ status, onSaved }: { status?: StaticStatus; onSaved: () => void }) {
  const desktop = isWindows(status?.platform);
  return (
    <Card id="set-agent-access">
      <CardHeader>
        <CardTitle icon={<Icon name="monitor" />}>{desktop ? "AI 操作浏览器和电脑" : "AI 操作浏览器"}</CardTitle>
      </CardHeader>
      <CardContent>
        <BrowserSettings status={status} onSaved={onSaved} />
        {desktop && <DesktopSettings status={status} onSaved={onSaved} />}
      </CardContent>
    </Card>
  );
}
