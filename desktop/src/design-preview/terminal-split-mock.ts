/** Build-time preview adapter only: never opens a PTY, writes files, or sends remote input. */
let sequence = 0;
export const previewCalls: Array<{ command: string; args: unknown }> = [];
export async function invoke<T>(command: string, args?: unknown): Promise<T> {
  previewCalls.push({ command, args });
  return (command === "ssh_connect" ? `preview-${++sequence}` : null) as T;
}
export const invokeOrToast = invoke;
export async function listen<T>(_event: string, _handler: (payload: T) => void): Promise<() => void> {
  return () => {};
}
