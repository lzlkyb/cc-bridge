import { SshUploadSheet, SshUploadResult } from "./SshUploadSheet";
import { TransferBar, OverwriteConfirmDialog } from "./SshTransferBar";
import type { useTerminalUpload } from "./useTerminalUpload";

interface Props {
  up: ReturnType<typeof useTerminalUpload>;
}

export function TerminalDropLayer({ up }: Props) {
  const conn = up.pending?.conn;
  return (
    <>
      {up.result && (
        <SshUploadResult
          dir={up.result.dir}
          count={up.result.count}
          onChangeDir={up.changeDir}
          onDismiss={up.dismissResult}
        />
      )}
      {up.transfer && <TransferBar transfer={up.transfer} onCancel={up.cancel} />}
      <SshUploadSheet
        files={up.pending?.files ?? null}
        initialDir={up.pending?.dir ?? "/"}
        dirFromCwd={up.pending?.dirFromCwd}
        targetHost={conn && [conn.name, `${conn.username}@${conn.host}:${conn.port}`].filter(Boolean).join(" · ")}
        paste={!!up.pending?.paste}
        onCancel={up.cancelSheet}
        onConfirm={(d) => void up.confirm(d)}
      />
      <OverwriteConfirmDialog prompt={up.prompt} onCancel={up.dismissPrompt} />
    </>
  );
}
