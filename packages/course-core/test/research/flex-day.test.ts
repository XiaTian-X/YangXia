import { describe, expect, it } from "vitest";
import { addDays, timelineProblem, type TemplateBundle, type TimedEntry } from "../../src/index.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "../helpers.ts";
import { baseline, start, wednesday } from "../elective-week.ts";
import { checkFlexPlacement, compareFlexWeek } from "./flex-day.ts";

const t: TemplateBundle = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(),
  readProduct: fixtureReadProduct, templateHash: "original" };
const { original, spec } = baseline(t);
const item = (relaxId: string, start: string, end: string): TimedEntry =>
  ({ kind: "recovery", date: wednesday, relaxId, start, end, templateHash: t.templateHash });
const lunch = item("lunch", "12:40", "12:55");
const evening = item("walk", "19:10", "19:30");
const mindful = { ...evening, relaxId: "mindful" };
const stretch = item("stretch", "20:00", "20:12");
const ride = item("ride", "20:00", "20:20");
const reference = { weekStart: start, date: wednesday, activities: [lunch], drafts: [], formal: original };

describe("第 2 周周三的原活动与选修日核对", () => {
  it("午间、晚间与原恢复共 18 种，只有三种符合午间已排且未选恢复的试点情境", () => {
    let matched = 0, total = 0, firstChoice = 0;
    for (const noon of [[], [lunch]]) for (const dinner of [[], [evening], [mindful]])
      for (const recovery of [[], [stretch], [ride]]) {
        const activities = [...noon, ...dinner, ...recovery];
        const copy = structuredClone(activities);
        if (activities.length) expect(timelineProblem(activities, spec, 2)).toBeNull();
        const result = checkFlexPlacement(t, { ...reference, activities });
        expect(result.calendarMatches).toBe(true);
        expect(result.dayMatches).toBe(noon.length === 1 && !recovery.length);
        expect(result.publishable).toBe(false);
        expect(result.projection.main).toBe(4);
        expect(result.projection.independent).toEqual(copy.map(r => ({ id: r.relaxId, start: r.start, end: r.end })));
        expect(activities).toEqual(copy);
        if (result.dayMatches) matched++;
        if (result.firstChoiceForReview) {
          expect(activities).toEqual([lunch]);
          firstChoice++;
        }
        total++;
      }
    expect({ total, matched, firstChoice }).toEqual({ total: 18, matched: 3, firstChoice: 1 });
  });

  it("草稿不是午间已排；原日明确留空、过期或错日也不能换成首选", () => {
    for (const row of [ { ...lunch, date: start }, { ...lunch, templateHash: "old" },
      { ...lunch, day: "A" }, { date: wednesday, kind: "empty" as const }, { ...lunch, end: "12:54" } ]) {
      expect(checkFlexPlacement(t, { ...reference, activities: [row] }).dayMatches).toBe(false);
    }
    expect(checkFlexPlacement(t, { ...reference, activities: [], drafts: [lunch] })).toMatchObject({
      dayMatches: false, hasLunch: false, draftCount: 1, draftIssue: null });
    const result = checkFlexPlacement(t, { ...reference, drafts: [lunch, { ...evening, start: "20:00", end: "20:20" }] });
    expect(result.dayMatches).toBe(true);
    expect(result.firstChoiceForReview).toBe(false);
    expect(result.draftIssue).toContain("重叠");
    expect(result.projection.independent).toHaveLength(1);
  });

  it("草稿不占用、进行中不新增。原午间已完成也不能算成新课准备", () => {
    expect(checkFlexPlacement(t, { ...reference, drafts: [lunch] })).toMatchObject({
      draftIssue: null, firstChoiceForReview: false, dayMatches: true });
    const started = checkFlexPlacement(t, { ...reference, activities: [{ ...lunch, activityState: "started" }] });
    expect(started.reviewHolds).toContain("原活动尚在进行");
    const done = checkFlexPlacement(t, { ...reference, activities: [{ ...lunch, completed: true }] });
    expect(done).toMatchObject({ firstChoiceForReview: false, publishable: false, projection: { changedAssignments: 0 } });
    for (const other of [{ ...lunch, activityState: "skipped" as const }, item("lunch", "19:45", "20:00")])
      expect(checkFlexPlacement(t, { ...reference, activities: [other] }).firstChoiceForReview).toBe(false);
    expect(compareFlexWeek(t).timing.preparationReference).toBe(300);
  });

  it("原非训练日晚间仍须 20 分钟，不因有正式选修改成 15 分钟。相接可查，重叠、倒序或两种晚间并选不行", () => {
    const compare = (...rest: TimedEntry[]) => checkFlexPlacement(t, { ...reference, activities: [lunch, ...rest] });
    for (const key of ["walk", "mindful"]) {
      expect(compare(item(key, "19:40", "20:00")).dayMatches).toBe(true);
      expect(compare(item(key, "19:41", "20:01")).dayMatches).toBe(false);
      expect(compare(item(key, "19:45", "20:00")).dayMatches).toBe(false);
      expect(compare(item(key, "10:30", "10:50")).dayMatches).toBe(false);
      expect(compare(item(key, "23:55", "00:15")).dayMatches).toBe(false);
    }
    expect(compare(evening, item("mindful", "19:40", "20:00")).dayMatches).toBe(false);
  });

  it("未把原活动换成另一项。已发布拉伸或慢骑即便挪开时段也不得叠加", () => {
    for (const key of ["stretch", "ride"]) {
      const activities = [lunch, item(key, "17:00", "17:20")];
      const trial = checkFlexPlacement(t, { ...reference, activities });
      expect(trial.dayMatches).toBe(false);
      expect(trial.activityIssue).toContain("保留原恢复");
      expect(trial.projection.changedAssignments).toBe(0);
    }
  });

  it("按主课原方向校验周界且两组三日都要查。处方周偏移、少一练、改期或多一节均需另核", () => {
    expect(checkFlexPlacement(t, reference).runsToReview).toEqual([
      ["B", "flexibility"], ["flexibility", "C"], ["A", "B", "flexibility"],
      ["B", "flexibility", "C"], ["A", "B", "flexibility", "C"],
    ]);
    for (const [day, key] of original) {
      const formal = new Map(original);
      formal.delete(day);
      expect(checkFlexPlacement(t, { ...reference, formal }).calendarMatches).toBe(false);
      formal.set(addDays(start, 4), key);
      expect(checkFlexPlacement(t, { ...reference, formal })).toMatchObject({ calendarMatches: false, runsToReview: [] });
    }
    for (const date of [addDays(start, -1), wednesday, addDays(start, 6)]) {
      const formal = new Map(original).set(date, "D");
      expect(checkFlexPlacement(t, { ...reference, formal }).calendarMatches).toBe(false);
    }
    expect(checkFlexPlacement(t, { ...reference, date: addDays(wednesday, 7) }).calendarMatches).toBe(false);
    expect(checkFlexPlacement(t, { ...reference, weekStart: addDays(start, 1) }).calendarMatches).toBe(false);
    expect(() => checkFlexPlacement(t, { ...reference, date: "2026-02-30" })).toThrow(/日期/);
  });
});

