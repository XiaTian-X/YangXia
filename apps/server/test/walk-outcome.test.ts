import { describe, expect, it } from "vitest";
import { DAY_FORMAT, type DayEvent } from "@yangxia/course-core";
import { changeStage, checkWalk, type Observation, type WalkCase, type WalkReport } from "./walk-outcome.ts";

// 使用跨当地午夜的一小段合成时钟，只比较事件先后，不代表候选课时长。
const origin = { profileId: "sample", date: "2026-11-04", assignmentId: "walk", startId: "open", snapshot: "v1" };
const midnight = Date.parse("2026-11-05T00:00:00+08:00");
const tick = (i: number) => midnight - 100 + i;
const event = (kind: Observation["kind"], i: number): Observation => ({ kind, at: tick(i) });
const stages = [event("preparation", 1), event("steady", 3), event("ending", 5), event("finished", 7)];
const walk: WalkCase = { origin, startedAt: tick(0), zone: "Asia/Shanghai", observed: stages, atOpen: [] };
const report: WalkReport = { origin, id: "end", endedAt: tick(8),
  answer: { reached: "finished", continuous: true, confirmed: true } };

function read(observed: WalkCase["observed"], changes: Partial<WalkReport["answer"]> = {}) {
  const row = { ...report, answer: { ...report.answer, ...changes } };
  return checkWalk({ ...walk, observed }, row, [row], midnight).outcome;
}

describe("隔离步行 · 实做和播放分开核对", () => {
  it("三段边界与本人确认齐全也只核实自述，不向播放器索取完成事实", () => {
    expect(read(stages)).toBe("reported");
    expect(read([event("audio-lost", 2), ...stages, event("screen-off", 4)])).toBe("reported");
    expect(read(stages, { confirmed: false })).toBe("pending");
    expect(read(stages, { continuous: null })).toBe("pending");
    expect(read(stages, { reached: "unknown" })).toBe("pending");
    expect(read([event("timer-ended", 7)])).toBe("pending");
    const none = changeStage(report.answer, "none");
    expect(read([], none)).toBe("pending");
    expect(read([event("timer-ended", 7)], none)).toBe("pending");
    expect(read([event("not-started", 0), ...stages])).toBe("pending");
  });

  it.each(["stopped", "left-route"] as const)("实际中断 %s 后走完不拼段，不能覆盖互相矛盾的自述", kind => {
    const interrupted = [stages[0], stages[1], event(kind, 4), stages[2], stages[3]];
    expect(read(interrupted, { continuous: false, confirmed: false })).toBe("partial");
    expect(read(interrupted)).toBe("pending");
    expect(read(interrupted, { continuous: false })).toBe("pending");
    expect(read(stages, { continuous: false, confirmed: false })).toBe("partial");
  });

  it("起止相同，漏段、跳段、误认、零长阶段和结束后才换段均不能用总时长补齐", () => {
    for (const marks of [
      [stages[0], stages[3]],
      [stages[0], stages[2], stages[1], stages[3]],
      [stages[0], event("timer-ended", 3), stages[2], stages[3]],
      [stages[0], event("steady", 5), stages[2], stages[3]],
      [stages[0], event("steady", 9), stages[2], stages[3]],
      [stages[0], stages[1], stages[1], stages[2], stages[3]],
    ]) expect(read(marks)).toBe("pending");
  });

  it("登记开始和关闭在同一刻，不足以核实实际走过准备段", () => {
    const early = { ...report, answer: changeStage(report.answer, "preparation"), endedAt: tick(0) };
    expect(checkWalk({ ...walk, observed: [event("preparation", 0)] }, early, [early], midnight).outcome).toBe("pending");
  });

  it.each(["preparation", "steady", "ending"] as const)("登记在先，只在结案那一刻进入 %s，不能推算该段已走", reached => {
    const index = ["preparation", "steady", "ending"].indexOf(reached);
    const before = stages.slice(0, index);
    const draft = changeStage(report.answer, reached);
    expect(read([...before, event(reached, 8)], draft)).toBe("pending");
    expect(read([...before, event(reached, 7), event("stopped", 8)], draft)).toBe("partial");
    expect(read([...before, event(reached, 8), event("timer-ended", 9)], draft)).toBe("pending");
  });

  it("收尾实际结束、未起步核实与结案可同刻", () => {
    expect(read([...stages.slice(0, 3), event("finished", 8)])).toBe("reported");
    expect(read([event("not-started", 8)], changeStage(report.answer, "none"))).toBe("not-started");
  });

  it.each(["none", "preparation", "steady", "ending"] as const)("改为 %s 后清除不再适用的勾选并保留原件", reached => {
    const marks = reached === "none" ? [event("not-started", 0)] :
      stages.slice(0, ["preparation", "steady", "ending"].indexOf(reached) + 1);
    const draft = changeStage(report.answer, reached);
    expect(draft).toEqual({ reached, continuous: null, confirmed: false });
    expect(read(marks, draft)).toBe(reached === "none" ? "not-started" : "partial");
    expect(read(null, draft)).toBe("pending");
    expect(read(marks, { ...draft, confirmed: true })).toBe("pending");
    expect(read(marks, { ...draft, continuous: false })).toBe("pending");
    expect(read(stages, changeStage(draft, "finished"))).toBe("pending");
    expect(report.answer).toEqual({ reached: "finished", continuous: true, confirmed: true });
  });
});

