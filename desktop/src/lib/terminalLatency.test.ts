import { describe, expect, it } from "vitest";
import { createLatencyRecorder } from "./terminalLatency";

function setup() {
  const reports: string[] = [];
  let time = 0;
  const recorder = createLatencyRecorder((message) => reports.push(message), () => time);
  const after = (ms: number, step: () => void) => { time += ms; step(); };
  const roundTrip = () => {
    after(100, recorder.key);
    after(2, recorder.sent);
    after(3, recorder.accepted);
    after(20, recorder.output);
    after(46, recorder.rendered);
  };
  return { reports, recorder, after, roundTrip };
}

describe("终端输入分段计时", () => {
  it("攒够 20 次才报一条，各段耗时分开", () => {
    const { reports, roundTrip } = setup();
    for (let i = 0; i < 19; i += 1) roundTrip();
    expect(reports).toEqual([]);
    roundTrip();
    expect(reports).toEqual([
      "20 次：按键→发出 P50=2 P95=2 最大=2ms｜发出→受理 P50=3 P95=3 最大=3ms｜" +
        "发出→输出 P50=23 P95=23 最大=23ms｜输出→上屏 P50=46 P95=46 最大=46ms｜合计 P50=71 P95=71 最大=71ms",
    ]);
  });

  it("没有按键的数据（鼠标报告、自动应答）不计入", () => {
    const { reports, recorder } = setup();
    for (let i = 0; i < 40; i += 1) {
      recorder.sent();
      recorder.output();
      recorder.rendered();
    }
    expect(reports).toEqual([]);
  });

  it("光标闪烁等没有新输出的绘制不会提前结束一次计时", () => {
    const { reports, recorder, after, roundTrip } = setup();
    for (let i = 0; i < 19; i += 1) roundTrip();
    after(100, recorder.key);
    after(2, recorder.sent);
    after(1, recorder.rendered);
    expect(reports).toEqual([]);
    after(20, recorder.output);
    after(5, recorder.rendered);
    expect(reports).toHaveLength(1);
  });

  it("没有回显的按键超时后作废，不会拖着后面的计时", () => {
    const { reports, recorder, after, roundTrip } = setup();
    after(0, recorder.key);
    after(1, recorder.sent);
    after(5000, () => {});
    for (let i = 0; i < 20; i += 1) roundTrip();
    expect(reports[0]).toContain("合计 P50=71 P95=71 最大=71ms");
  });
});
