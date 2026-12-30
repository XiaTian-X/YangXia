import { describe, expect, it } from "vitest";
import type { TemplateBundle } from "../../src/index.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../helpers.ts";
import { compareFlexWeek } from "./flex-day.ts";
import { auditVisit, compareReading, countChanges, routeComparison, type Segment, type Visit } from "./flex-route.ts";

const t: TemplateBundle = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(),
  readProduct: fixtureReadProduct, templateHash: "original" };
const { positions, timing } = compareFlexWeek(t);
const windowMs = timing.reserved * 1000;
const inspect = (record: Visit) => auditVisit(record, timing.reserved);

describe("只核对姿势和负荷，不授权改编", () => {
  it("连准备和最后离开一起算，原五项的 120 种次序中没有免下地的", () => {
    const r = routeComparison(t);
    expect(r).toMatchObject({ reviewOnly: true, publishable: false });
    expect(r.original).toMatchObject({
      transitions: { down: 1, up: 1, changes: 4, sit: 0, rise: 0 },
      numberOfOrdersByFloorVisits: { 1: 36, 2: 72, 3: 12 },
      transferCount: 4, sideSwitches: 5, exits: 10, fullDuration: null,
    });
    expect(countChanges(["地坐", "仰卧", "跪", "站", "站"])).toMatchObject({ down: 1, up: 1 });
    expect(countChanges(["站", "站", "跪", "地坐", "仰卧"])).toMatchObject({ down: 1, up: 1 });
    expect(countChanges(["跪", "站", "地坐", "站", "仰卧"])).toMatchObject({ down: 3, up: 3 });
  });

  it("免下地仍有一次椅坐和起立，三项体位变了，不沿用原保持量和课时", () => {
    const { chair } = routeComparison(t);
    expect(chair.transitions).toEqual({ down: 0, up: 0, changes: 2, sit: 1, rise: 1 });
    expect(chair.changes.map(x => x.from)).toEqual(["地坐", "仰卧", "跪"]);
    expect(chair.changes.map(x => x.to)).toEqual(["椅坐", "椅坐", "站"]);
    expect(chair).toMatchObject({ existingThree: 180, referenceThree: 360, inheritDose: false, fullDuration: null });
  });

  it("先站后坐只减少课内起立，结束已坐稳不能写成已离椅", () => {
    const { grouped } = routeComparison(t);
    expect(grouped.positions).toEqual(["站", "站", "站", "椅坐", "椅坐"]);
    expect(grouped.transitions).toEqual({ down: 0, up: 0, changes: 1, sit: 1, rise: 0 });
    expect(grouped.withLaterStand).toEqual({ down: 0, up: 0, changes: 2, sit: 1, rise: 1 });
    expect(grouped.numberOfOrdersByChanges).toEqual({ 1: 12, 3: 72, 5: 36 });
    expect(grouped).toMatchObject({ inheritDose: false, fullDuration: null });
  });

  it("按实际导出保留前后主课中的支撑、握持、单侧和文字动作，未导出量不写成实练", () => {
    const [before, after] = routeComparison(t).neighbors;
    expect(before.title).toBe("胸肩与核心");
    expect(after.title).toBe("背部与手臂");
    for (const d of [before, after]) {
      expect(d).toMatchObject({ sameHoldSeconds: 0, actualVolume: null });
      expect(d.warmup).toEqual(expect.arrayContaining(["猫牛式", "空蹲", "臀桥", "前后摆腿"]));
    }
    expect(before.exercises).toContainEqual(expect.objectContaining({ id: "side-plank", perSide: true, sets: 3, seconds: 30 }));
    expect(after.exercises).toContainEqual(expect.objectContaining({ id: "table-row", sets: 4, reps: 8 }));
    expect(after.exercises).toContainEqual(expect.objectContaining({ id: "sa-db-row", perSide: true }));
    expect(after.manual).toContain("ytw");
  });

  it("三站两坐可以少换器物，但单手到双手、椅背到椅面仍要重新核支撑", () => {
    const { grouped } = routeComparison(t);
    expect(grouped.objectsWhenSittingOnce).toEqual({ 1: 4, 2: 4, 3: 4 });
    expect(grouped.alternating).toMatchObject({ objectChanges: 3, surfaceChanges: 3, supportChanges: 3 });
    expect(grouped.wallFirst).toMatchObject({ objectChanges: 1, surfaceChanges: 2, supportChanges: 3, actualHandChanges: null,
      points: ["单手扶墙", "双手扶墙", "扶椅背", "椅面", "椅面"] });
    expect(grouped.wallFirst.transitions).toEqual(grouped.alternating.transitions);
  });
});

