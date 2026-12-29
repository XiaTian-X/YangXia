import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FORMAT, DAY_FORMAT, buildReviewRecord, exportCourse, formalProblem, readinessFor,
  reviewForm, reviewValues, timelineProblem, validateDayEvent, weekDaySummary,
  type DayEvent, type ProfileBundle, type WeekRules,
} from "../src/index.ts";
import { isLessonDay, lessonProducts } from "../src/lesson-label.ts";
import { loadTemplates } from "../src/node.ts";
import { planDays } from "../src/plan.ts";
import { fixtureManifest, fixturePlans, fixtureReadProduct, fixtureRules } from "./helpers.ts";

const t = { manifest: fixtureManifest(), plans: fixturePlans(), rules: fixtureRules(), readProduct: fixtureReadProduct };
const product = "18-39岁-居家版";
const start = "2026-11-02", date = "2026-11-04";
const symptoms = { pain: false, dizzy: false, chest: false };
const profile = {
  product, age: "a18", venue: "home", birth: "1994-05", choices: ["table-row"],
  segments: [{ product, n: 1, week: 2, phase: "起始", type: "标准", start }],
};

describe("主课目录与独立活动分开核对", () => {
  it.each(lessonProducts())("%s 旧课导入的日键与每个段型逐周训练单一致，选修无对应日键", name => {
    const plan = t.plans.products[name];
    const stable = plan.phase === "稳定";
    for (const type of Object.keys(plan.segments)) {
      for (let week = 1; week <= (stable ? 12 : 4); week++) {
        const days = planDays(plan, type, week);
        for (const key of ["A", "B", "C", "D", "B+C", "flexibility", "steady-walk", ...days]) {
          const sourceType = stable ? "标准" : type;
          expect(isLessonDay(name, key, sourceType, plan.phase)).toBe(days.includes(key));
          if (sourceType === "标准") expect(isLessonDay(name, key)).toBe(days.includes(key));
        }
      }
    }
  });

  it("旧版整套无目录仍可加载，一份成品擅加第五键则拒载，当前配套版可重新读取", async () => {
    const root = mkdtempSync(join(tmpdir(), "yangxia-catalog-"));
    try {
      const dist = join(root, "dist");
      mkdirSync(join(dist, "data"), { recursive: true });
      writeFileSync(join(dist, "manifest.json"), JSON.stringify(t.manifest));
      const save = (plans: typeof t.plans) => writeFileSync(join(dist, "data", "plans.json"), JSON.stringify(plans));
      const legacy = fixturePlans();
      for (const item of Object.values(legacy.products)) delete item.lessonCatalog;
      save(legacy);
      const old = await loadTemplates(root);
      const input = { ...t, profile, week: 2, day: "A" };
      const original = exportCourse(input).course!;
      expect(original.name).toBe("腿臀训练");
      expect(exportCourse({ ...input, plans: old.plans! }).course?.id).toBe(original.id);

      const expanded = fixturePlans();
      const home = expanded.products[product];
      home.lessonCatalog!.extra = { title: "未核准的合成样例", category: "综合", kind: "主课" };
      home.segments["标准"].days.push("extra");
      save(expanded);
      await expect(loadTemplates(root)).rejects.toThrow(/课程目录与当前应用不配套/);
      save(t.plans);
      const restored = await loadTemplates(root);
      expect(exportCourse({ ...input, plans: restored.plans! }).course).toEqual(original);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(lessonProducts())("%s 的原主课、周上限与相邻顺序不因空日或试听而增加", name => {
    const plan = t.plans.products[name];
    const spec = readinessFor(t, name)!;
    const days = planDays(plan, plan.phase === "稳定" ? "稳定" : "标准", 2);
    const policy: WeekRules = { product: name, days, start, target: days.length, schedule: spec.schedule!, reduced: false };
    expect(days).toEqual(["A", "B", "C", "D"]);
    expect(policy.schedule.adjacent).toEqual([["A", "B"]]);
    const original = new Map([[start, "A"], ["2026-11-03", "B"], ["2026-11-05", "C"], ["2026-11-07", "D"]]);
    expect(formalProblem(policy, original)).toBeNull();
    for (const key of ["flexibility", "steady-walk"]) {
      expect(formalProblem(policy, new Map([[date, key]]))).toContain("不在本周训练单");
      expect(formalProblem(policy, new Map(original).set(date, key))).toContain("最多 4 次");
      const result = exportCourse({ ...t, week: 2, day: key, profile: {
        product: name, age: plan.age, segments: [{ n: 1, week: 2, product: name, phase: plan.phase }],
      } });
      expect(result.course).toBeNull();
      expect(result.issues).toContainEqual(expect.objectContaining({ path: "day", level: "error" }));
    }
    for (const relaxId of ["flexibility", "steady-walk", "journal", "scan", "morning", "breathe"]) {
      const row = { date, kind: "recovery" as const, relaxId, start: "20:00", end: "21:00" };
      expect(timelineProblem([row], spec, 2)).toContain("未开放");
      expect(timelineProblem([{ date, kind: "formal", day: "B", start: "17:00", end: "19:00" }, row], spec, 2)).toContain("未开放");
    }
  });

  it("非主课日午晚可各排一次，晚间预留不能沿用主课日的时长，替换项互斥", () => {
    const spec = readinessFor(t, product)!;
    const lunch = { date, kind: "recovery" as const, relaxId: "lunch", start: "12:40", end: "12:55" };
    const mindful = { ...lunch, relaxId: "mindful", start: "20:00", end: "20:20" };
    const shorter = { ...mindful, end: "20:15" };
    const stretch = { ...lunch, relaxId: "stretch", start: "20:35", end: "20:47" };
    expect(timelineProblem([lunch, mindful, stretch], spec, 2)).toBeNull();
    expect(timelineProblem([lunch, shorter], spec, 2)).toContain("至少预留 20 分钟");
    expect(timelineProblem([lunch, shorter, { date, kind: "formal", day: "B", start: "17:00", end: "19:00" }], spec, 2)).toBeNull();
    const later = { ...lunch, start: "21:00", end: "21:30" };
    expect(timelineProblem([lunch, later], spec, 2)).toContain("不重复");
    expect(timelineProblem([mindful, { ...later, relaxId: "walk" }], spec, 2)).toContain("替代选项");
    expect(timelineProblem([stretch, { ...later, relaxId: "ride" }], spec, 2)).toContain("替代选项");
  });
});

describe("周复盘不把提醒、计时和独立活动折算成正式训练", () => {
  it.each([0, 3, 4])("有 %i 次主课时按实际训练核算，其他运动按事件计，习惯不代填", n => {
    const base = { schema: DAY_FORMAT, decision: "照常", date, symptoms } as const;
    const dayEvents: DayEvent[] = [
      { ...base, id: "noon", recoveryAssignmentId: "slot-noon" },
      { ...base, id: "evening", recoveryAssignmentId: "slot-mindful" },
      { ...base, id: "warm", guide: "warmup", guideCourseRecordId: "row" },
      { ...base, id: "cool", guide: "stretch", guideCourseRecordId: "row" },
      { schema: ACTIVITY_FORMAT, id: "walk1", date, symptoms, category: "散步", minutes: 12 },
      { schema: ACTIVITY_FORMAT, id: "walk2", date, symptoms, category: "散步", minutes: 18 },
    ];
    for (const e of dayEvents) expect(validateDayEvent(e)).toEqual([]);
    expect(validateDayEvent({ ...base, id: "media", audition: "journal" })).not.toEqual([]);
    const days = [start, "2026-11-03", "2026-11-05", "2026-11-07"];
    const sessions = days.map((d, i) => ({
      name: d, raw: { startedAt: d + "T08:00:00Z", symptoms,
        items: [{ exercise: "squat", setsDone: i < n ? 1 : 0, setsPlanned: 2 }] },
    }));
    const b: ProfileBundle = { profile, timeZone: "Asia/Shanghai", dayEvents, sessions, courses: [], reviewData: {}, assessments: [], docs: [] };
    expect(weekDaySummary(b, start).activities).toEqual([{ category: "散步", count: 2, minutes: 30 }]);
    const read = () => {
      const form = reviewForm(b, t, { now: new Date("2026-11-09T02:00Z") });
      if ("error" in form) throw Error(form.error);
      return form;
    };
    const form = read();
    expect(form.minTrainings).toBe(n);
    const values = reviewValues(form);
    expect(values.trainings).toBe(n);
    expect(values["habits.散步"]).toBeUndefined();
    expect(values["habits.冥想"]).toBeUndefined();
    expect(buildReviewRecord(form, values).habits).toBeUndefined();

    // 隔周收到的不适补报仍归原日期。训练下限不增加，原周推进要拦。
    dayEvents.push({ ...base, id: "stop", decision: "今天不练", pending: true },
      { ...base, id: "late", decision: "今天不练", date: "2026-11-09", priorId: "stop", priorDate: date,
        symptoms: { ...symptoms, dizzy: true } });
    expect(dayEvents.slice(-2).map(validateDayEvent)).toEqual([[], []]);
    const updated = read();
    expect(updated).toMatchObject({ minTrainings: n, symptomsLocked: true });
    expect(updated.next.find(x => x.value === "advance")?.allowed).toBe(false);
  });
});