describe("只比较原表，不把计划量写成训练记录", () => {
  it("左右不相加冒充一侧。五项保持、进入、退出和舍去的其余恢复分列", () => {
    const c = compareFlexWeek(t);
    expect(c.rows.map(r => r.side)).toEqual(Array(5).fill(["左", "右"]).flat());
    expect(c.rows.map(r => r.base)).toEqual([40,40,40,40,20,20,40,40,20,20]);
    expect(c.rows.every(r => r.withFive === r.base + 30)).toBe(true);
    expect(c).toMatchObject({ holdSeconds: 300, approximateEntrySeconds: 20, omittedFromFullRecovery: 420,
      fullDurationSeconds: null });
    expect(c.positions[2]).toMatchObject({ name: "臀肌 · 仰卧 4 字", exit: "吸气，松开" });
    expect(c.positions[3].exit).toBe("吸气，髋退回来");
    expect(c.timing).toMatchObject({ preparationReference: 300, knownSubtotal: 620, reserved: 1200, unallocated: 580 });
    expect(c.timing.unresolved).toHaveLength(4);
  });

  it("七个窗口分别查已知主课表，原周外及当天实做不补零", () => {
    const c = compareFlexWeek(t);
    expect(c.windows.map(w => w.originalTableOnly)).toEqual([200,200,200,320,320,120,120]);
    expect(c.windows.map(w => w.withFive)).toEqual([500,500,500,620,620,420,420]);
    expect(c.windows.every(w => w.withoutActualEvidence.length === 7)).toBe(true);
    expect(c.windows[4].perSide).toEqual(c.rows.map(r => r.base));
  });

  it("前后同名保持为零，仍列出实际热身和上肢动作", () => {
    const c = compareFlexWeek(t);
    for (const day of c.exposures) {
      expect(day.sameHoldSeconds).toBe(0);
      expect(day.warmup).toEqual(expect.arrayContaining(["猫牛式", "前后摆腿", "空蹲", "臀桥"]));
    }
    expect(c.exposures[0].actions).toContain("pushup");
    expect(c.exposures[1].actions).toContain("sa-db-row");
  });

  it("保持文字错配、缺进入或缺退出时不能据旧时长核对", () => {
    const copy = structuredClone(t.rules!);
    const bundle = { ...t, rules: copy };
    const step = baseline(bundle).spec.stretches!.rest.steps[0];
    const original = step.breathing!;
    for (const modified of [original.replace("30 秒", "20 秒"), original.replace("约 2 秒", "待定"),
      original.replace("慢慢深呼吸", "憋气"), original.replace("松手放下脚", "换另一条腿"),
      original.split("→").slice(0, 2).join("→")]) {
      step.breathing = modified;
      expect(() => compareFlexWeek(bundle)).toThrow(/进入/);
    }
    step.breathing = original;
    const glute = baseline(bundle).spec.stretches!.rest.steps[2];
    glute.text = glute.text.replace("左大腿", "右大腿");
    expect(() => compareFlexWeek(bundle)).toThrow(/进入/);
  });

  it("起身保护必须连同适用条件保留，不能在转位中省去或改成倒数", () => {
    for (const phrase of ["先侧身坐起来", "停两三口气", "包括吃药控制住的"]) {
      const readProduct = (key: string) => fixtureReadProduct(key)!.replaceAll(phrase, "立即");
      expect(() => compareFlexWeek({ ...t, readProduct })).toThrow(/起身保护/);
    }
    expect(() => compareFlexWeek({ ...t, readProduct: () => null })).toThrow(/起身保护/);
  });
});
