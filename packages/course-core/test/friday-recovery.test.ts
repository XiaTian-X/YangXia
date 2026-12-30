import { describe, expect, it } from "vitest";
import {
  addDays, fridayRecoveryWindow, hasFridayRecovery, timelineProblem, weekday,
  type FridayRecoverySpec, type ReadinessSpec, type TimedEntry,
} from "../src/index.ts";
import { fixtureRules } from "./helpers.ts";

const product = "18-39岁-居家版";
const rule: FridayRecoverySpec = {
  id: "full-stretch", week: 2, isoDay: 5, start: "20:00", end: "20:20", relaxId: "stretch", seconds: 720,
};
const spec = fixtureRules().readiness!.byProduct[product];
const pilot = structuredClone(spec);
pilot.schedule!.fridayRecovery = rule;
const date = "2026-11-06";
const original: TimedEntry = { date, kind: "recovery", relaxId: "stretch", start: "20:00", end: "20:20" };
const elective: TimedEntry = { ...original, elective: "full-stretch" };
const slot = (relaxId: string, start: string, end: string) => ({ ...original, relaxId, start, end });

describe("原非训练日的全身拉伸可以主动选为周五恢复选修", () => {
  it("任意起日只定位本周五，能跨年，不兼作正式训练日", () => {
    for (let i = 0; i < 7; i++) {
      const start = addDays("2026-12-26", i);
      const window = fridayRecoveryWindow(pilot, product, 2, false, start)!;
      expect(weekday(window.date)).toBe(5);
      expect(window).toEqual({ date: "2027-01-01", start:"20:00", end:"20:20" });
    }
    expect(fridayRecoveryWindow(pilot, product, 2, false, "2026-11-31")).toBeUndefined();
    expect(fridayRecoveryWindow(pilot, product, 2, true, date)).toBeUndefined();
    for (const name of ["18-39岁-纯徒手版","18-39岁-居家版-稳定期","40-64岁-居家版"]) {
      expect(fridayRecoveryWindow(pilot, name, 2, false, date)).toBeUndefined();
    }
    for (const week of [0,1,3,4,5]) expect(fridayRecoveryWindow(pilot, product, week, false, date)).toBeUndefined();
  });
  it("普通拉伸不受影响，旧规则不能据活动名、星期和时段推定选修", () => {
    const old = structuredClone(pilot);
    delete old.schedule!.fridayRecovery;
    expect(timelineProblem([original],old,2)).toBeNull();
    expect(timelineProblem([elective],old,2)).toBeTruthy();
    expect(timelineProblem([original],pilot,3)).toBeNull();
    expect(timelineProblem([elective],pilot,3)).toBeTruthy();
    expect(original).not.toHaveProperty("elective");
  });
  it("两次散步各保留一次，拒绝换日、缩时、错号、重复、慢骑、主课及重叠", () => {
    const walks = [slot("lunch","12:30","12:45"),slot("walk","19:10","19:30")];
    expect(timelineProblem([...walks,elective],pilot,2)).toBeNull();
    for (const change of [{ date:"2026-11-07" },{ date:"2026-02-30" },{ end:"20:12" },{ start:"19:59" },
      { relaxId:"ride" },{ kind:"empty" },{ kind:"formal" },{ elective:"flexibility" }]) {
      expect(timelineProblem([{...elective,...change} as TimedEntry],pilot,2)).toBeTruthy();
    }
    for (const other of [slot("walk","19:45","20:05"),slot("stretch","18:00","18:12"),
      slot("ride","17:00","17:20"),{ date,kind:"formal" as const,day:"A",start:"16:00",end:"17:00" }]) {
      expect(timelineProblem([other,elective],pilot,2)).toBeTruthy();
    }
  });
  it("同名说明缺片段、改侧别、剂量或收尾和其他成品均不开放", () => {
    const changes: ((s: ReadinessSpec) => void)[] = [
      s=>{ s.venue="bw"; }, s=>{ s.age="a40"; }, s=>{ delete s.stretches!.rest; },
      s=>{ s.stretches!.rest.steps.reverse(); }, s=>{ s.stretches!.rest.steps[2].sideLabel=""; },
      s=>{ s.stretches!.rest.steps[3].perSide=false; }, s=>{ s.stretches!.rest.steps[0].seconds=20; },
      s=>{ s.stretches!.rest.steps[9].seconds=120; }, s=>{ s.stretches!.rest.steps[9].text="自动换项"; },
      s=>{ s.stretches!.rest.notes=[]; }, s=>{ s.schedule!.exclusiveGroups=[]; },
      s=>{ s.relax.find(r=>r.id==="stretch")!.seconds=360; },
      s=>{ Object.assign(s.schedule!.fridayRecovery!, {isoDay: 6}); },
    ];
    for (const mutate of changes) {
      const wrong = structuredClone(pilot);
      mutate(wrong);
      expect(hasFridayRecovery(wrong, 2)).toBe(false);
    }
  });
});
