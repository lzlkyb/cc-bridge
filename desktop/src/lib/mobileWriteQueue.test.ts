import { expect, it } from "vitest";
import { enqueueMobileWrite } from "./mobileWriteQueue";

it("同终端文字插入和回车严格按顺序，不同终端不阻塞", async () => {
  const seen: string[] = [];
  let finish!: (value: boolean) => void;
  const first = enqueueMobileWrite("queue-a", () => {
    seen.push("insert");
    return new Promise<boolean>((resolve) => { finish = resolve; });
  }, () => {});
  const second = enqueueMobileWrite("queue-a", async () => { seen.push("enter"); return true; }, () => {});
  await enqueueMobileWrite("queue-b", async () => { seen.push("other"); return true; }, () => {});
  expect(seen).toEqual(["insert", "other"]);
  finish(true);
  await Promise.all([first, second]);
  expect(seen).toEqual(["insert", "other", "enter"]);
});

it("文字插入失败后取消排队回车，队列结束后可明确重新操作", async () => {
  const seen: string[] = [];
  const first = enqueueMobileWrite("queue-failure", async () => false, () => {});
  const second = enqueueMobileWrite("queue-failure", async () => { seen.push("enter"); return true; }, () => { seen.push("cancelled"); });
  await Promise.all([first, second]);
  expect(seen).toEqual(["cancelled"]);
  expect(await enqueueMobileWrite("queue-failure", async () => true, () => {})).toBe(true);
});
