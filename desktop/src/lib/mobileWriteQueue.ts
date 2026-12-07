/** 正文和按键共用同终端队列；writer 互斥只能防字节交错，不能保证异步 IPC 顺序。 */
const queues = new Map<string, Promise<boolean>>();

export function enqueueMobileWrite(
  sessionId: string,
  run: () => Promise<boolean>,
  cancel: () => void,
): Promise<boolean> {
  const previous = queues.get(sessionId) ?? Promise.resolve(true);
  const next = previous.then((accepted) => {
    if (!accepted) { cancel(); return false; }
    return run();
  }).catch(() => { cancel(); return false; });
  queues.set(sessionId, next);
  void next.then(() => {
    if (queues.get(sessionId) === next) queues.delete(sessionId);
  });
  return next;
}
