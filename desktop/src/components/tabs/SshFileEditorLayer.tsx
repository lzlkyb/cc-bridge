import { lazy, Suspense } from "react";
import type { SshConnection } from "../../lib/types";

const SshFileEditor = lazy(() => import("./SshFileEditor").then(module => ({ default: module.SshFileEditor })));

export function SshFileEditorLayer({ conn, path, onBack }: { conn: SshConnection; path: string; onBack: () => void }) {
  return <Suspense fallback={<div role="status" className="absolute inset-0 z-30 grid place-items-center bg-background/90 text-sm text-muted-foreground">正在加载编辑器…</div>}>
    <SshFileEditor key={path} conn={conn} path={path} onBack={onBack}/>
  </Suspense>;
}