// 用合成边界检验时间核算。手动环节的毫秒占位只用于区分区间，不能作为练习时长。
function complete(began = 0): Visit {
  const phases: Visit["phases"][number][] = [];
  let cursor = began;
  const mark = (step: Segment, ms = 1) => {
    phases.push({ step, start: cursor, end: cursor + ms });
    cursor += ms;
  };
  mark("准备", timing.preparationReference * 1000);
  positions.forEach((p, i) => {
    if (i) mark("转位");
    for (const side of ["甲", "乙"]) {
      if (side === "乙") mark("换侧");
      mark("进入", p.approximateEntry * 1000);
      mark("保持", p.perSide * 1000);
      mark("回位");
    }
  });
  mark("收尾");
  return { began, phases, stableEnd: cursor, narration: [], pauses: [], stopped: false };
}

describe("候选整课经过时间与实际结案分开", () => {
  it("回位、换侧、转位和收尾都要单列，约 620 秒不能填整课", () => {
    const visit = complete();
    const r = inspect(visit);
    expect(r.comparable).toBe(true);
    expect(r.holds).toEqual(Array(10).fill(30000));
    expect([r.exits.length, r.switches.length, r.transfers.length, r.closing.length]).toEqual([10, 5, 4, 1]);
    expect(r.elapsed).toBeGreaterThan(timing.knownSubtotal * 1000);
    expect(r).not.toHaveProperty("completed");
    expect(inspect({ ...visit, stableEnd: null })).toMatchObject({ elapsed: null, comparable: false, withinWindow: null });
  });

  it("同一时刻播放、读屏和停顿按区间并集，不叠加，也不吞掉空档", () => {
    const v = complete();
    const pause = 5000;
    const pivot = v.phases[3].end;
    const phases = v.phases.map(p => p.start < pivot ? p : { ...p, start: p.start + pause, end: p.end + pause });
    const delayed = { ...v, phases, stableEnd: v.stableEnd! + pause };
    expect(inspect(delayed)).toMatchObject({ uncovered: pause, extra: 0, comparable: false });
    const narration = [{ start: pivot - 1000, end: pivot + 3000 }, { start: pivot + 2000, end: pivot + 6000 }];
    expect(inspect({ ...delayed, narration, pauses: [{ start: pivot, end: pivot + pause }] })).toMatchObject({
      uncovered: 0, extra: pause, elapsed: v.stableEnd! + pause, comparable: true,
    });
    const hold = v.phases[2];
    expect(inspect({ ...v, pauses: [hold, hold] })).toMatchObject({
      paused: hold.end - hold.start, interrupted: true, comparable: false });
    expect(inspect({ ...v, pauses: [hold] }).holds).toEqual([null, ...Array(9).fill(30000)]);
  });

  it("单独听说明才另占时间，剩余时间不能当成已经验证转位能够完成", () => {
    const week = compareFlexWeek(t);
    expect(compareReading(week, 0)).toMatchObject({ room: 580, fits: null });
    expect(compareReading(week, 580)).toMatchObject({ roomForManualSteps: false });
    expect(compareReading(week, 581)).toMatchObject({ room: -1, roomForManualSteps: false });
    expect(() => compareReading(week, NaN)).toThrow();
  });

  it("整课很短也可能卡到下一时段，超窗不自动中断或否定真实结果", () => {
    const latest = windowMs - complete().stableEnd!;
    expect(inspect(complete(latest))).toMatchObject({ withinWindow: true, overrun: 0 });
    expect(inspect(complete(latest + 1))).toMatchObject({ withinWindow: false, overrun: 1, stopped: false });
    expect(inspect(complete(-1))).toMatchObject({ withinWindow: false, overrun: 0 });
  });

  it("第一侧到最后回位之前的任一点都可先停止，退出占用时间也保留，不能拼成整节", () => {
    const v = complete();
    for (let n = 1; n < v.phases.length; n++) {
      const cursor = v.phases[n - 1].end;
      const phases = [...v.phases.slice(0, n), { step: "退出" as const, start: cursor, end: cursor + 100 }];
      expect(inspect({ ...v, phases, stableEnd: cursor + 100, stopped: true })).toMatchObject({
        comparable: false, ordered: true, elapsed: cursor + 100, exitPath: [100], stopped: true,
      });
    }
  });

  it("缺一侧或转位、重复倒计时、重叠环节和补传时间混入都不能核定", () => {
    const v = complete();
    for (const phases of [v.phases.filter((_, i) => i !== 6), v.phases.filter(p => p.step !== "转位"),
      [v.phases[0], ...v.phases], v.phases.map((p, i) => i === 1 ? { ...p, start: p.start - 1 } : p)])
      expect(inspect({ ...v, phases }).comparable).toBe(false);
    expect(() => inspect({ ...v, narration: [{ start: v.stableEnd!, end: v.stableEnd! + 1 }] })).toThrow();
    expect(() => inspect({ ...v, began: Number.NaN })).toThrow();
  });
});
