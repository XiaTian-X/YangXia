import { describe, expect, it } from "vitest";
import { addDays, formalProblem, scheduleWindow, type WeekRules } from "../src/index.ts";
describe("周历和实际处方周", () => {
  it.each([
    ["2026-12-16T00:00Z", "2026-12-16", "2026-12-20", undefined],
    ["2026-12-19T09:59Z", "2026-12-19", "2026-12-20", undefined],
    ["2026-12-19T10:00Z", "2026-12-19", "2026-12-27", "2026-12-21"],
    ["2026-12-20T15:59Z", "2026-12-20", "2026-12-27", "2026-12-21"],
    ["2026-12-20T16:00Z", "2026-12-21", "2026-12-27", undefined],
    ["2026-12-26T10:00Z", "2026-12-26", "2027-01-03", "2026-12-28"],
  ])("上海 %s", (instant, today, through, nextStart) => {
    expect(scheduleWindow(new Date(instant), "Asia/Shanghai")).toMatchObject({ today, through, nextStart });
  });
  it.each([["2026-03-08T05:00Z", 23], ["2026-11-01T04:00Z", 25]])("纽约夏令时 %s", (instant, hours) => {
    expect(scheduleWindow(new Date(instant), "America/New_York").millisecondsUntilRefresh).toBe(hours * 3600000);
  });
  it("周三起算，跨周不重置，任意容量由成品给出", () => {
    const start = "2026-12-16";
    const days = ["A", "B", "C", "D", "E", "F", "G"];
    const policy: WeekRules = {
      start, target: 7, days, reduced: false, schedule: {
        fixed: false, standard: [], reduced: [], adjacent: days.slice(1).map((d, i) => [days[i], d]), source: "合成测试",
        recoveries: [], manualBefore: {}, manualAfter: {}, trainingOptions: [], guideVariants: [], exclusiveGroups: [],
      }
    };
    for (let n = 0; n <= 7; n++) {
      const planned = new Map(days.slice(0, n).map((d, i) => [addDays(start, i), d]));
      expect(formalProblem(policy, planned)).toBeNull();
      if (n > 4) expect(formalProblem({ ...policy, target: 4 }, planned)).toContain("最多 4 次");
    }
    expect(formalProblem(policy, new Map([[start, "A"], [addDays(start, 5), "A"]]))).toContain("已安排");
    expect(formalProblem(policy, new Map([[start, "A"], [addDays(start, -1), "D"]]))).toContain("间隔");
  });
});
