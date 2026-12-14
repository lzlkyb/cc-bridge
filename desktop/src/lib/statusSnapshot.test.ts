import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import type { StatusResponse } from "./types";
import { selectStaticStatus } from "./statusSnapshot";

const clients: QueryClient[] = [];
function makeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return client;
}
afterEach(() => clients.splice(0).forEach(client => client.clear()));

it("12 个状态轮询只改变防火墙检查年龄时保持订阅数据引用", () => {
  const client = makeClient();
  const key = ["status"];
  const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => ({} as StatusResponse), enabled: false, select: selectStaticStatus });
  const unsubscribe = observer.subscribe(() => {});
  const status = (seconds: number, port = 7823) => ({ firewallCheckedSecondsAgo: seconds, port, uptimeSeconds: seconds, stats: { count: seconds } }) as unknown as StatusResponse;
  client.setQueryData(key, status(0));
  const reference = observer.getCurrentResult().data;
  for (let seconds = 1; seconds <= 12; seconds++) {
    client.setQueryData(key, status(seconds));
    expect(observer.getCurrentResult().data).toBe(reference);
  }
  client.setQueryData(key, status(13, 7824));
  expect(observer.getCurrentResult().data).not.toBe(reference);
  client.setQueryData(key, {...status(14), firewallCheckedSecondsAgo: null});
  expect(observer.getCurrentResult().data?.firewallCheckedSecondsAgo).toBeNull();
  unsubscribe();
});