describe("隔离步行 · 原日原号结案", () => {
  const lunch: DayEvent = { schema: DAY_FORMAT, date: origin.date, id: "noon", recoveryAssignmentId: "lunch",
    symptoms: { pain: false, dizzy: false, chest: false }, decision: "照常" };

  it("跨日迟传按实际起止与档案时区，不按收件日，也不拼第二趟", () => {
    expect(checkWalk(walk, report, [report, structuredClone(report)], midnight + 1)).toEqual({
      date: origin.date, receipt: "matched", restricted: false, outcome: "reported",
    });
    expect(checkWalk(walk, report, [report], tick(7)).outcome).toBe("pending");
    for (const endedAt of [null, tick(-1), midnight]) {
      const row = { ...report, endedAt };
      expect(checkWalk(walk, row, [row], midnight + 1).outcome).toBe("pending");
    }
    expect(checkWalk({ ...walk, zone: "unknown" }, report, [report], midnight).outcome).toBe("pending");
  });

  it("回执未查到、同号异文、同次另号以及重发到次日同名活动都不能认作原件", () => {
    expect(checkWalk(walk, report, [], midnight)).toMatchObject({ receipt: "missing", outcome: "pending" });
    for (const other of [
      { ...report, answer: changeStage(report.answer, "steady") },
      { ...report, id: "different-end" },
      ...Object.keys(origin).map(key => ({ ...report, origin: { ...origin, [key]: "other" } })),
    ]) {
      expect(checkWalk(walk, report, [other], midnight).receipt).toBe("conflict");
      expect(checkWalk(walk, report, [report, other], midnight).outcome).toBe("pending");
    }
    const tomorrow = { ...walk, origin: { ...origin, date: "2026-11-05", assignmentId: "next" } };
    expect(checkWalk(tomorrow, report, [report], midnight).receipt).toBe("conflict");
  });

  it("原午间及相邻活动有迟传时先核对，不能凭预留时段或收件顺序判断没有重叠", () => {
    const prior = { ...lunch, date: "2026-11-03", id: "prior", recoveryAssignmentId: "other" };
    const original = { ...walk, atOpen: [prior, lunch] };
    expect(checkWalk(original, report, [report], midnight, [lunch, prior, lunch]).outcome).toBe("reported");
    for (const atOpen of [[], [prior], [lunch]]) {
      expect(checkWalk({ ...walk, atOpen }, report, [report], midnight, [prior, lunch])).toMatchObject({
        receipt: "matched", outcome: "pending",
      });
    }
    expect(checkWalk(original, report, [report], midnight, [prior]).outcome).toBe("pending");
  });

  it.each([
    { snapshot: "different" },
    { startId: "different" },
    { assignmentId: "different" },
    { date: "2026-11-05", startId: "different" },
    { date: "2026-11-05", assignmentId: "different" },
  ])("同档同一开练或同安排出现另号结案 %j，不被原回执掩盖", change => {
    const other = { ...report, id: "second-end", origin: { ...origin, ...change } };
    for (const rows of [[other], [report, other], [other, report]]) {
      expect(checkWalk(walk, report, rows, midnight)).toMatchObject({ receipt: "conflict", outcome: "pending" });
    }
  });

  it("其他档案、同档不同次的独立安排不争用回执", () => {
    const unrelated = [
      { ...report, id: "other-end", origin: { ...origin, profileId: "other" } },
      { ...report, id: "later-end", origin: { ...origin, startId: "later", assignmentId: "next" } },
    ];
    expect(checkWalk(walk, report, unrelated, midnight).receipt).toBe("missing");
    expect(checkWalk(walk, report, [...unrelated, report], midnight).outcome).toBe("reported");
  });

  it("迟到的不适先处理，重复收件不撤限制，午间记录和步行原件都不改", () => {
    const stop: DayEvent = { schema: DAY_FORMAT, date: origin.date, id: "stop", decision: "今天不练",
      symptoms: { ...lunch.symptoms, pain: true } };
    const snapshot = structuredClone({ report, lunch, stop });
    expect(checkWalk({ ...walk, atOpen: [stop] }, report, [report], midnight, []).outcome).toBe("stop");
    for (const events of [[lunch, stop], [stop, lunch]]) {
      expect(checkWalk(walk, report, [report, report], midnight, events)).toMatchObject({
        date: origin.date, receipt: "matched", outcome: "stop", restricted: true,
      });
      expect(checkWalk(walk, report, [], midnight, events)).toMatchObject({ receipt: "missing", outcome: "stop" });
    }
    expect({ report, lunch, stop }).toEqual(snapshot);
  });
});
