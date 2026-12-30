import { describe, expect, it } from "vitest";
import { addDays, formalProblem, timelineProblem, type TemplateBundle } from "../src/index.ts";
import { loadTemplates, templatesDir } from "../src/node.ts";
import { auditWeek, baseline, dayImpact, inspectDay, lunch, placements, wednesday } from "./elective-week.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

const fixture: TemplateBundle = {
  manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct,
};
const release = (await templatesDir()) ? await loadTemplates() : null;
const base = baseline(fixture);
const walk = { candidate: "steady-walk", date: wednesday, appointments: [lunch] } as const;
const sameWeek = (delta: number) => addDays(wednesday, delta);
const recovery = { ...lunch, id: "evening", relaxId: "stretch", start: "20:00", end: "20:20" };

describe("仅选修日 · 隔离核对，不改变原课表", () => {
  it("两门分别查原训练单和日型。可保留原午间，不把空档当成课程资格", () => {
    const report = auditWeek(fixture);
    expect(report.main.map(row => row.title)).toEqual(["腿臀训练", "胸肩与核心", "背部与手臂", "全身循环"]);
    for (const item of [report.walk, report.flexibility]) {
      expect(item.kept).toEqual([lunch]);
      expect(item.originalIssue).toBeNull();
      expect(item.activityIssue).toBeNull();
      expect(item.publishable).toBe(false);
      expect(item.asMain).toContain("最多 4 次");
      expect(item.asActivity).toContain("未开放");
      expect(item.reasons.join(" ")).toMatch(/保留午间原安排.*不预占时段.*无需补课/);
      expect(item.pairs).toEqual([
        { pair: ["胸肩与核心", item.title], adjacent: false },
        { pair: [item.title, "背部与手臂"], adjacent: false },
      ]);
      expect(item.runs).toEqual([[-2, -1, 0], [-1, 0, 1], [-2, -1, 0, 1]].map(group => group.map(sameWeek)));
      expect(item.placements).toEqual({
        tried: 2520, compatible: 0, ordered: 105, orderedCompatible: 0, minConflicts: 1,
        afterTuesday: { tried: 30, compatible: 0 },
      });
    }
    expect(formalProblem(base.policy, base.original)).toBeNull();
  });

  it("已完成前两练后保序，单向放行只改变合成样例，反向不能借用", () => {
    const { policy } = structuredClone(base);
    policy.schedule.adjacent.push(["B", "flexibility"]);
    const trial = placements(policy, "flexibility");
    expect(trial.minConflicts).toBe(0);
    expect(trial.afterTuesday.compatible).toBeGreaterThan(0);
    policy.schedule.adjacent.pop();
    policy.schedule.adjacent.push(["flexibility", "B"]);
    expect(placements(policy, "flexibility").compatible).toBe(0);
    expect(placements(base.policy, "flexibility").compatible).toBe(0);
  });

  it("只加一个合成方向可产生排列，但反向不通，不能代替另一侧或课程本身", () => {
    const trial = structuredClone(base);
    trial.policy.schedule.adjacent.push(["B", walk.candidate]);
    expect(placements(trial.policy, walk.candidate).orderedCompatible).toBeGreaterThan(0);
    const check = () => inspectDay(trial, walk);
    expect(check().pairs.map(x => x?.adjacent)).toEqual([true, false]);
    trial.policy.schedule.adjacent.push([walk.candidate, "C"]);
    expect(check().pairs.map(x => x?.adjacent)).toEqual([true, true]);
    expect(check().asMain).toContain("最多 4 次");
    expect(check().publishable).toBe(false);
    trial.policy.schedule.adjacent = trial.policy.schedule.adjacent.map(([a, b]) => [b, a]);
    expect(check().pairs.map(x => x?.adjacent)).toEqual([false, false]);
    expect(inspectDay(base, walk).pairs.map(x => x?.adjacent)).toEqual([false, false]);
  });

  it("18 种原组合中 4 种仅时长缩短，12 种失去选项。每种原组合保留时段和编号", () => {
    const { groups, minima } = dayImpact(base.spec);
    expect(groups).toEqual({ unchanged: 2, shortenedOnly: 4, optionLost: 12 });
    expect(minima).toEqual(expect.arrayContaining([
      { id: "lunch", original: 15, withMain: 15 },
      { id: "walk", original: 20, withMain: 15 },
      { id: "mindful", original: 20, withMain: 15 },
      { id: "ride", original: 20, withMain: null },
      { id: "stretch", original: 12, withMain: null },
    ]));
    for (const noon of [false, true]) for (const evening of ["", "walk", "mindful"]) for (const last of ["", "ride", "stretch"]) {
      const appointments = [
        ...(noon ? [lunch] : []),
        ...(evening ? [{ ...lunch, id: "pm", relaxId: evening, start: "19:10", end: "19:30" }] : []),
        ...(last ? [{ ...recovery, relaxId: last }] : []),
      ];
      const before = structuredClone(appointments);
      const result = inspectDay(base, { ...walk, appointments });
      expect(result.activityIssue).toBeNull();
      expect(result.kept).toEqual(before);
      expect(appointments).toEqual(before);
      expect(result.publishable).toBe(false);
    }
  });

  it("午间照旧，已排拉伸不可叠加慢骑。原周有主课的日期不替换", () => {
    const bike = { ...recovery, id: "bike", relaxId: "ride", start: "20:30", end: "20:50" };
    expect(timelineProblem([lunch, recovery], base.spec, 2)).toBeNull();
    const bad = inspectDay(base, { ...walk, appointments: [lunch, recovery, bike] });
    expect(bad.activityIssue).toBe("这些活动是同一时段的替代选项，请只选一项");
    expect(bad.kept).toEqual([lunch, recovery, bike]);
    const tuesday = inspectDay(base, { ...walk, date: sameWeek(-1), appointments: [] });
    expect(tuesday).toMatchObject({ day: "已有主课", pairs: [], runs: [], publishable: false });
    expect(tuesday.reasons.join(" ")).toContain("保留原课");
  });

  it.each(["steady-walk", "flexibility"] as const)("原四练不动，%s 逐个核对三个空日与下周同一排法", candidate => {
    // 次周同样排法只是假设。比较连排天数不证明负荷更低，也不能由此推荐日期。
    const outside = new Map([...base.original].map(([day, key]) => [addDays(day, 7), key]));
    const gaps = Array.from({ length: 7 }, (_, i) => sameWeek(i - 2)).filter(d => !base.original.has(d));
    expect(gaps).toEqual([0, 2, 4].map(sameWeek));
    const checks = gaps.map(date => inspectDay(base, { candidate, date, outside, appointments: [{ ...lunch, date }] }));
    for (const check of checks) {
      expect(check.pairs.map(p => p?.adjacent)).toEqual([false, false]);
      expect(check.publishable).toBe(false);
      expect(check.kept).toEqual([{ ...lunch, date: check.date }]);
    }
    expect(checks.map(c => c.runs.map(r => r.length))).toEqual([[3, 3, 4], [3], [3, 3, 4]]);
    expect(checks[1].pairs.map(p => p?.pair)).toEqual([
      ["背部与手臂", checks[1].title], [checks[1].title, "全身循环"],
    ]);
  });

  it.each(["started", "completed", "skipped", "unknown"] as const)("已有 %s 和另存草稿时，分开保留并提示去向", status => {
    const saved = { ...lunch, status };
    const draft = [{ ...lunch, start: "12:45", end: "13:00" }];
    const result = inspectDay(base, { ...walk, appointments: [saved], draft });
    expect(result.kept).toEqual([saved]);
    expect(result.draft).toEqual(draft);
    const reasons = result.reasons.join(" ");
    expect(reasons).toMatch(/草稿.*周课表/);
    if (status === "started") expect(reasons).toContain("已开始，回原手机「今天」核对结果");
    if (status === "unknown") expect(reasons).toContain("回原手机联网刷新，不要重做");
    if (status === "completed") expect(reasons).toContain("已完成，不用再做");
    if (status === "skipped") expect(reasons).toContain("未记完成，不用补做");
    if (status === "completed" || status === "skipped") expect(reasons).not.toContain("回原手机");
  });

  it.each(["completed", "skipped", "planned", "unknown", "started"] as const)(
    "原晚间散步只留 15 分钟，%s 按原状态核对，不能要求重做或给同日其他项目免检", status => {
      const evening = { ...lunch, id: "evening", relaxId: "walk", start: "19:10", end: "19:25", status };
      const result = inspectDay(base, { ...walk, appointments: [lunch, evening] });
      expect(result.kept).toEqual([lunch, evening]);
      if (status === "completed" || status === "skipped") {
        expect(result.activityIssue).toBeNull();
        expect(result.reasons.join(" ")).not.toContain("至少预留");
        const separate = inspectDay(base, { ...walk, appointments: [evening, { ...lunch, end: "12:50" }] });
        expect(separate.activityIssue).toBe("午餐后散步至少预留 15 分钟");
        const invalid = inspectDay(base, { ...walk, appointments: [{ ...evening, end: evening.start }] });
        expect(invalid.activityIssue).toContain("有效的开始和结束时间");
      } else {
        expect(result.activityIssue).toBe("晚餐后散步至少预留 20 分钟");
      }
    });

  it("午间重叠与刚好衔接分开。缺少恢复时段原文仍不放行", () => {
    const check = (start: string) => inspectDay({ ...base, lowOnly: false }, { ...walk, gap: { start, end: "13:00" } });
    expect(check("12:54").reasons.join(" ")).toContain("时间重叠");
    expect(check("12:55").reasons.join(" ")).not.toContain("时间重叠");
    expect(check("12:55").reasons.join(" ")).toContain("尚未核实原恢复时段");
    expect(check("12:55").publishable).toBe(false);
    expect(() => check("20:00")).toThrow(/跨日/);
  });

  it("周末不能假定下周一休息，已知下周一另核两个方向及跨周三日", () => {
    const sunday = { ...walk, date: sameWeek(4), appointments: [] };
    const missing = inspectDay(base, sunday);
    expect(missing.reasons.join(" ")).toContain("2026-11-09");
    const next = inspectDay(base, { ...sunday, outside: new Map([[sameWeek(5), "A"]]) });
    expect(next.pairs.map(item => item?.pair)).toEqual([["全身循环", "稳态步行"], ["稳态步行", "腿臀训练"]]);
    expect(next.pairs.every(item => item?.adjacent === false)).toBe(true);
    expect(next.runs).toEqual([[3, 4, 5].map(sameWeek)]);
    expect(next.reasons.join(" ")).toContain("2026-11-10 的前后周安排未核");
    const throughTuesday = inspectDay(base, { ...sunday, outside: new Map([[sameWeek(5), "A"], [sameWeek(6), "B"]]) });
    expect(throughTuesday.runs).toEqual([[3, 4, 5], [4, 5, 6], [3, 4, 5, 6]].map(run => run.map(sameWeek)));
    expect(throughTuesday.reasons.join(" ")).not.toContain("2026-11-10 的前后周安排未核");
    const conflict = inspectDay(base, { ...walk, outside: new Map([[sameWeek(-3), "D"]]) });
    expect(conflict.originalIssue).toContain("2026-11-01");
    expect(conflict.reasons.join(" ")).toContain("原周有冲突");
    expect(base.original.size).toBe(4);
  });

  it("错周、重号、改了来源的活动或训练日不能顶替原件", () => {
    expect(() => inspectDay(base, { ...walk, date: sameWeek(5) })).toThrow(/训练周/);
    expect(() => inspectDay(base, { ...walk, appointments: [lunch, { ...recovery, id: lunch.id }] })).toThrow(/编号/);
    expect(() => inspectDay(base, { ...walk, appointments: [{ ...lunch, date: sameWeek(1) }] })).toThrow(/原日期/);
    expect(() => inspectDay(base, { ...walk, outside: new Map([[wednesday, "A"]]) })).toThrow(/前后周/);
  });

  it.skipIf(!release?.plans || !release.rules)("校验真实发布物。完整、部分占用低强度时段都拒绝，窗口外也不自动批准", () => {
    const current = baseline(release!);
    expect(current.lowOnly).toBe(true);
    expect(dayImpact(current.spec)).toEqual(dayImpact(base.spec));
    for (const [start, end, overlaps] of [
      ["19:40", "20:00", false], ["19:59", "20:01", true], ["20:00", "20:20", true],
      ["20:19", "20:25", true], ["20:20", "20:35", false],
    ] as const) {
      const result = inspectDay(current, { ...walk, gap: { start, end } });
      expect(result.reasons.join(" ").includes("只做低强度")).toBe(overlaps);
      expect(result.publishable).toBe(false);
      expect(result.kept).toEqual([lunch]);
    }
  });
});
