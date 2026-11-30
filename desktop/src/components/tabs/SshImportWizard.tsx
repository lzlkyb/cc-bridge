import { useState } from "react";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/button";
import { Icon } from "../ui/icon";
import { toast } from "../ui/toast";
import { guessSourceId } from "../../lib/sshImport/guessSource";
import type { ImportFile } from "../../lib/sshImport";
import type { SshConnection } from "../../lib/types";
import { ImportDoneStep } from "./ssh-import/ImportDoneStep";
import { ImportPreviewStep } from "./ssh-import/ImportPreviewStep";
import { ImportSourcesStep } from "./ssh-import/ImportSourcesStep";
import { useImportPreview } from "./ssh-import/useImportPreview";
import { useImportRun } from "./ssh-import/useImportRun";
import { useSshProbe } from "./ssh-import/useSshProbe";

type Phase = "sources" | "preview" | "done";

const TITLES: Record<Phase, string> = {
  sources: "导入连接",
  preview: "确认要导入的连接",
  done: "导入完成",
};

const SUBTITLES: Record<Phase, string> = {
  sources: "从本机已安装的 SSH 客户端读取会话，不会修改原客户端的数据",
  preview: "取消勾选可以不导入某一条；重复的连接已自动标记",
  done: "以下是本次导入的结果",
};

/** 手动选的文件上限，与后端单文件限制保持一致。 */
const MAX_LOCAL_BYTES = 512 * 1024;

/**
 * 导入向导：选来源 → 预览 → 完成。
 *
 * 三段各自独立：探测只报路径，预览才读内容，导入才解密密码。
 * 任何一步失败都不会把已有连接改坏——保存走的是逐条 `ssh_save_connection`。
 */
export function SshImportWizard({
  connections,
  groups,
  onClose,
  onSaved,
}: {
  connections: SshConnection[];
  groups?: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const probe = useSshProbe();
  const preview = useImportPreview();
  const runner = useImportRun();
  const [phase, setPhase] = useState<Phase>("sources");
  // null = 「全部已找到的来源」，避免在探测返回后多一个同步用的 effect
  const [selected, setSelected] = useState<string[] | null>(null);
  // 空 = 按各来源自带的分组；选了值则整批归到这一个组
  const [targetGroup, setTargetGroup] = useState("");

  const found = probe.sources.filter(source => source.found);
  const chosen = selected ?? found.map(source => source.id);
  const busy = preview.loading || runner.busy;

  const toggleSource = (id: string) => {
    setSelected(list => {
      const current = list ?? found.map(source => source.id);
      return current.includes(id)
        ? current.filter(item => item !== id)
        : [...current, id];
    });
  };

  const goPreview = async (extra: ImportFile[] = []) => {
    await preview.load(
      chosen,
      probe.sources,
      probe.username,
      connections.map(connection => connection.name),
      extra,
    );
    setPhase("preview");
  };

  const pickFiles = async (files: File[]) => {
    const extras: ImportFile[] = [];
    for (const file of files) {
      if (file.size > MAX_LOCAL_BYTES) {
        toast(`${file.name} 超过 512 KiB，已跳过`, "error");
        continue;
      }
      extras.push({
        path: file.name,
        sourceId: guessSourceId(file.name),
        content: await file.text(),
        encoding: "UTF-8",
        error: null,
      });
    }
    if (extras.length) await goPreview(extras);
  };

  const submit = async () => {
    const targets = preview.hosts
      .filter(host => preview.picked.includes(host.connection.name))
      // 指定了目标分组就整批覆盖：用户明确选了组，就该听他的
      .map(host => (targetGroup ? { ...host, group: targetGroup } : host));
    await runner.run(targets, preview.withSecrets);
    setPhase("done");
  };

  const close = () => {
    if (runner.summary?.ok) onSaved();
    onClose();
  };

  const pickedCount = preview.picked.length;
  const pickedSecrets = preview.hosts.filter(
    host =>
      preview.picked.includes(host.connection.name) &&
      (host.secret || host.plainPassword),
  ).length;

  return (
    <Modal
      open
      onClose={busy ? () => undefined : close}
      dismissible={!busy}
      ariaLabel={TITLES[phase]}
      className="terminal-workbench-dialog modal-surface w-[min(880px,94vw)] rounded-xl"
    >
      <header className="flex items-start gap-2 border-b border-border px-4 py-3">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Icon name={phase === "done" ? "check" : "upload"} size={14} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">{TITLES[phase]}</h2>
          <p className="text-[11px] text-muted-foreground">{SUBTITLES[phase]}</p>
        </div>
        <button
          type="button"
          aria-label="关闭"
          disabled={busy}
          onClick={close}
          className="rounded p-1 text-muted-foreground hover:text-foreground disabled:opacity-40"
        >
          <Icon name="close" size={15} />
        </button>
      </header>

      {phase === "sources" && (
        <ImportSourcesStep
          sources={probe.sources}
          selected={chosen}
          onToggle={toggleSource}
          onPickFiles={files => void pickFiles(files)}
          loading={probe.loading}
          error={probe.error}
        />
      )}

      {phase === "preview" && (
        <ImportPreviewStep
          hosts={preview.hosts}
          failures={preview.failures}
          picked={preview.picked}
          withSecrets={preview.withSecrets}
          secretCount={preview.secretCount}
          loading={preview.loading}
          onToggle={preview.toggle}
          onToggleAll={preview.toggleAll}
          onSecrets={preview.setWithSecrets}
        />
      )}

      {phase === "done" && runner.summary && <ImportDoneStep summary={runner.summary} />}

      <footer className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
        <span className="flex items-center gap-2 text-[11px] text-muted-foreground">
          {phase === "sources" && groups?.length ? (
            <label className="flex items-center gap-1">
              导入到分组
              <select
                className="rounded border border-border bg-background px-1.5 py-0.5"
                value={targetGroup}
                disabled={busy}
                onChange={event => setTargetGroup(event.currentTarget.value)}
              >
                <option value="">按来源</option>
                {groups.map(name => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
          ) : null}
          {phase === "sources" && `${chosen.length} 个来源`}
          {phase === "preview" &&
            `已选 ${pickedCount} 条${preview.withSecrets ? ` · 其中 ${pickedSecrets} 条带密码` : ""}`}
        </span>

        <span className="flex items-center gap-2">
          {phase === "sources" && (
            <>
              <Button variant="outline" size="sm" disabled={busy} onClick={close}>
                取消
              </Button>
              <Button size="sm" disabled={busy || !chosen.length} onClick={() => void goPreview()}>
                下一步
              </Button>
            </>
          )}
          {phase === "preview" && (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setPhase("sources")}
              >
                上一步
              </Button>
              <Button
                size="sm"
                disabled={busy || !pickedCount}
                onClick={() => void submit()}
              >
                {runner.busy ? "正在导入…" : `导入 ${pickedCount} 条`}
              </Button>
            </>
          )}
          {phase === "done" && (
            <Button size="sm" onClick={close}>
              完成
            </Button>
          )}
        </span>
      </footer>

      {phase === "preview" && (preview.error || runner.error) && (
        <p role="alert" className="px-4 pb-2 text-[11px] text-destructive-ink">
          {/* 读取/解析整体失败时必须露出原因：预览区此时只剩空态，
              不显示 error 用户只会看到「没有解析出可导入的连接」而无从排查。 */}
          {preview.error || runner.error}
        </p>
      )}
    </Modal>
  );
}
